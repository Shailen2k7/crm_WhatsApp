// =============================================================================
// NETLIFY SCHEDULED FUNCTION — the Show-up & After-call, Nurture and Coach agents (16 Dec 2026).
// -----------------------------------------------------------------------------
// Every 5 minutes it asks /api/agents/run to do their work.
// Each agent only sends when its switch is ON. Logs: Netlify → Functions → agents → Logs.
// =============================================================================

export default async (): Promise<Response> => {
  const secret = process.env.CRON_SECRET;
  const base = process.env.URL || 'https://chat.migrizo.com';
  if (!secret) {
    console.error('[agents] CRON_SECRET is not set — the agents cannot run.');
    return new Response('CRON_SECRET is not set', { status: 500 });
  }
  const started = Date.now();
  try {
    const res = await fetch(`${base}/api/agents/run`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(28_000),
    });
    const text = await res.text();
    console.log(`[agents] HTTP ${res.status} in ${Date.now() - started}ms ${text.slice(0, 300)}`);
    return new Response(null, { status: res.ok ? 200 : 502 });
  } catch (e) {
    console.error(`[agents] call failed after ${Date.now() - started}ms`, e);
    return new Response(null, { status: 500 });
  }
};

export const config = {
  schedule: '3-59/5 * * * *',
};
