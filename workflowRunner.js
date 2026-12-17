const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const RUNS_DIR = path.resolve(process.cwd(), 'uploads/runs');

function resolvePlaceholders(raw, vaultMap = {}, extracted = {}) {
  let out = String(raw ?? '');
  let hasSecret = false;
  out = out.replace(/\{\{vault\.([^.}]+)\.(username|password|siteUrl)\}\}/gi, (_, label, field) => {
    const entry = vaultMap[String(label).trim().toLowerCase()];
    if (field.toLowerCase() === 'password') hasSecret = true;
    return entry ? (entry[field] || '') : '';
  });
  out = out.replace(/\{\{extracted\.([^}]+)\}\}/gi, (_, key) => extracted[String(key).trim()] || '');
  return { text: out, hasSecret };
}

async function sendWhatsAppMessage(toPhone, bodyText) {
  const token = (process.env.WHATSAPP_TOKEN || '').trim();
  const phoneId = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const to = String(toPhone || '').replace(/[^\d]/g, '');

  if (!to) throw new Error('WhatsApp step missing recipient phone number in target');
  if (!token || !phoneId) {
    return { mode: 'simulated', detail: 'WHATSAPP_TOKEN or WHATSAPP_PHONE_NUMBER_ID not set in Render Environment' };
  }

  const res = await fetch(`https://graph.facebook.com/v22.0/${phoneId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body: bodyText.slice(0, 4000) },
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || `WhatsApp API HTTP ${res.status}`);
  }
  return { mode: 'live', messageId: data?.messages?.[0]?.id || 'sent' };
}

/**
 * Execute a compiled workflow using headless Playwright Chromium,
 * supporting Vault credential injection, text extraction, and WhatsApp delivery.
 */
async function executeWorkflow(workflow, { runId = null, approved = false, vaultMap = {} } = {}) {
  const id = runId || `run-${Date.now().toString(36)}`;
  const runDir = path.join(RUNS_DIR, id);
  fs.mkdirSync(runDir, { recursive: true });

  const steps = Array.isArray(workflow.steps) ? workflow.steps : [];
  const logs = [];
  const screenshots = [];
  const extracted = {};

  if (workflow.requiresApproval && !approved) {
    return {
      id,
      workflowId: workflow.id,
      workflowName: workflow.name,
      agentId: workflow.agentId || '',
      status: 'awaiting_approval',
      logs: [`⏸️ Workflow paused before execution — requires human approval (${steps.length} steps queued).`],
      screenshots: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
  }

  let browser = null;
  const startedAt = new Date().toISOString();

  try {
    const needsBrowser = steps.some(s => (s.action || '').toLowerCase() !== 'whatsapp');
    let page = null;
    if (needsBrowser) {
      browser = await chromium.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
      });
      page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    }

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const num = i + 1;
      const action = (step.action || '').toLowerCase();
      const targetRes = resolvePlaceholders(step.target, vaultMap, extracted);
      const valRes = resolvePlaceholders(step.value, vaultMap, extracted);

      if (action === 'navigate') {
        await page.goto(targetRes.text, { waitUntil: 'domcontentloaded', timeout: 30000 });
        logs.push(`✅ [${num}/${steps.length}] Navigated to ${targetRes.text}`);
      } else if (action === 'fill') {
        await page.waitForSelector(targetRes.text, { timeout: 15000 });
        await page.fill(targetRes.text, valRes.text);
        logs.push(`✅ [${num}/${steps.length}] Filled "${targetRes.text}"${valRes.hasSecret ? ' (from Encrypted Vault)' : ''}`);
      } else if (action === 'click') {
        await page.waitForSelector(targetRes.text, { timeout: 15000 });
        await page.click(targetRes.text);
        logs.push(`✅ [${num}/${steps.length}] Clicked "${targetRes.text}"`);
      } else if (action === 'select') {
        await page.waitForSelector(targetRes.text, { timeout: 15000 });
        await page.selectOption(targetRes.text, valRes.text);
        logs.push(`✅ [${num}/${steps.length}] Selected "${valRes.text}" in ${targetRes.text}`);
      } else if (action === 'extract') {
        await page.waitForSelector(targetRes.text, { timeout: 15000 });
        const txt = (await page.textContent(targetRes.text) || '').trim();
        const varKey = (step.value || 'result').trim();
        extracted[varKey] = txt;
        logs.push(`📋 [${num}/${steps.length}] Extracted ${varKey} from "${targetRes.text}"`);
      } else if (action === 'wait') {
        const ms = Math.min(10000, Math.max(100, Number(valRes.text) || 1000));
        await page.waitForTimeout(ms);
        logs.push(`⏳ [${num}/${steps.length}] Waited ${ms}ms`);
      } else if (action === 'screenshot') {
        logs.push(`📸 [${num}/${steps.length}] Captured screenshot (${valRes.text || `step_${num}`})`);
      } else if (action === 'whatsapp') {
        const wa = await sendWhatsAppMessage(targetRes.text, valRes.text);
        logs.push(
          wa.mode === 'live'
            ? `📲 [${num}/${steps.length}] WhatsApp sent to ${targetRes.text} (id: ${wa.messageId})`
            : `📲 [${num}/${steps.length}] WhatsApp preview for ${targetRes.text} (${wa.detail})`
        );
      } else {
        logs.push(`ℹ️ [${num}/${steps.length}] Skipped unknown action "${action}"`);
      }

      if (page) {
        const fileName = `step_${num}.png`;
        await page.screenshot({ path: path.join(runDir, fileName), fullPage: false }).catch(() => {});
        screenshots.push(`/uploads/runs/${id}/${fileName}`);
      }
    }

    return {
      id,
      workflowId: workflow.id,
      workflowName: workflow.name,
      agentId: workflow.agentId || '',
      status: 'completed',
      logs,
      screenshots,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  } catch (err) {
    logs.push(`❌ Error: ${err.message}`);
    return {
      id,
      workflowId: workflow.id,
      workflowName: workflow.name,
      agentId: workflow.agentId || '',
      status: 'failed',
      error: err.message,
      logs,
      screenshots,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

module.exports = { executeWorkflow };
