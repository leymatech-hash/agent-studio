/**
 * Sector-aware AI Agent Chat Console
 * Uses Gemini when GEMINI_API_KEY is configured, or runs in deterministic demo mode.
 */
async function chatWithAgent({ agent, workflows = [], message = '' }) {
  const apiKey = process.env.GEMINI_API_KEY;
  const wfList = workflows.map(w => `- ${w.name} (id: ${w.id}, approval_required: ${w.requiresApproval})`).join('\n');

  if (apiKey) {
    try {
      const prompt = [
        `Agent Name: ${agent.name}`,
        `Client: ${agent.clientName}`,
        `Sector: ${agent.sector}`,
        `Instructions: ${agent.systemPrompt}`,
        wfList ? `Available Trained Workflows:\n${wfList}` : 'No trained workflows attached yet.',
        `If the user asks to execute a workflow, respond clearly and include [TRIGGER_WORKFLOW:<workflow_id>] if one matches.`,
        `User message: ${message}`,
      ].join('\n\n');

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        }
      );
      const data = await res.json();
      const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (reply) {
        const match = reply.match(/\[TRIGGER_WORKFLOW:([^\]]+)\]/);
        return {
          reply: reply.replace(/\[TRIGGER_WORKFLOW:[^\]]+\]/g, '').trim(),
          triggeredWorkflowId: match ? match[1].trim() : null,
          mode: 'gemini',
        };
      }
    } catch {
      // Fall through to deterministic response
    }
  }

  const lower = message.toLowerCase();
  const wantsRun = /(run|execute|start|trigger|lancer|exécuter|workflow|test)/i.test(lower);
  const firstWf = workflows[0] || null;

  if (wantsRun && firstWf) {
    return {
      reply: `[${agent.name} • ${agent.sector}] Ready to execute "${firstWf.name}". ${firstWf.requiresApproval ? 'Human approval gate is enabled for this sector before final execution.' : 'Executing workflow now.'}`,
      triggeredWorkflowId: firstWf.id,
      mode: 'demo',
    };
  }

  return {
    reply: `[${agent.name} • ${agent.sector} • ${agent.clientName}] Received: "${message}". ${firstWf ? `Attached workflow: "${firstWf.name}" (type "run workflow" to trigger it).` : 'Attach a visually trained workflow in the Visual Trainer tab to automate tasks for this agent.'}`,
    triggeredWorkflowId: null,
    mode: 'demo',
  };
}

module.exports = { chatWithAgent };
