// =============================================================================
// THE NEXT CALL, inside the chat (26 Dec 2026).
// GET  ?lead=<id>&phone=<number>            this person's next upcoming call
// POST { meetingId, offer }                 cancel it. The CRM cancels, emails the
//      customer and logs it; the WhatsApp line follows from lib/briefs/calls.ts.
// =============================================================================
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { aiCaller } from '@/lib/ai/auth';
import { cancelMeetingByStaff, meetingsFor } from '@/lib/ai/booking';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 26;

const UUID = /^[0-9a-f-]{36}$/i;

export async function GET(req: NextRequest) {
  const who = await aiCaller();
  if ('error' in who) return who.error;
  const admin = createAdminClient();
  if (!admin) return NextResponse.json({ ok: false, error: 'Server is not configured.' }, { status: 500 });
  const lead = req.nextUrl.searchParams.get('lead') || '';
  try {
    const all = await meetingsFor(admin, who.ws, { leadId: UUID.test(lead) ? lead : null, phoneE164: req.nextUrl.searchParams.get('phone') || '', email: null });
    const next = all.find((m) => m.status === 'upcoming' && Date.parse(m.starts_at) > Date.now());
    return NextResponse.json({ ok: true, call: next ? { id: next.id, startsAt: next.starts_at, meetLink: next.meet_link } : null });
  } catch { return NextResponse.json({ ok: false, error: 'Could not read the calendar.' }, { status: 500 }); }
}

export async function POST(req: NextRequest) {
  const who = await aiCaller();
  if ('error' in who) return who.error;
  const admin = createAdminClient();
  if (!admin) return NextResponse.json({ ok: false, error: 'Server is not configured.' }, { status: 500 });
  const body = (await req.json().catch(() => ({}))) as { meetingId?: string; offer?: boolean };
  if (!body.meetingId || !UUID.test(body.meetingId)) return NextResponse.json({ ok: false, error: 'Which call?' }, { status: 400 });
  const { data: m } = await admin.from('meetings').select('manage_token, status').eq('workspace_id', who.ws).eq('id', body.meetingId).maybeSingle();
  if (!m?.manage_token) return NextResponse.json({ ok: false, error: 'This call was not found.' }, { status: 404 });
  if (m.status !== 'upcoming') return NextResponse.json({ ok: false, error: 'This call is no longer upcoming.' }, { status: 409 });
  const r = await cancelMeetingByStaff({ token: m.manage_token as string, offer: body.offer === true });
  if (!r.ok) return NextResponse.json({ ok: false, error: r.reason === 'not_upcoming' ? 'This call is no longer upcoming.' : 'Could not cancel. Please try again in a minute.' }, { status: 502 });
  return NextResponse.json({ ok: true, emailed: r.emailed });
}
