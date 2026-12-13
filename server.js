require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const loadMod = (nested, flat) => require(fs.existsSync(path.join(__dirname, nested + '.js')) ? nested : flat);
const db = loadMod('./src/store/db', './db');
const { extractWorkflowFromMedia } = loadMod('./src/vision/workflowTrainer', './workflowTrainer');
const { executeWorkflow } = loadMod('./src/runner/workflowRunner', './workflowRunner');
const { chatWithAgent } = loadMod('./src/chat/agentChat', './agentChat');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

const UPLOADS_DIR = path.resolve(__dirname, 'uploads/media');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
const upload = multer({ dest: UPLOADS_DIR, limits: { fileSize: 25 * 1024 * 1024 } });

if (fs.existsSync(path.join(__dirname, 'public'))) {
  app.use(express.static(path.resolve(__dirname, 'public')));
}
app.get('/', (req, res) => {
  const htmlPath = fs.existsSync(path.join(__dirname, 'public/index.html'))
    ? path.join(__dirname, 'public/index.html')
    : path.join(__dirname, 'index.html');
  res.sendFile(htmlPath);
});
app.use('/uploads', express.static(path.resolve(process.cwd(), 'uploads')));

// ── Session Authentication (Active when ADMIN_PASSWORD is set) ───────────────
const SESSION_COOKIE = 'agentstudio_session';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update(process.env.ADMIN_PASSWORD || 'local-dev').digest('hex');

function signSession(payload) {
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(b64).digest('base64url');
  return `${b64}.${sig}`;
}

function verifySession(token) {
  if (!token || !token.includes('.')) return null;
  const [b64, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(b64).digest('base64url');
  if (sig !== expected) return null;
  try {
    const data = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function isAuthenticated(req) {
  if (!process.env.ADMIN_PASSWORD) return true;
  return Boolean(verifySession(getCookie(req, SESSION_COOKIE)));
}

function requireAuth(req, res, next) {
  if (isAuthenticated(req)) return next();
  return res.status(401).json({ success: false, error: 'Authentication required' });
}

app.get('/api/auth/me', (req, res) => {
  res.json({
    authRequired: Boolean(process.env.ADMIN_PASSWORD),
    authenticated: isAuthenticated(req),
  });
});

app.post('/api/auth/login', (req, res) => {
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected) {
    return res.json({ success: true, authenticated: true });
  }
  const password = String(req.body?.password || '');
  if (password !== expected) {
    return res.status(401).json({ success: false, error: 'Invalid password' });
  }
  const token = signSession({ role: 'admin', exp: Date.now() + 7 * 24 * 60 * 60 * 1000 });
  const isProd = process.env.NODE_ENV === 'production';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}${isProd ? '; Secure' : ''}`
  );
  res.json({ success: true, authenticated: true });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ success: true });
});

app.get('/api/health', (req, res) => {
  res.json({
    status: 'online',
    service: 'B2B AI Agent Studio SaaS',
    database: db.storageMode(),
    authRequired: Boolean(process.env.ADMIN_PASSWORD),
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    agents: db.listAgents().length,
    workflows: db.listWorkflows().length,
    runs: db.listRuns().length,
  });
});

// ── Agents & Clients ─────────────────────────────────────────────────────────
app.get('/api/agents', requireAuth, (req, res) => {
  res.json({ success: true, agents: db.listAgents() });
});

app.post('/api/agents', requireAuth, (req, res) => {
  const agent = db.upsertAgent(req.body);
  res.json({ success: true, agent });
});

// ── Visual Workflow Trainer (Images & Videos -> Compiled Steps) ──────────────
app.get('/api/workflows', requireAuth, (req, res) => {
  res.json({ success: true, workflows: db.listWorkflows(req.query.agentId || null) });
});

app.post('/api/workflows', requireAuth, (req, res) => {
  const workflow = db.saveWorkflow(req.body);
  res.json({ success: true, workflow });
});

app.post('/api/workflows/train', requireAuth, upload.array('media', 10), async (req, res) => {
  try {
    const files = req.files || [];
    const { agentId, workflowName, targetUrl, instructions, requiresApproval } = req.body;

    const extracted = await extractWorkflowFromMedia({
      files,
      workflowName,
      targetUrl,
      instructions,
    });

    const workflow = db.saveWorkflow({
      agentId: agentId || '',
      name: extracted.name,
      sourceType: files.some(f => (f.mimetype || '').startsWith('video/')) ? 'video' : 'image',
      sourceFiles: files.map(f => f.originalname),
      requiresApproval: requiresApproval !== undefined ? requiresApproval === 'true' || requiresApproval === true : extracted.requiresApproval,
      steps: extracted.steps,
      notes: extracted.notes,
    });

    res.json({ success: true, mode: extracted.mode, workflow });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Workflow Execution & Human-in-the-Loop Approval ──────────────────────────
app.post('/api/workflows/:id/run', requireAuth, async (req, res) => {
  const workflow = db.getWorkflow(req.params.id);
  if (!workflow) return res.status(404).json({ success: false, error: 'Workflow not found' });

  const approved = Boolean(req.body?.approved);
  const run = await executeWorkflow(workflow, { approved });
  db.saveRun(run);
  res.json({ success: run.status !== 'failed', run });
});

app.get('/api/runs', requireAuth, (req, res) => {
  res.json({ success: true, runs: db.listRuns(40) });
});

app.post('/api/runs/:id/approve', requireAuth, async (req, res) => {
  const existing = db.getRun(req.params.id);
  if (!existing) return res.status(404).json({ success: false, error: 'Run not found' });

  const workflow = db.getWorkflow(existing.workflowId);
  if (!workflow) return res.status(404).json({ success: false, error: 'Workflow not found' });

  const run = await executeWorkflow(workflow, { runId: existing.id, approved: true });
  db.saveRun(run);
  res.json({ success: run.status !== 'failed', run });
});

// ── Agent Test Console ───────────────────────────────────────────────────────
app.post('/api/chat', requireAuth, async (req, res) => {
  const { agentId, message } = req.body || {};
  const agent = db.getAgent(agentId);
  if (!agent) return res.status(404).json({ success: false, error: 'Agent not found' });

  const workflows = db.listWorkflows(agent.id);
  const chatRes = await chatWithAgent({ agent, workflows, message: message || '' });

  let run = null;
  if (chatRes.triggeredWorkflowId) {
    const wf = db.getWorkflow(chatRes.triggeredWorkflowId);
    if (wf) {
      run = await executeWorkflow(wf, { approved: !wf.requiresApproval });
      db.saveRun(run);
    }
  }

  res.json({ success: true, ...chatRes, run });
});

const PORT = process.env.PORT || 4000;
db.init()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`\n🚀 B2B AI Agent Studio SaaS running at http://localhost:${PORT} (DB: ${db.storageMode()})`);
    });
  })
  .catch(err => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });
