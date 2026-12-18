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

// Stripe Webhook requires raw body for signature verification
function verifyStripeSig(rawBody, sigHeader, secret) {
  if (!sigHeader || !secret) return false;
  const parts = Object.fromEntries(sigHeader.split(',').map(kv => kv.split('=')));
  if (!parts.t || !parts.v1) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(parts.v1, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const raw = req.body instanceof Buffer ? req.body.toString('utf8') : '';
  if (secret && !verifyStripeSig(raw, req.headers['stripe-signature'], secret)) {
    return res.status(400).send('Invalid Stripe signature');
  }
  try {
    const event = JSON.parse(raw || '{}');
    const obj = event.data?.object || {};
    if (event.type === 'checkout.session.completed' || event.type === 'invoice.payment_succeeded') {
      const userId = obj.client_reference_id || obj.metadata?.userId;
      const targetUser = userId
        ? db.getUserById(userId)
        : (obj.customer_email ? db.getUserByEmail(obj.customer_email) : null);
      if (targetUser) {
        db.updateUser(targetUser.id, {
          billingMode: 'stripe',
          stripeCustomerId: obj.customer || targetUser.stripeCustomerId,
          stripeSubscriptionId: obj.subscription || targetUser.stripeSubscriptionId,
        });
        db.extendUserSubscription(targetUser.id, 30, `Stripe (${event.type})`);
      }
    } else if (event.type === 'customer.subscription.deleted' && obj.customer) {
      const match = db.listUsers().find(u => u.stripeCustomerId === obj.customer);
      if (match) db.updateUser(match.id, { active: false, lastPaymentNote: 'Stripe subscription cancelled' });
    }
    res.json({ received: true });
  } catch (err) {
    res.status(400).send(err.message);
  }
});

app.use(express.json({ limit: '10mb' }));

const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads/media');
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

// ── Session Authentication (Super Admin + Multi-Tenant Client Accounts) ───────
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

function authLockEnabled() {
  return Boolean(process.env.ADMIN_PASSWORD || db.getAdminPasswordHash() || db.listUsers().length > 0);
}

function resolveSessionUser(req) {
  if (!authLockEnabled()) {
    return { id: 'superadmin', role: 'superadmin', name: 'Founder Studio', company: 'AgentStudio Admin', email: 'admin@studio.local' };
  }
  const session = verifySession(getCookie(req, SESSION_COOKIE));
  if (!session) return null;
  if (session.role === 'superadmin') {
    return { id: 'superadmin', role: 'superadmin', name: 'Founder Studio', company: 'AgentStudio Admin', email: 'admin' };
  }
  const user = db.getUserById(session.userId);
  if (!user || !user.active) return null;
  if (user.expiresAt && new Date(user.expiresAt).getTime() < Date.now()) return null;
  return {
    id: user.id,
    role: 'client',
    name: user.name,
    company: user.company,
    email: user.email,
    sector: user.sector,
    billingRegion: user.billingRegion || 'africa',
    billingMode: user.billingMode || 'manual',
    plan: user.plan || 'pro',
    expiresAt: user.expiresAt || null,
  };
}

function requireAuth(req, res, next) {
  const user = resolveSessionUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Authentication required' });
  req.user = user;
  next();
}

function requireSuperAdmin(req, res, next) {
  const user = resolveSessionUser(req);
  if (!user) return res.status(401).json({ success: false, error: 'Authentication required' });
  if (user.role !== 'superadmin') return res.status(403).json({ success: false, error: 'Super Admin access required' });
  req.user = user;
  next();
}

function setSessionCookie(res, payload) {
  const token = signSession({ ...payload, exp: Date.now() + 7 * 24 * 60 * 60 * 1000 });
  const isProd = process.env.NODE_ENV === 'production';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}${isProd ? '; Secure' : ''}`
  );
}

app.get('/api/auth/me', (req, res) => {
  const user = resolveSessionUser(req);
  res.json({
    authRequired: authLockEnabled(),
    authenticated: Boolean(user),
    user,
  });
});

app.post('/api/auth/login', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  // Client login when email is provided (unless explicitly "admin")
  if (email && email !== 'admin') {
    const user = db.getUserByEmail(email);
    if (!user || !db.verifyUserPassword(user, password)) {
      return res.status(401).json({ success: false, error: 'Invalid email or password' });
    }
    if (!user.active) {
      return res.status(403).json({ success: false, error: 'Account is suspended. Contact administrator.' });
    }
    if (user.expiresAt && new Date(user.expiresAt).getTime() < Date.now()) {
      return res.status(403).json({ success: false, error: 'Subscription expired. Contact administrator.' });
    }
    setSessionCookie(res, { role: 'client', userId: user.id });
    return res.json({
      success: true,
      authenticated: true,
      user: { id: user.id, role: 'client', name: user.name, company: user.company, email: user.email },
    });
  }

  // Super Admin login
  if (!authLockEnabled() || db.verifyAdminPassword(password)) {
    setSessionCookie(res, { role: 'superadmin', userId: 'superadmin' });
    return res.json({
      success: true,
      authenticated: true,
      user: { id: 'superadmin', role: 'superadmin', name: 'Founder Studio', company: 'AgentStudio Admin' },
    });
  }

  return res.status(401).json({ success: false, error: 'Invalid password' });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ success: true });
});

app.post('/api/auth/change-password', requireAuth, (req, res) => {
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '');
  if (newPassword.length < 6) {
    return res.status(400).json({ success: false, error: 'New password must be at least 6 characters' });
  }

  if (req.user.role === 'superadmin') {
    if (!db.verifyAdminPassword(currentPassword)) {
      return res.status(401).json({ success: false, error: 'Current password is incorrect' });
    }
    db.setAdminPassword(newPassword);
    return res.json({ success: true, message: 'Admin password updated in PostgreSQL!' });
  }

  const user = db.getUserById(req.user.id);
  if (!user || !db.verifyUserPassword(user, currentPassword)) {
    return res.status(401).json({ success: false, error: 'Current password is incorrect' });
  }
  db.updateUser(user.id, { password: newPassword });
  return res.json({ success: true, message: 'Password updated!' });
});

// ── Super-Admin Client Account Management ────────────────────────────────────
app.get('/api/users', requireSuperAdmin, (req, res) => {
  res.json({ success: true, users: db.listUsers() });
});

app.post('/api/users', requireSuperAdmin, (req, res) => {
  try {
    const user = db.createUser(req.body || {});
    res.json({ success: true, user });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.patch('/api/users/:id', requireSuperAdmin, (req, res) => {
  const updated = db.updateUser(req.params.id, req.body || {});
  if (!updated) return res.status(404).json({ success: false, error: 'Client account not found' });
  res.json({ success: true, user: updated });
});

app.post('/api/users/:id/renew', requireSuperAdmin, (req, res) => {
  const days = Number(req.body?.days || 30);
  const note = String(req.body?.note || 'Manual activation');
  const updated = db.extendUserSubscription(req.params.id, days, note);
  if (!updated) return res.status(404).json({ success: false, error: 'Client account not found' });
  res.json({ success: true, user: updated });
});

// ── Hybrid Billing (Stripe Auto for Europe + Manual Status) ──────────────────
app.get('/api/billing/status', requireAuth, (req, res) => {
  res.json({
    success: true,
    stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PRICE_ID),
    user: req.user,
  });
});

app.post('/api/billing/checkout', requireAuth, async (req, res) => {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const priceId = process.env.STRIPE_PRICE_ID;
  if (!secretKey || !priceId) {
    return res.status(400).json({
      success: false,
      error: 'Stripe is not configured yet. Add STRIPE_SECRET_KEY and STRIPE_PRICE_ID in Render Environment.',
    });
  }
  try {
    const origin = `${req.protocol}://${req.get('host')}`;
    const body = new URLSearchParams({
      mode: 'subscription',
      'line_items[0][price]': priceId,
      'line_items[0][quantity]': '1',
      success_url: `${origin}/?billing=success`,
      cancel_url: `${origin}/?billing=cancel`,
      client_reference_id: req.user.id,
      ...(req.user.email && req.user.email.includes('@') ? { customer_email: req.user.email } : {}),
    });
    const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    const data = await r.json();
    if (!r.ok || !data.url) {
      return res.status(400).json({ success: false, error: data.error?.message || 'Stripe checkout failed' });
    }
    res.json({ success: true, url: data.url });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/health', (req, res) => {
  res.json({
    status: 'online',
    service: 'B2B AI Agent Studio SaaS',
    database: db.storageMode(),
    authRequired: authLockEnabled(),
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    whatsappConfigured: Boolean(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID),
    agents: db.listAgents().length,
    workflows: db.listWorkflows().length,
    runs: db.listRuns().length,
  });
});

// ── Encrypted Credentials Vault ────────────────────────────────────────────
app.get('/api/vault', requireAuth, (req, res) => {
  res.json({ success: true, credentials: db.listCredentials(req.user.id) });
});

app.post('/api/vault', requireAuth, (req, res) => {
  try {
    const ownerId = req.user.role === 'superadmin' ? (req.body?.ownerId || 'superadmin') : req.user.id;
    const cred = db.saveCredential({ ...req.body, ownerId });
    res.json({ success: true, credential: cred });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.delete('/api/vault/:id', requireAuth, (req, res) => {
  const ok = db.deleteCredential(req.params.id, req.user.id);
  if (!ok) return res.status(404).json({ success: false, error: 'Credential not found' });
  res.json({ success: true });
});

// ── Agents & Clients (Tenant-Scoped) ─────────────────────────────────────────
app.get('/api/agents', requireAuth, (req, res) => {
  res.json({ success: true, agents: db.listAgents(req.user.id) });
});

app.post('/api/agents', requireAuth, (req, res) => {
  const ownerId = req.user.role === 'superadmin' ? (req.body?.ownerId || 'superadmin') : req.user.id;
  const agent = db.upsertAgent({ ...req.body, ownerId });
  res.json({ success: true, agent });
});

// ── Visual Workflow Trainer (Images & Videos -> Compiled Steps) ──────────────
app.get('/api/workflows', requireAuth, (req, res) => {
  res.json({ success: true, workflows: db.listWorkflows(req.query.agentId || null, req.user.id) });
});

app.post('/api/workflows', requireAuth, (req, res) => {
  const ownerId = req.user.role === 'superadmin' ? (req.body?.ownerId || 'superadmin') : req.user.id;
  const workflow = db.saveWorkflow({ ...req.body, ownerId });
  res.json({ success: true, workflow });
});

app.post('/api/workflows/train', requireAuth, upload.array('media', 10), async (req, res) => {
  try {
    const files = req.files || [];
    const { agentId, workflowName, targetUrl, instructions, requiresApproval } = req.body;
    const agent = agentId ? db.getAgent(agentId, req.user.id) : null;
    if (agentId && !agent) {
      return res.status(403).json({ success: false, error: 'Agent not found in your workspace' });
    }

    const extracted = await extractWorkflowFromMedia({
      files,
      workflowName,
      targetUrl,
      instructions,
    });

    const workflow = db.saveWorkflow({
      ownerId: agent?.ownerId || req.user.id,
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
  const workflow = db.getWorkflow(req.params.id, req.user.id);
  if (!workflow) return res.status(404).json({ success: false, error: 'Workflow not found' });

  const approved = Boolean(req.body?.approved);
  const vaultMap = db.resolveCredentialMap(workflow.ownerId || req.user.id);
  const run = await executeWorkflow(workflow, { approved, vaultMap });
  run.ownerId = workflow.ownerId || req.user.id;
  db.saveRun(run);
  res.json({ success: run.status !== 'failed', run });
});

app.get('/api/runs', requireAuth, (req, res) => {
  res.json({ success: true, runs: db.listRuns(40, req.user.id) });
});

app.post('/api/runs/:id/approve', requireAuth, async (req, res) => {
  const existing = db.getRun(req.params.id, req.user.id);
  if (!existing) return res.status(404).json({ success: false, error: 'Run not found' });

  const workflow = db.getWorkflow(existing.workflowId, req.user.id);
  if (!workflow) return res.status(404).json({ success: false, error: 'Workflow not found' });

  const vaultMap = db.resolveCredentialMap(workflow.ownerId || req.user.id);
  const run = await executeWorkflow(workflow, { runId: existing.id, approved: true, vaultMap });
  run.ownerId = existing.ownerId || req.user.id;
  db.saveRun(run);
  res.json({ success: run.status !== 'failed', run });
});

// ── Agent Test Console ───────────────────────────────────────────────────────
app.post('/api/chat', requireAuth, async (req, res) => {
  const { agentId, message } = req.body || {};
  const agent = db.getAgent(agentId, req.user.id);
  if (!agent) return res.status(404).json({ success: false, error: 'Agent not found' });

  const workflows = db.listWorkflows(agent.id, req.user.id);
  const chatRes = await chatWithAgent({ agent, workflows, message: message || '' });

  let run = null;
  if (chatRes.triggeredWorkflowId) {
    const wf = db.getWorkflow(chatRes.triggeredWorkflowId, req.user.id);
    if (wf) {
      const vaultMap = db.resolveCredentialMap(wf.ownerId || req.user.id);
      run = await executeWorkflow(wf, { approved: !wf.requiresApproval, vaultMap });
      run.ownerId = wf.ownerId || req.user.id;
      db.saveRun(run);
    }
  }

  res.json({ success: true, ...chatRes, run });
});

app.post('/api/chat/voice', requireAuth, upload.single('audio'), async (req, res) => {
  try {
    const { agentId, message } = req.body || {};
    const agent = db.getAgent(agentId, req.user.id);
    if (!agent) return res.status(404).json({ success: false, error: 'Agent not found' });

    const file = req.file;
    if (!file || !fs.existsSync(file.path)) {
      return res.status(400).json({ success: false, error: 'No audio recording uploaded' });
    }

    const buffer = fs.readFileSync(file.path);
    fs.unlink(file.path, () => {});

    const workflows = db.listWorkflows(agent.id, req.user.id);
    const chatRes = await chatWithAgent({
      agent,
      workflows,
      message: message || '',
      audio: { buffer, mimeType: file.mimetype || 'audio/webm' },
    });

    let run = null;
    if (chatRes.triggeredWorkflowId) {
      const wf = db.getWorkflow(chatRes.triggeredWorkflowId, req.user.id);
      if (wf) {
        const vaultMap = db.resolveCredentialMap(wf.ownerId || req.user.id);
        run = await executeWorkflow(wf, { approved: !wf.requiresApproval, vaultMap });
        run.ownerId = wf.ownerId || req.user.id;
        db.saveRun(run);
      }
    }

    res.json({ success: true, ...chatRes, run });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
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
