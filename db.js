const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const DB_PATH = path.resolve(process.cwd(), 'data/studio.json');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, key] = stored.split(':');
  const derived = crypto.scryptSync(String(password), salt, 64);
  const keyBuf = Buffer.from(key, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function vaultKey() {
  const seed = process.env.VAULT_KEY || process.env.SESSION_SECRET || process.env.ADMIN_PASSWORD || 'agentstudio-default-vault-key';
  return crypto.createHash('sha256').update(seed).digest();
}

function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', vaultKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain || ''), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptSecret(blob) {
  if (!blob || !blob.includes(':')) return '';
  try {
    const [ivHex, tagHex, encHex] = blob.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', vaultKey(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

const SEED_DATA = {
  settings: {
    adminPasswordHash: null,
  },
  users: [],
  vault: [],
  agents: [
    {
      id: 'agent-legal-1',
      ownerId: 'superadmin',
      name: 'LexCounsel AI',
      clientName: 'Cabinet Moreau & Partners',
      sector: 'Legal / Law Firm',
      language: 'fr/en',
      requiresApproval: true,
      systemPrompt: 'You are a senior legal intake & case-prep assistant. Collect case facts, verify jurisdiction, summarize contracts, and trigger the court/CRM filing workflow only after human lawyer approval.',
      createdAt: new Date().toISOString(),
    },
    {
      id: 'agent-notary-1',
      ownerId: 'superadmin',
      name: 'NotarisFlow AI',
      clientName: 'Étude Notariale Centrale',
      sector: 'Notary / Real Estate',
      language: 'fr/en',
      requiresApproval: true,
      systemPrompt: 'You assist notaries with deed verification, ID/title checklist validation, and automated registry lookups with strict audit logging.',
      createdAt: new Date().toISOString(),
    },
    {
      id: 'agent-bank-1',
      ownerId: 'superadmin',
      name: 'FinGuard KYC Agent',
      clientName: 'Atlantic Commercial Bank',
      sector: 'Banking & Compliance',
      language: 'fr/en',
      requiresApproval: true,
      systemPrompt: 'You handle KYC onboarding checks, compliance document verification, and risk-flag escalation. Never execute external submissions without compliance officer approval.',
      createdAt: new Date().toISOString(),
    },
    {
      id: 'agent-sales-1',
      ownerId: 'superadmin',
      name: 'DealPulse Sales AI',
      clientName: 'NexaCorp B2B',
      sector: 'Sales & CRM',
      language: 'fr/en',
      requiresApproval: false,
      systemPrompt: 'You qualify inbound B2B leads, answer product questions, book demos, and log qualified prospects automatically into the CRM workflow.',
      createdAt: new Date().toISOString(),
    },
  ],
  workflows: [
    {
      id: 'wf-demo-intake',
      ownerId: 'superadmin',
      agentId: 'agent-legal-1',
      name: 'Web Portal Intake Demo (Live Playwright)',
      sourceType: 'template',
      requiresApproval: false,
      steps: [
        { action: 'navigate', target: 'https://example.com', value: '', description: 'Open target web portal' },
        { action: 'wait', target: '', value: '800', description: 'Wait for page hydration' },
        { action: 'screenshot', target: '', value: 'portal_loaded', description: 'Capture verified portal state' },
      ],
      createdAt: new Date().toISOString(),
    },
  ],
  runs: [],
};

class StudioStore {
  constructor() {
    this.pool = null;
    this._cache = null;
    const dir = path.dirname(DB_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(DB_PATH)) {
      fs.writeFileSync(DB_PATH, JSON.stringify(SEED_DATA, null, 2));
    }
    this._cache = this._normalize(JSON.parse(fs.readFileSync(DB_PATH, 'utf8')));
  }

  _normalize(data) {
    return {
      settings: data.settings || { adminPasswordHash: null },
      users: Array.isArray(data.users) ? data.users : [],
      vault: Array.isArray(data.vault) ? data.vault : [],
      agents: Array.isArray(data.agents) ? data.agents : [],
      workflows: Array.isArray(data.workflows) ? data.workflows : [],
      runs: Array.isArray(data.runs) ? data.runs : [],
    };
  }

  async init() {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) return;

    const isLocal = dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1');
    this.pool = new Pool({
      connectionString: dbUrl,
      ssl: isLocal ? false : { rejectUnauthorized: false },
    });

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS studio_state (
        key TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const res = await this.pool.query('SELECT payload FROM studio_state WHERE key = $1', ['main']);
    if (res.rows.length > 0 && res.rows[0].payload) {
      this._cache = this._normalize(res.rows[0].payload);
    } else {
      await this.pool.query(
        'INSERT INTO studio_state (key, payload) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()',
        ['main', JSON.stringify(this._cache || SEED_DATA)]
      );
    }
  }

  storageMode() {
    return this.pool ? 'postgresql' : 'json';
  }

  _read() {
    if (this._cache) return this._cache;
    return this._normalize(JSON.parse(fs.readFileSync(DB_PATH, 'utf8')));
  }

  _write(data) {
    const normalized = this._normalize(data);
    this._cache = normalized;
    try {
      fs.writeFileSync(DB_PATH, JSON.stringify(normalized, null, 2));
    } catch {
      // Ignore ephemeral disk write errors when running in Postgres mode
    }
    if (this.pool) {
      this.pool.query(
        'INSERT INTO studio_state (key, payload, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()',
        ['main', JSON.stringify(normalized)]
      ).catch(err => console.error('PostgreSQL sync error:', err.message));
    }
  }

  // ── Settings & Admin Password ──────────────────────────────────────────────
  getAdminPasswordHash() {
    return this._read().settings?.adminPasswordHash || null;
  }

  setAdminPassword(newPassword) {
    const data = this._read();
    data.settings = { ...(data.settings || {}), adminPasswordHash: hashPassword(newPassword) };
    this._write(data);
  }

  verifyAdminPassword(password) {
    const storedHash = this.getAdminPasswordHash();
    if (storedHash) return verifyPassword(password, storedHash);
    if (!process.env.ADMIN_PASSWORD) return true;
    return password === process.env.ADMIN_PASSWORD;
  }

  // ── Client Users ───────────────────────────────────────────────────────────
  listUsers() {
    return this._read().users.map(({ passwordHash, ...safe }) => safe);
  }

  getUserById(id) {
    return this._read().users.find(u => u.id === id) || null;
  }

  getUserByEmail(email) {
    const norm = String(email || '').trim().toLowerCase();
    return this._read().users.find(u => u.email.toLowerCase() === norm) || null;
  }

  createUser({ name, email, company, sector, password, billingRegion = 'africa', plan = 'pro', active = true, expiresAt = null }) {
    const data = this._read();
    const normEmail = String(email || '').trim().toLowerCase();
    if (!normEmail || !password) throw new Error('Email and password are required');
    if (data.users.some(u => u.email.toLowerCase() === normEmail)) {
      throw new Error('A client account with this email already exists');
    }
    const region = billingRegion === 'europe' ? 'europe' : 'africa';
    const user = {
      id: `client-${Date.now().toString(36)}`,
      name: name || company || normEmail,
      email: normEmail,
      company: company || name || 'Enterprise Client',
      sector: sector || 'General',
      role: 'client',
      billingRegion: region,
      billingMode: region === 'europe' ? 'stripe' : 'manual',
      plan: plan || 'pro',
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      lastPaymentNote: '',
      active: Boolean(active),
      expiresAt: expiresAt || null,
      passwordHash: hashPassword(password),
      createdAt: new Date().toISOString(),
    };
    data.users.unshift(user);
    this._write(data);
    const { passwordHash, ...safe } = user;
    return safe;
  }

  updateUser(id, patch = {}) {
    const data = this._read();
    const idx = data.users.findIndex(u => u.id === id);
    if (idx < 0) return null;
    const current = data.users[idx];
    const updated = {
      ...current,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.company !== undefined ? { company: patch.company } : {}),
      ...(patch.sector !== undefined ? { sector: patch.sector } : {}),
      ...(patch.billingRegion !== undefined ? { billingRegion: patch.billingRegion } : {}),
      ...(patch.billingMode !== undefined ? { billingMode: patch.billingMode } : {}),
      ...(patch.plan !== undefined ? { plan: patch.plan } : {}),
      ...(patch.stripeCustomerId !== undefined ? { stripeCustomerId: patch.stripeCustomerId } : {}),
      ...(patch.stripeSubscriptionId !== undefined ? { stripeSubscriptionId: patch.stripeSubscriptionId } : {}),
      ...(patch.lastPaymentNote !== undefined ? { lastPaymentNote: patch.lastPaymentNote } : {}),
      ...(patch.active !== undefined ? { active: Boolean(patch.active) } : {}),
      ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
      ...(patch.password ? { passwordHash: hashPassword(patch.password) } : {}),
      updatedAt: new Date().toISOString(),
    };
    data.users[idx] = updated;
    this._write(data);
    const { passwordHash, ...safe } = updated;
    return safe;
  }

  extendUserSubscription(id, days = 30, note = '') {
    const user = this.getUserById(id);
    if (!user) return null;
    const baseMs = user.expiresAt && new Date(user.expiresAt).getTime() > Date.now()
      ? new Date(user.expiresAt).getTime()
      : Date.now();
    const nextExpiry = new Date(baseMs + Number(days) * 24 * 60 * 60 * 1000).toISOString();
    return this.updateUser(id, {
      active: true,
      expiresAt: nextExpiry,
      ...(note ? { lastPaymentNote: note } : {}),
    });
  }

  verifyUserPassword(user, password) {
    return verifyPassword(password, user?.passwordHash);
  }

  // ── Agents, Workflows, Runs (Tenant-Scoped) ────────────────────────────────
  listAgents(ownerId = null) {
    const all = this._read().agents;
    if (!ownerId || ownerId === 'superadmin') return all;
    return all.filter(a => a.ownerId === ownerId);
  }

  getAgent(id, ownerId = null) {
    const agent = this._read().agents.find(a => a.id === id) || null;
    if (!agent) return null;
    if (ownerId && ownerId !== 'superadmin' && agent.ownerId !== ownerId) return null;
    return agent;
  }

  upsertAgent(agent) {
    const data = this._read();
    const id = agent.id || `agent-${Date.now().toString(36)}`;
    const idx = data.agents.findIndex(a => a.id === id);
    const record = {
      id,
      ownerId: agent.ownerId || (idx >= 0 ? data.agents[idx].ownerId : 'superadmin') || 'superadmin',
      name: agent.name || 'Custom Agent',
      clientName: agent.clientName || 'Enterprise Client',
      sector: agent.sector || 'General',
      language: agent.language || 'fr/en',
      requiresApproval: agent.requiresApproval !== false,
      systemPrompt: agent.systemPrompt || '',
      createdAt: idx >= 0 ? data.agents[idx].createdAt : new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (idx >= 0) data.agents[idx] = record;
    else data.agents.unshift(record);
    this._write(data);
    return record;
  }

  listWorkflows(agentId = null, ownerId = null) {
    let all = this._read().workflows;
    if (ownerId && ownerId !== 'superadmin') {
      all = all.filter(w => w.ownerId === ownerId);
    }
    return agentId ? all.filter(w => w.agentId === agentId) : all;
  }

  getWorkflow(id, ownerId = null) {
    const wf = this._read().workflows.find(w => w.id === id) || null;
    if (!wf) return null;
    if (ownerId && ownerId !== 'superadmin' && wf.ownerId !== ownerId) return null;
    return wf;
  }

  saveWorkflow(wf) {
    const data = this._read();
    const id = wf.id || `wf-${Date.now().toString(36)}`;
    const idx = data.workflows.findIndex(w => w.id === id);
    const record = {
      id,
      ownerId: wf.ownerId || (idx >= 0 ? data.workflows[idx].ownerId : 'superadmin') || 'superadmin',
      agentId: wf.agentId || '',
      name: wf.name || 'Trained Visual Workflow',
      sourceType: wf.sourceType || 'visual',
      sourceFiles: wf.sourceFiles || [],
      requiresApproval: Boolean(wf.requiresApproval),
      steps: Array.isArray(wf.steps) ? wf.steps : [],
      notes: wf.notes || '',
      createdAt: idx >= 0 ? data.workflows[idx].createdAt : new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (idx >= 0) data.workflows[idx] = record;
    else data.workflows.unshift(record);
    this._write(data);
    return record;
  }

  listRuns(limit = 30, ownerId = null) {
    let all = this._read().runs;
    if (ownerId && ownerId !== 'superadmin') {
      all = all.filter(r => r.ownerId === ownerId);
    }
    return all.slice(0, limit);
  }

  getRun(id, ownerId = null) {
    const run = this._read().runs.find(r => r.id === id) || null;
    if (!run) return null;
    if (ownerId && ownerId !== 'superadmin' && run.ownerId !== ownerId) return null;
    return run;
  }

  saveRun(run) {
    const data = this._read();
    const idx = data.runs.findIndex(r => r.id === run.id);
    if (idx >= 0) data.runs[idx] = run;
    else data.runs.unshift(run);
    data.runs = data.runs.slice(0, 100);
    this._write(data);
    return run;
  }

  // ── Encrypted Credentials Vault ────────────────────────────────────────────
  listCredentials(ownerId = null) {
    let all = this._read().vault;
    if (ownerId && ownerId !== 'superadmin') {
      all = all.filter(c => c.ownerId === ownerId);
    }
    return all.map(({ secretEnc, ...safe }) => safe);
  }

  saveCredential({ id, ownerId = 'superadmin', label, siteUrl = '', username = '', secret = '' }) {
    const cleanLabel = String(label || '').trim();
    if (!cleanLabel) throw new Error('Credential label is required');
    const data = this._read();
    const recId = id || `cred-${Date.now().toString(36)}`;
    const idx = data.vault.findIndex(c => c.id === recId);
    const record = {
      id: recId,
      ownerId: ownerId || 'superadmin',
      label: cleanLabel,
      siteUrl: String(siteUrl || '').trim(),
      username: String(username || '').trim(),
      secretEnc: secret ? encryptSecret(secret) : (idx >= 0 ? data.vault[idx].secretEnc : ''),
      createdAt: idx >= 0 ? data.vault[idx].createdAt : new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (idx >= 0) data.vault[idx] = record;
    else data.vault.unshift(record);
    this._write(data);
    const { secretEnc, ...safe } = record;
    return safe;
  }

  deleteCredential(id, ownerId = null) {
    const data = this._read();
    const idx = data.vault.findIndex(c => c.id === id);
    if (idx < 0) return false;
    if (ownerId && ownerId !== 'superadmin' && data.vault[idx].ownerId !== ownerId) return false;
    data.vault.splice(idx, 1);
    this._write(data);
    return true;
  }

  resolveCredentialMap(ownerId = 'superadmin') {
    const all = ownerId === 'superadmin'
      ? this._read().vault
      : this._read().vault.filter(c => c.ownerId === ownerId || c.ownerId === 'superadmin');
    const map = {};
    for (const c of all) {
      map[c.label.toLowerCase()] = {
        username: c.username,
        password: decryptSecret(c.secretEnc),
        siteUrl: c.siteUrl,
      };
    }
    return map;
  }
}

module.exports = new StudioStore();
