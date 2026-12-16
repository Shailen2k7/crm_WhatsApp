// =============================================================================
// NETLIFY SCHEDULED FUNCTION — the Sales Planner (shadow mode, 16 Dec 2026).
// -----------------------------------------------------------------------------
// Every 10 minutes it asks /api/planner/run to look at the leads that changed.
// It sends nothing to customers. Logs: Netlify → Functions → planner → Logs.
// =============================================================================

export default async (): Promise<Response> => {
  const secret = process.env.CRON_SECRET;
  const base = process.env.URL || 'https://chat.migrizo.com';
  if (!secret) {
    console.error('[planner] CRON_SECRET is not set — the planner cannot run.');
    return new Response('CRON_SECRET is not set', { status: 500 });
  }
  const started = Date.now();
  try {
    const res = await fetch(`${base}/api/planner/run`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(28_000),
    });
    const text = await res.text();
    console.log(`[planner] HTTP ${res.status} in ${Date.now() - started}ms ${text.slice(0, 300)}`);
    return new Response(null, { status: res.ok ? 200 : 502 });
  } catch (e) {
    console.error(`[planner] call failed after ${Date.now() - started}ms`, e);
    return new Response(null, { status: 500 });
  }
};

export const config = {
  schedule: '*/10 * * * *',
};
