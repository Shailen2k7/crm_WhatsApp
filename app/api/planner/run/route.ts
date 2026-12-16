// =============================================================================
// PLANNER RUN — the Sales Planner looks at the leads that changed (shadow mode).
// -----------------------------------------------------------------------------
// Called every 10 minutes by the Netlify function `planner` with CRON_SECRET,
// and by the Planner page (as a signed-in admin) for "Run now". It sends no
// message to anyone; it only stores its decisions.
// =============================================================================
import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { acquireTickLock, releaseTickLock } from '@/lib/automation/lock';
import { aiCaller } from '@/lib/ai/auth';
import { PLANNER_LOCK_KEY, runPlanner } from '@/lib/planner/planner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

function secretMatches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(req: NextRequest) {
  const auth = req.headers.get('authorization') || '';
  const presented = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : req.headers.get('x-cron-secret');
  if (presented) {
    const expected = process.env.CRON_SECRET || '';
    if (!expected) return NextResponse.json({ ok: false, error: 'CRON_SECRET is not set on the server.' }, { status: 500 });
    if (!secretMatches(presented, expected)) return NextResponse.json({ ok: false, error: 'Invalid cron secret.' }, { status: 401 });
  } else {
    const who = await aiCaller();
    if ('error' in who) return who.error;
    if (!who.isAdmin) return NextResponse.json({ ok: false, error: 'Only an admin can run the planner by hand.' }, { status: 403 });
  }
  const admin = createAdminClient();
  if (!admin) return NextResponse.json({ ok: false, error: 'Server is not configured.' }, { status: 500 });

  const lock = await acquireTickLock(admin, PLANNER_LOCK_KEY);
  if (!lock.acquired) return NextResponse.json({ ok: true, skipped: 'busy', reason: lock.reason });
  try {
    const run = await runPlanner({ admin, deadlineMs: 24_000 });
    return NextResponse.json({ ok: true, ...run });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : 'Run failed.' }, { status: 500 });
  } finally {
    await releaseTickLock(admin, lock.token, PLANNER_LOCK_KEY);
  }
}
