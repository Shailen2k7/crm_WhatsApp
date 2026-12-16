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
import { randomUUID } from 'node:crypto';
import { sendText } from '@/lib/interakt';
import { loadState, saveState, loadIndex, saveIndex } from '@/lib/ai/store';
import { resumeChat } from '@/lib/ai/engine';
import { loadLearned, saveLearned } from '@/lib/ai/learned';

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
  let body: { action?: string; enabled?: boolean; conversationId?: string; answer?: string; send?: boolean; id?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: 'Bad request.' }, { status: 400 }); }

  // ANSWER AND TEACH: Shailen answers a chat James handed over. The answer can go
  // to the customer (only while WhatsApp allows a typed reply), it is saved as a
  // lesson James reads on every chat, and the chat goes back to James.
  if (body.action === 'teach') {
    const conv = body.conversationId || '';
    const answer = (body.answer || '').trim();
    if (!UUID.test(conv)) return NextResponse.json({ ok: false, error: 'Unknown chat.' }, { status: 400 });
    if (answer.length < 2) return NextResponse.json({ ok: false, error: 'Write your answer first.' }, { status: 400 });
    if (answer.length > 1200) return NextResponse.json({ ok: false, error: 'Keep the answer under 1,200 characters.' }, { status: 400 });
    const { data: c } = await admin.from('relay_conversations').select('id, phone_e164, last_inbound_at, lead_id').eq('id', conv).eq('workspace_id', who.ws).maybeSingle();
    if (!c) return NextResponse.json({ ok: false, error: 'Unknown chat.' }, { status: 404 });
    const [state, idx] = await Promise.all([loadState(admin, who.ws, conv), loadIndex(admin, who.ws)]);
    const hold = idx.holds[conv];
    const situation = (state.holdReason || hold?.reason || '').trim();
    if (state.status !== 'hold' || !situation) return NextResponse.json({ ok: false, error: 'This chat is no longer waiting for you.' }, { status: 409 });
    const now = Date.now();
    const at = new Date(now).toISOString();
    const name = hold?.name || 'Customer';

    let sent: 'sent' | 'not_sent' | 'window_closed' = 'not_sent';
    let sendError: string | null = null;
    if (body.send) {
      const inbound = (c as { last_inbound_at: string | null }).last_inbound_at;
      if (!inbound || now - new Date(inbound).getTime() > 23 * 3_600_000) sent = 'window_closed';
      else {
        const { data: row, error: insErr } = await admin.from('relay_messages').insert({ workspace_id: who.ws, conversation_id: conv, direction: 'out', status: 'queued', sent_by: who.user.id, body: answer }).select('id').single();
        if (insErr || !row) return NextResponse.json({ ok: false, error: 'The reply could not be saved to the chat, so nothing was sent.' }, { status: 500 });
        const r = await sendText({ phoneE164: (c as { phone_e164: string }).phone_e164, message: answer, callbackData: (row as { id: string }).id });
        await admin.from('relay_messages').update({
          status: r.ok ? 'sent' : 'failed', provider_msg_id: r.ok ? r.providerMsgId || null : null,
          error_code: r.ok ? null : r.code || 'unknown', error_detail: r.ok ? null : (r.detail || '').slice(0, 500), updated_at: at,
        }).eq('id', (row as { id: string }).id);
        if (r.ok) { sent = 'sent'; await admin.from('relay_conversations').update({ last_message_at: at, last_direction: 'out' }).eq('id', conv); }
        else sendError = r.detail || r.code || 'send failed';
      }
    }

    const lessons = await loadLearned(admin, who.ws);
    lessons.push({ id: randomUUID(), at, name, situation: situation.slice(0, 400), answer: answer.slice(0, 1200) });
    await saveLearned(admin, who.ws, lessons);

    await resumeChat(admin, conv, state);
    state.log.push({ at, kind: 'taught', note: `Shailen answered${sent === 'sent' ? ' the customer' : ''} and taught the assistant: ${answer.slice(0, 120)}` });
    await saveState(admin, who.ws, conv, state);
    const fresh = await loadIndex(admin, who.ws);
    if (fresh.holds[conv]) { delete fresh.holds[conv]; await saveIndex(admin, who.ws, fresh); }
    return NextResponse.json({ ok: true, sent, sendError });
  }

  if (body.action === 'forget') {
    const lessons = await loadLearned(admin, who.ws);
    const next = lessons.filter((l) => l.id !== body.id);
    if (next.length === lessons.length) return NextResponse.json({ ok: false, error: 'Already removed.' }, { status: 404 });
    await saveLearned(admin, who.ws, next);
    return NextResponse.json({ ok: true });
  }

  if (body.action !== 'riya_auto' || typeof body.enabled !== 'boolean') return NextResponse.json({ ok: false, error: 'Unknown action.' }, { status: 400 });
  const now = new Date().toISOString();
  const { data, error } = await admin.from('relay_automations').update({ enabled: body.enabled, updated_at: now, ...(body.enabled ? { activated_at: now } : {}) })
    .eq('workspace_id', who.ws).eq('key', RIYA_AUTO_KEY).select('id');
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  if (!data?.length) return NextResponse.json({ ok: false, error: 'Hand-overs are not set up for this workspace.' }, { status: 404 });
  return NextResponse.json({ ok: true });
}
