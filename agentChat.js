const https = require('https');

const GEMINI_MODELS = ['gemini-flash-lite-latest', 'gemini-flash-latest', 'gemini-3.5-flash'];

function postJsonIPv4(urlStr, bodyObj, timeoutMs = 10000) {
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

/**
 * Sector-aware AI Agent Chat Console
 * Uses Gemini over IPv4 when GEMINI_API_KEY is configured, with bilingual French/English fallback.
 */
async function chatWithAgent({ agent, workflows = [], message = '', audio = null }) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const wfList = workflows.map(w => `- ${w.name} (id: ${w.id}, approval_required: ${w.requiresApproval})`).join('\n');
  const isFrench = /\b(bonjour|salut|merci|comment|pouvez|besoin|contrat|juridique|notaire|banque|client|lancer|exécuter|aide|français|différence|pourrai|pourrais|convaincre|avocat|meilleur|rapide|valeur|ajoutée|mieux|améliorer|vie|fais)\b|[éèêàùçîô]/i.test(message);
  let lastError = null;

  if (apiKey) {
    const prompt = [
      `Agent Name: ${agent.name}`,
      `Client: ${agent.clientName}`,
      `Sector: ${agent.sector}`,
      `Instructions: ${agent.systemPrompt}`,
      `Language Rule: Always detect the exact language of the user's message or voice note (French, English, etc.) and reply naturally and professionally in that exact same language.`,
      wfList ? `Available Trained Workflows:\n${wfList}` : 'No trained workflows attached yet.',
      `If the user explicitly asks to run/execute a workflow, respond clearly and include [TRIGGER_WORKFLOW:<workflow_id>] if one matches.`,
      audio ? `The user sent a voice note. Listen to the audio carefully and respond directly to what they said.` : '',
      message ? `User message: ${message}` : '',
    ].filter(Boolean).join('\n\n');

    const parts = [{ text: prompt }];
    if (audio && audio.buffer && audio.buffer.length > 0) {
      parts.push({
        inline_data: {
          mime_type: audio.mimeType || 'audio/webm',
          data: audio.buffer.toString('base64'),
        },
      });
    }

    for (const model of GEMINI_MODELS) {
      try {
        const res = await postJsonIPv4(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
          { contents: [{ parts }] },
          audio ? 20000 : 9000
        );
        if (!res.ok) {
          lastError = `${model}: HTTP ${res.status} ${res.data?.error?.message || ''}`.trim();
          console.error('[agentChat]', lastError);
          continue;
        }
        const reply = res.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (reply) {
          const match = reply.match(/\[TRIGGER_WORKFLOW:([^\]]+)\]/);
          return {
            reply: reply.replace(/\[TRIGGER_WORKFLOW:[^\]]+\]/g, '').trim(),
            triggeredWorkflowId: match ? match[1].trim() : null,
            mode: 'gemini',
            model,
          };
        }
      } catch (err) {
        lastError = `${model}: ${err.message}`;
        console.error('[agentChat]', lastError);
      }
    }
  } else {
    lastError = 'GEMINI_API_KEY not set';
  }

  const wantsRun = /(run|execute|start|trigger|lancer|exécuter|démarrer|workflow|test)/i.test(message);
  const firstWf = workflows[0] || null;

  if (wantsRun && firstWf) {
    return {
      reply: isFrench
        ? `[${agent.name} • ${agent.sector}] Prêt à exécuter "${firstWf.name}". ${firstWf.requiresApproval ? 'Une validation humaine est requise avant exécution finale.' : 'Exécution du workflow en cours.'}`
        : `[${agent.name} • ${agent.sector}] Ready to execute "${firstWf.name}". ${firstWf.requiresApproval ? 'Human approval gate is enabled for this sector before final execution.' : 'Executing workflow now.'}`,
      triggeredWorkflowId: firstWf.id,
      mode: 'demo',
      geminiError: lastError,
    };
  }

  return {
    reply: isFrench
      ? `[${agent.name} • ${agent.sector} • ${agent.clientName}] Message reçu : "${message}". ${firstWf ? `Workflow associé : "${firstWf.name}" (tapez "lancer workflow" pour l'exécuter).` : 'Ajoutez un workflow dans Visual Trainer pour automatiser cette tâche.'}`
      : `[${agent.name} • ${agent.sector} • ${agent.clientName}] Received: "${message}". ${firstWf ? `Attached workflow: "${firstWf.name}" (type "run workflow" to trigger it).` : 'Attach a visually trained workflow in the Visual Trainer tab to automate tasks for this agent.'}`,
    triggeredWorkflowId: null,
    mode: 'demo',
    geminiError: lastError,
  };
}

module.exports = { chatWithAgent };
