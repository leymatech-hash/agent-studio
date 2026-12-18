const fs = require('fs');
const https = require('https');

function postJsonIPv4(urlStr, bodyObj, timeoutMs = 35000) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(bodyObj);
    const req = https.request(urlStr, {
      method: 'POST',
      family: 4,
      timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, res => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, data: JSON.parse(raw || '{}') });
        } catch (e) {
          reject(new Error(`Invalid JSON (${res.statusCode}): ${raw.slice(0, 120)}`));
        }
      });
    });
    req.on('timeout', () => { req.destroy(new Error(`Timeout after ${timeoutMs}ms`)); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

const EXTRACTION_PROMPT = `You are a senior RPA & Playwright workflow compiler.
Analyze the uploaded screen recording or UI screenshots and extract a deterministic web automation workflow.
Return ONLY valid JSON with this exact schema:
{
  "name": "Short workflow title",
  "requiresApproval": true,
  "notes": "Brief summary of what was observed in the video/images",
  "steps": [
    {
      "action": "navigate | fill | click | select | wait | screenshot",
      "target": "URL for navigate, or CSS/Playwright selector (e.g. input[name=email], button:has-text('Submit'))",
      "value": "text to type, option value, ms for wait, or label for screenshot",
      "description": "Human-readable explanation of this step"
    }
  ]
}`;

/**
 * Extract an executable Playwright workflow from uploaded screenshots or screen-recording video.
 */
async function extractWorkflowFromMedia({ files = [], workflowName = '', targetUrl = '', instructions = '' }) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const mediaParts = [];

  for (const f of files) {
    if (!fs.existsSync(f.path)) continue;
    const bytes = fs.readFileSync(f.path);
    // Inline base64 works cleanly for images and short/medium videos (<18MB)
    if (bytes.length <= 18 * 1024 * 1024) {
      mediaParts.push({
        inline_data: {
          mime_type: f.mimetype || 'image/png',
          data: bytes.toString('base64'),
        },
      });
    }
  }

  if (apiKey && mediaParts.length > 0) {
    try {
      const userContext = [
        EXTRACTION_PROMPT,
        workflowName ? `Workflow name hint: ${workflowName}` : '',
        targetUrl ? `Starting URL: ${targetUrl}` : '',
        instructions ? `Additional user instructions: ${instructions}` : '',
      ].filter(Boolean).join('\n\n');

      for (const model of ['gemini-flash-lite-latest', 'gemini-flash-latest', 'gemini-3.5-flash']) {
        const res = await postJsonIPv4(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            contents: [{ parts: [{ text: userContext }, ...mediaParts] }],
            generationConfig: { response_mime_type: 'application/json' },
          },
          35000
        );
        const data = res.data;
        if (!res.ok) {
          console.error(`[workflowTrainer] ${model} error:`, res.status, JSON.stringify(data?.error?.message || data));
          continue;
        }
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (rawText) {
          const parsed = JSON.parse(rawText);
          if (Array.isArray(parsed.steps) && parsed.steps.length > 0) {
            return {
              mode: 'gemini_vision',
              name: workflowName || parsed.name || 'Visual Trained Workflow',
              requiresApproval: Boolean(parsed.requiresApproval),
              notes: parsed.notes || `Extracted via Gemini Multimodal Vision (${model}).`,
              steps: parsed.steps,
            };
          }
        }
      }
    } catch (err) {
      return {
        mode: 'fallback_after_error',
        name: workflowName || 'Visual Trained Workflow',
        requiresApproval: true,
        notes: `Vision extraction fallback (${err.message}). Edit steps below before running.`,
        steps: buildTemplateSteps(targetUrl, instructions),
      };
    }
  }

  return {
    mode: apiKey ? 'no_media_template' : 'preview_mode',
    name: workflowName || 'Visual Trained Workflow',
    requiresApproval: true,
    notes: apiKey
      ? 'No media uploaded under 18MB; generated editable starter workflow.'
      : 'Preview Mode (set GEMINI_API_KEY in .env for live AI video/screenshot extraction). Generated editable workflow template.',
    steps: buildTemplateSteps(targetUrl, instructions),
  };
}

function buildTemplateSteps(targetUrl, instructions) {
  const url = targetUrl || 'https://example.com';
  return [
    { action: 'navigate', target: url, value: '', description: `Open ${url}` },
    { action: 'wait', target: '', value: '1000', description: 'Wait for application UI to load' },
    { action: 'screenshot', target: '', value: 'initial_screen', description: instructions ? `Verify screen (${instructions.slice(0, 60)})` : 'Capture initial portal state' },
  ];
}

module.exports = { extractWorkflowFromMedia };
