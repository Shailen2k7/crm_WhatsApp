// =============================================================================
// NETLIFY SCHEDULED FUNCTION — Emily's offers, a run of their own (24 Dec 2026).
// -----------------------------------------------------------------------------
// Every 5 minutes from 04:01 to 13:56 UTC (offers go 10am–7pm IST), three minutes after the
// other agents and one after Oliver. The first run makes the day's list, the next ones send
// one offer every ten minutes, 50 a day at most (lib/agents/offers.ts).
// Only acts when the switch (agent_offers) is ON. Logs: Netlify → Functions → offers → Logs.
// =============================================================================

export default async (): Promise<Response> => {
  const secret = process.env.CRON_SECRET;
  const base = process.env.URL || 'https://chat.migrizo.com';
  if (!secret) {
    console.error('[offers] CRON_SECRET is not set — the offers cannot run.');
    return new Response('CRON_SECRET is not set', { status: 500 });
  }
  const started = Date.now();
  try {
    const res = await fetch(`${base}/api/agents/run?only=offers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(28_000),
    });
    const text = await res.text();
    console.log(`[offers] HTTP ${res.status} in ${Date.now() - started}ms ${text.slice(0, 300)}`);
    return new Response(null, { status: res.ok ? 200 : 502 });
  } catch (e) {
    console.error(`[offers] call failed after ${Date.now() - started}ms`, e);
    return new Response(null, { status: 500 });
  }
};

export const config = {
  schedule: '1-59/5 4-13 * * *',
};
