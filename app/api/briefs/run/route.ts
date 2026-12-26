// =============================================================================
// CALL CARDS RUN — the candidate summaries Taskorra shows, and the WhatsApp line
// to a customer whose call the team cancelled or moved (26 Dec 2026).
// Called every 5 minutes by netlify/functions/briefs.mts with CRON_SECRET.
// =============================================================================
import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { acquireTickLock, releaseTickLock } from '@/lib/automation/lock';
import { createRunContext, createAutomationAdminClient, isTimeoutError } from '@/lib/automation/run-context';
import { BRIEFS_LOCK_KEY, runBriefs } from '@/lib/briefs/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function POST(req: NextRequest) {
  const auth = req.headers.get('authorization') || '';
  const got = Buffer.from(auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '');
  const want = Buffer.from(process.env.CRON_SECRET || '');
  if (!want.length) return NextResponse.json({ ok: false, error: 'CRON_SECRET is not set on the server.' }, { status: 500 });
  if (got.length !== want.length || !timingSafeEqual(got, want)) return NextResponse.json({ ok: false, error: 'Invalid cron secret.' }, { status: 401 });
  const started = Date.now();
  const ctx = createRunContext({ stopStartingAfterMs: 8_000, hardStopMs: 23_000 });
  const admin = createAutomationAdminClient(ctx);
  const durable = createAdminClient();
  if (!admin || !durable) { ctx.dispose(); return NextResponse.json({ ok: false, error: 'Server is not configured.' }, { status: 500 }); }
  const lock = await acquireTickLock(durable, BRIEFS_LOCK_KEY);
  if (!lock.acquired) { ctx.dispose(); return NextResponse.json({ ok: true, skipped: 'busy' }); }
  try {
    return NextResponse.json({ ok: true, ...(await runBriefs({ admin, durable, ctx })), ms: Date.now() - started });
  } catch (e) {
    const slow = isTimeoutError(e);
    return NextResponse.json({ ok: false, error: slow ? 'A call took too long; the next run continues.' : e instanceof Error ? e.message : 'Run failed.', ms: Date.now() - started }, { status: slow ? 200 : 500 });
  } finally {
    ctx.dispose();
    await releaseTickLock(durable, lock.token, BRIEFS_LOCK_KEY);
  }
}
