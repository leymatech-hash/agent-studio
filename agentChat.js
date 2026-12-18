const GEMINI_MODELS = ['gemini-flash-lite-latest', 'gemini-flash-latest', 'gemini-3.5-flash'];

/**
 * Sector-aware AI Agent Chat Console
 * Uses Gemini (3.8 Flash with 3.5 Flash-Lite fallback) when GEMINI_API_KEY is configured,
 * with per-model timeout and bilingual French/English fallback.
 */
async function chatWithAgent({ agent, workflows = [], message = '' }) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const wfList = workflows.map(w => `- ${w.name} (id: ${w.id}, approval_required: ${w.requiresApproval})`).join('\n');
  const isFrench = /\b(bonjour|salut|merci|comment|pouvez|besoin|contrat|juridique|notaire|banque|client|lancer|exécuter|aide|français|différence|pourrai|convaincre|avocat|meilleur|rapide|valeur|ajoutée)\b|[éèêàùçîô]/i.test(message);

  if (apiKey) {
    const prompt = [
      `Agent Name: ${agent.name}`,
      `Client: ${agent.clientName}`,
      `Sector: ${agent.sector}`,
      `Instructions: ${agent.systemPrompt}`,
      `Language Rule: Always reply naturally, persuasively, and professionally in the exact same language the user used (${isFrench ? 'French' : 'English'}).`,
      wfList ? `Available Trained Workflows:\n${wfList}` : 'No trained workflows attached yet.',
      `If the user explicitly asks to run/execute a workflow, respond clearly and include [TRIGGER_WORKFLOW:<workflow_id>] if one matches.`,
      `User message: ${message}`,
    ].join('\n\n');

    for (const model of GEMINI_MODELS) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
          }
        );
        const data = await res.json();
        if (!res.ok) {
          console.error(`[agentChat] ${model} error:`, res.status, JSON.stringify(data?.error?.message || data));
          continue;
        }
        const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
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
        console.error(`[agentChat] ${model} failed:`, err.name, err.message);
      } finally {
        clearTimeout(timer);
      }
    }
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
    };
  }

  return {
    reply: isFrench
      ? `[${agent.name} • ${agent.sector} • ${agent.clientName}] Message reçu : "${message}". ${firstWf ? `Workflow associé : "${firstWf.name}" (tapez "lancer workflow" pour l'exécuter).` : 'Ajoutez un workflow dans Visual Trainer pour automatiser cette tâche.'}`
      : `[${agent.name} • ${agent.sector} • ${agent.clientName}] Received: "${message}". ${firstWf ? `Attached workflow: "${firstWf.name}" (type "run workflow" to trigger it).` : 'Attach a visually trained workflow in the Visual Trainer tab to automate tasks for this agent.'}`,
    triggeredWorkflowId: null,
    mode: 'demo',
  };
}

module.exports = { chatWithAgent };
