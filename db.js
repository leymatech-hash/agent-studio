const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DB_PATH = path.resolve(__dirname, '../../data/studio.json');

const SEED_DATA = {
  agents: [
    {
      id: 'agent-legal-1',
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
    this._cache = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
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
      this._cache = res.rows[0].payload;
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
    return JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
  }

  _write(data) {
    this._cache = data;
    try {
      fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2));
    } catch {
      // Ignore ephemeral disk write errors when running in Postgres mode
    }
    if (this.pool) {
      this.pool.query(
        'INSERT INTO studio_state (key, payload, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()',
        ['main', JSON.stringify(data)]
      ).catch(err => console.error('PostgreSQL sync error:', err.message));
    }
  }

  listAgents() {
    return this._read().agents;
  }

  getAgent(id) {
    return this._read().agents.find(a => a.id === id) || null;
  }

  upsertAgent(agent) {
    const data = this._read();
    const id = agent.id || `agent-${Date.now().toString(36)}`;
    const idx = data.agents.findIndex(a => a.id === id);
    const record = {
      id,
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

  listWorkflows(agentId = null) {
    const all = this._read().workflows;
    return agentId ? all.filter(w => w.agentId === agentId) : all;
  }

  getWorkflow(id) {
    return this._read().workflows.find(w => w.id === id) || null;
  }

  saveWorkflow(wf) {
    const data = this._read();
    const id = wf.id || `wf-${Date.now().toString(36)}`;
    const idx = data.workflows.findIndex(w => w.id === id);
    const record = {
      id,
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

  listRuns(limit = 30) {
    return this._read().runs.slice(0, limit);
  }

  getRun(id) {
    return this._read().runs.find(r => r.id === id) || null;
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
}

module.exports = new StudioStore();
