const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const RUNS_DIR = path.resolve(__dirname, '../../uploads/runs');

/**
 * Execute a compiled workflow using headless Playwright Chromium,
 * capturing step-by-step screenshots and supporting human-approval pauses.
 */
async function executeWorkflow(workflow, { runId = null, approved = false } = {}) {
  const id = runId || `run-${Date.now().toString(36)}`;
  const runDir = path.join(RUNS_DIR, id);
  fs.mkdirSync(runDir, { recursive: true });

  const steps = Array.isArray(workflow.steps) ? workflow.steps : [];
  const logs = [];
  const screenshots = [];

  // Human-in-the-loop gate for high-stakes sectors (Legal / Notary / Banking)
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
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const num = i + 1;
      const action = (step.action || '').toLowerCase();

      if (action === 'navigate') {
        await page.goto(step.target, { waitUntil: 'domcontentloaded', timeout: 30000 });
        logs.push(`✅ [${num}/${steps.length}] Navigated to ${step.target}`);
      } else if (action === 'fill') {
        await page.waitForSelector(step.target, { timeout: 15000 });
        await page.fill(step.target, String(step.value ?? ''));
        logs.push(`✅ [${num}/${steps.length}] Filled "${step.target}"`);
      } else if (action === 'click') {
        await page.waitForSelector(step.target, { timeout: 15000 });
        await page.click(step.target);
        logs.push(`✅ [${num}/${steps.length}] Clicked "${step.target}"`);
      } else if (action === 'select') {
        await page.waitForSelector(step.target, { timeout: 15000 });
        await page.selectOption(step.target, String(step.value ?? ''));
        logs.push(`✅ [${num}/${steps.length}] Selected "${step.value}" in ${step.target}`);
      } else if (action === 'wait') {
        const ms = Math.min(10000, Math.max(100, Number(step.value) || 1000));
        await page.waitForTimeout(ms);
        logs.push(`⏳ [${num}/${steps.length}] Waited ${ms}ms`);
      } else if (action === 'screenshot') {
        logs.push(`📸 [${num}/${steps.length}] Captured screenshot (${step.value || `step_${num}`})`);
      } else {
        logs.push(`ℹ️ [${num}/${steps.length}] Skipped unknown action "${action}"`);
      }

      const fileName = `step_${num}.png`;
      await page.screenshot({ path: path.join(runDir, fileName), fullPage: false }).catch(() => {});
      screenshots.push(`/uploads/runs/${id}/${fileName}`);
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
