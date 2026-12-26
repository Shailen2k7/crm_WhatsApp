// =============================================================================
// NETLIFY SCHEDULED FUNCTION — the call cards run (26 Dec 2026).
// -----------------------------------------------------------------------------
// Every 5 minutes: the candidate summary for each booked call (Taskorra shows it), and a
// WhatsApp line to a customer whose call the team cancelled or moved (lib/briefs).
// =============================================================================

export default async (): Promise<Response> => {
  const secret = process.env.CRON_SECRET;
  const base = process.env.URL || 'https://chat.migrizo.com';
  if (!secret) {
    console.error('[briefs] CRON_SECRET is not set — the call cards cannot run.');
    return new Response('CRON_SECRET is not set', { status: 500 });
  }
  const started = Date.now();
  try {
    const res = await fetch(`${base}/api/briefs/run`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(28_000),
    });
    const text = await res.text();
    console.log(`[briefs] HTTP ${res.status} in ${Date.now() - started}ms ${text.slice(0, 300)}`);
    return new Response(null, { status: res.ok ? 200 : 502 });
  } catch (e) {
    console.error(`[briefs] call failed after ${Date.now() - started}ms`, e);
    return new Response(null, { status: 500 });
  }
};

export const config = {
  schedule: '*/5 * * * *',
};
