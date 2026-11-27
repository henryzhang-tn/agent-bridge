// A read-only Cordis observer. It adds no tools and never answers approval
// requests. Only request routing and interaction metadata leave the runtime.
export const name = 'agent-bridge-observer';
export const inject = ['sessions'];
export function apply(ctx) {
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const chunk = frame?.chunk;
    if (!['text-delta', 'reasoning-delta'].includes(chunk?.type) || typeof chunk.text !== 'string' || !chunk.text.length) return;
    process.stdout.write(JSON.stringify({ type: 'bridge_activity', sessionId: agent.id,
      kind: chunk.type === 'text-delta' ? 'response' : 'reasoning', characters: chunk.text.length }) + '\n');
  });
  ctx.on('session/event', (session, event) => {
    let payload;
    if (event.type === 'request/header') {
      const config = event.data.header?.config;
      if (config) payload = { type: 'bridge_request', sessionId: session.id,
        provider: config.provider, model: config.model, effort: config.reasoningEffort ?? null };
    } else if (event.type === 'approval/asked' || event.type === 'approval/decided') {
      payload = { type: 'bridge_approval', sessionId: session.id, phase: event.type,
        outcome: event.data.outcome ?? null };
    }
    if (payload) process.stdout.write(JSON.stringify(payload) + '\n');
  });
}
