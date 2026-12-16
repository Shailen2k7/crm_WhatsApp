// =============================================================================
// THE TEAM BOARD — one screen for the eight agents (Shailen, 16 Dec 2026).
// -----------------------------------------------------------------------------
// GET                      scoreboard · each agent (on/off, what it did today,
//                          what is lined up) · the team channel (hand-overs and
//                          actions, newest first) · tasks · what needs Shailen
// GET ?conversation=<id>   who owns this lead right now (the chat header badge)
// POST { action:'riya_auto', enabled }   let agents put leads in Riya's queue (admin)
//
// Nothing is stored for this page: it is composed from each agent's own records
// (the Planner's decisions, the Assistant's activity, AI calls, the agents'
// activity, sent rows, meetings), so it can never disagree with what happened.
// =============================================================================
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { aiCaller } from '@/lib/ai/auth';
import { buildBoard, ownerOf } from '@/lib/team/board';
import { RIYA_AUTO_KEY } from '@/lib/team/riya';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest) {
  const who = await aiCaller();
  if ('error' in who) return who.error;
  const admin = createAdminClient();
  if (!admin) return NextResponse.json({ ok: false, error: 'Server is not configured.' }, { status: 500 });
  try {
    const one = req.nextUrl.searchParams.get('conversation');
    if (one) {
      if (!UUID.test(one)) return NextResponse.json({ ok: false, error: 'Unknown chat.' }, { status: 400 });
      return NextResponse.json({ ok: true, ...(await ownerOf(admin, who.ws, one, Date.now())) });
    }
    return NextResponse.json({ ok: true, isAdmin: who.isAdmin, ...(await buildBoard(admin, who.ws, Date.now())) });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : 'Could not load the team.' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const who = await aiCaller();
  if ('error' in who) return who.error;
  if (!who.isAdmin) return NextResponse.json({ ok: false, error: 'Only an admin can change this.' }, { status: 403 });
  const admin = createAdminClient();
  if (!admin) return NextResponse.json({ ok: false, error: 'Server is not configured.' }, { status: 500 });
  let body: { action?: string; enabled?: boolean };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: 'Bad request.' }, { status: 400 }); }
  if (body.action !== 'riya_auto' || typeof body.enabled !== 'boolean') return NextResponse.json({ ok: false, error: 'Unknown action.' }, { status: 400 });
  const now = new Date().toISOString();
  const { data, error } = await admin.from('relay_automations').update({ enabled: body.enabled, updated_at: now, ...(body.enabled ? { activated_at: now } : {}) })
    .eq('workspace_id', who.ws).eq('key', RIYA_AUTO_KEY).select('id');
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  if (!data?.length) return NextResponse.json({ ok: false, error: 'Hand-overs are not set up for this workspace.' }, { status: 404 });
  return NextResponse.json({ ok: true });
}
