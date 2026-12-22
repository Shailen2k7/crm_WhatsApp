// =============================================================================
// NETLIFY SCHEDULED FUNCTION — Oliver's own run (22 Dec 2026).
// -----------------------------------------------------------------------------
// Every 5 minutes, two minutes after the other agents, it carries out Oliver's due steps.
// He only acts when his switch (agent_oliver) is ON. Logs: Netlify → Functions → oliver → Logs.
// =============================================================================

export default async (): Promise<Response> => {
  const secret = process.env.CRON_SECRET;
  const base = process.env.URL || 'https://chat.migrizo.com';
  if (!secret) {
    console.error('[oliver] CRON_SECRET is not set — Oliver cannot run.');
    return new Response('CRON_SECRET is not set', { status: 500 });
  }
  const started = Date.now();
  try {
    const res = await fetch(`${base}/api/agents/run?only=oliver`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(28_000),
    });
    const text = await res.text();
    console.log(`[oliver] HTTP ${res.status} in ${Date.now() - started}ms ${text.slice(0, 300)}`);
    return new Response(null, { status: res.ok ? 200 : 502 });
  } catch (e) {
    console.error(`[oliver] call failed after ${Date.now() - started}ms`, e);
    return new Response(null, { status: 500 });
  }
};

export const config = {
  schedule: '*/5 * * * *',
};
