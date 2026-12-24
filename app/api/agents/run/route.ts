// =============================================================================
// AGENTS RUN — Show-up & After-call, Nurture and the Coach (phase 2, 16 Dec 2026).
// Called every 5 minutes by netlify/functions/agents.mts with CRON_SECRET, and
// by the Planner page (admin) for "Write today's report now".
// =============================================================================
import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { acquireTickLock, releaseTickLock } from '@/lib/automation/lock';
import { createRunContext, createAutomationAdminClient, isTimeoutError } from '@/lib/automation/run-context';
import { AI_BUDGET } from '@/lib/ai/engine';
import { aiCaller } from '@/lib/ai/auth';
import { AGENTS_LOCK_KEY } from '@/lib/agents/common';
import { runAgents } from '@/lib/agents/run';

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
  let only: 'coach' | 'nurture_build' | 'oliver' | 'offers' | undefined;
  if (presented) {
    const expected = process.env.CRON_SECRET || '';
    if (!expected) return NextResponse.json({ ok: false, error: 'CRON_SECRET is not set on the server.' }, { status: 500 });
    if (!secretMatches(presented, expected)) return NextResponse.json({ ok: false, error: 'Invalid cron secret.' }, { status: 401 });
    const own = req.nextUrl.searchParams.get('only');
    if (own === 'oliver' || own === 'offers') only = own;
  } else {
    const who = await aiCaller();
    if ('error' in who) return who.error;
    if (!who.isAdmin) return NextResponse.json({ ok: false, error: 'Only an admin can run the agents by hand.' }, { status: 403 });
    const body = await req.json().catch(() => ({})) as { only?: string };
    only = body.only === 'nurture_build' ? 'nurture_build' : 'coach';
  }
  const started = Date.now();
  const ctx = createRunContext(AI_BUDGET);
  const admin = createAutomationAdminClient(ctx);
  const durable = createAdminClient();
  if (!admin || !durable) { ctx.dispose(); return NextResponse.json({ ok: false, error: 'Server is not configured.' }, { status: 500 }); }
  const lock = await acquireTickLock(durable, AGENTS_LOCK_KEY);
  if (!lock.acquired) { ctx.dispose(); return NextResponse.json({ ok: true, skipped: 'busy', reason: lock.reason }); }
  try {
    const report = await runAgents({ admin, durable, ctx, only });
    return NextResponse.json({ ok: true, ms: Date.now() - started, ...report });
  } catch (e) {
    const timedOut = isTimeoutError(e);
    return NextResponse.json({ ok: false, error: timedOut ? 'A call took too long; the next run continues.' : e instanceof Error ? e.message : 'Run failed.', ms: Date.now() - started }, { status: timedOut ? 200 : 500 });
  } finally {
    ctx.dispose();
    await releaseTickLock(durable, lock.token, AGENTS_LOCK_KEY);
  }
}
