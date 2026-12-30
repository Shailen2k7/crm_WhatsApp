// =============================================================================
// CHARLOTTE · CALL SCREENER (Shailen, 21 Dec 2026).
// -----------------------------------------------------------------------------
// Anyone can book a call with Shailen on the public booking page, including
// people with no CV, no LinkedIn and no verdict (Kamal Thakur, 21 Dec: "None of
// these", wanted a sponsored job). Charlotte checks every such booking:
//
// Since 26 Dec 2026 (Shailen: "we will cancel the call if the person does not
// give the CV or LinkedIn. Why are we not following this?") she checks EVERY
// call, also the ones James and Riya book. Before, theirs were skipped, so
// someone who only wrote "Call me" had a call with nothing known about them.
//
//   1. ASK      right after the booking, if we have no CV and no LinkedIn:
//               "sc1" asks for their LinkedIn profile (required to keep the
//               call). When James booked it he has already asked in the chat,
//               so sc1 is not sent on top. James, when they reply, asks for at
//               least their industry, job role and years of experience.
//               Since 30 Dec 2026 the decision for a call booked in time is the evening before (8pm),
//               with the two reminders 6 and 3 hours before that; same-day bookings keep 2 hours.
//   2. REMIND   6 hours before the call and again 3 hours before (Shailen, 23
//               Dec 2026), unless a CV, a LinkedIn link or their job details
//               came: "sc2" both times. "Ok", "sure" or a question about the
//               time does not stop the reminders. A 6-hour reminder that would
//               fall in the night goes at 8pm the evening before.
//   3. DECIDE   2 hours before the call. With a CV, LinkedIn or an assessment
//               the call stays. Otherwise Claude reads the form, the booking
//               note and the chat, with the campaign (GTV, Innovator Founder
//               or Australian PR):
//                 keep         clear job details
//                 cancel       nothing about their work; rated not eligible;
//                              only wants a sponsored job; another visa
//                 ask Shailen  anything unclear (Needs Shailen on the Team page)
//               A cancel marks the call cancelled in the CRM (reminders stop,
//               the calendar updates), sends "sc3" and an
//               email from the CRM with the same words.
//
// CANCELLED AT ONCE (28 Dec 2026): someone told "not eligible" on WhatsApp with no other route
// (noCallAllowed in lib/ai/brain.ts), whoever booked the call, CV or not. They get one kind line
// in the open chat and a plain email; never sc3, which invites them to book again.
//
// THE CV IS READ (30 Dec 2026): a call James or Riya booked used to stay as soon as a CV was on
// file, whatever it said (an e-commerce account manager reached Shailen that way). Now, when nobody
// has judged the person, she reads the CV right after the booking: a clear no-fit is cancelled with
// one kind line, anything mixed goes to Shailen. If the team wrote that they fit, she only asks.
//
// ASKED, NEVER CANCELLED: rated eligible or highly eligible by the team, James or a
// verdict in the chat (not a rating copied from the ad form, 28 Dec 2026), an Australia lead
// James assessed as a fit, spotlight. With a comment by the team: never cancelled
// by her, she asks Shailen.
// NOT TOUCHED AT ALL: added by hand; paying clients; anyone who already had a
// call with Shailen; won / invoice sent; calls booked before the switch went on.
//
// Switch: relay_automations "agent_screener". OFF = shadow mode: it works out
// what it would do and shows it on the Team page, but sends and cancels nothing.
// It also waits (shadow) until sc1, sc2 and sc3 exist in the templates list.
// =============================================================================
import { AUS_FIT_TAGS } from '@/lib/aus/facts';
import { RULE, DAY, HOUR, ms, short, istHour, askClaude, log, type Admin, type AgentsStore, type AgentRule } from './common';
import { sendTemplateToLead, firstNameOf } from '@/lib/send-template';
import { cancelMeetingByStaff, cancelMeetingSigned } from '@/lib/ai/booking';
import { loadState } from '@/lib/ai/store';
import { sendNudge } from '@/lib/aus/nudge';
import { isClient, loadClients } from '@/lib/clients';
import { isProfileAsk, LINKEDIN_LINK_RE, noCallAllowed, verdictInThread, WORK_RE, NO_ROUTE_CLOSE } from '@/lib/ai/brain';
import { readableBody } from '@/lib/readable';
import { headAndTail } from '@/lib/cv-extract';
import type { RunContext } from '@/lib/automation/run-context';

export const SCREEN_TEMPLATES = { ask: 'sc1', remind: 'sc2', cancel: 'sc3' } as const;
const REMIND_BEFORE = 6 * HOUR;
const REMIND2_BEFORE = 3 * HOUR;
const DECIDE_BEFORE = 2 * HOUR;
/** A team note that only says we are waiting for something ("Waiting for resume"): it tells us nothing about the person. */
export const CHASING_NOTE_RE = /^(still )?(waiting|awaiting|asked|requested|need|needs|pending|no|not|didn'?t|did not|yet to)\b.{0,30}\b(resume|cv|linked ?in|profile|response|respond(ing|ed)?|reply|replied|answer(ed|ing)?|pick(ed|ing)?( up)?)\W*$/i;
/** Too close to the call to cancel it. */
const TOO_LATE = 20 * 60_000;
/** James books first and writes a few seconds later: his own ask is waited for before sc1. */
const JAMES_WRITES = 4 * 60_000;
/** They said something about their work: the reminders stop, and the decision reads it. */
const FORM_RE = /filled (in|out) your form/i;
export const saysTheirWork = (body: string | null): boolean => !FORM_RE.test(body || '') && WORK_RE.test(body || '');
const LOOK_AHEAD = 14 * DAY;
const POSITIVE = new Set(['eligible', 'highly_eligible']);
/**
 * Who really looked at the person: the team, James from their CV, or a verdict sent in the chat.
 * "rule" and "derived" only copy what they ticked on the ad form (28 Dec 2026: an appliance
 * technician who had ticked "tech" was kept as "already assessed").
 */
const CHECKED_SOURCES = new Set(['manual', 'ai', 'whatsapp']);
export const ratedFromFormOnly = (l: { eligibility: string | null; eligibility_source: string | null }): boolean =>
  POSITIVE.has(l.eligibility || '') && !CHECKED_SOURCES.has(l.eligibility_source || '');
/** We wrote to them that they were assessed as eligible (also when Meta did not deliver it): somebody did check, whatever the source field says. */
export const TOLD_ELIGIBLE_RE = /assessed as (highly )?eligible for|eligible to explore the uk innovator founder/i;
/** Someone on the team typed that they fit: she never cancels over that, she asks. */
const TEAM_SAYS_FIT_RE = /\b(good|great|strong|perfect) (match|fit|profile|candidate)\b|\byou (can|could|may) apply\b|\b(are|is|be|you'?re) (highly )?eligible\b/i;
const teamSaysFit = (chat: Msg[]): boolean => chat.some((x) => x.direction === 'out' && !!x.sent_by && !x.template_name
  && (x.template_values as { ai?: boolean } | null)?.ai !== true && TEAM_SAYS_FIT_RE.test(x.body || '') && !/\bnot (a (good|great|strong) |eligible)/i.test(x.body || ''));
const PROTECTED_STAGES = new Set(['won', 'invoice_sent']);
const CLAUDE_PER_RUN = 2;

export type ScreenDecision = 'keep' | 'cancel' | 'ask_shailen';
export interface ScreenEntry {
  meetingId: string; leadId: string; conv: string | null; name: string; startsAt: string; campaign: string;
  /** Live sends that went out (ISO). */
  asked?: string; reminded?: string; reminded2?: string; cancelled?: string;
  /** A live ask that could not be sent (no chat, STOP, send failed): never cancelled without asking. */
  askFailed?: string;
  /** Shadow mode: what it would have sent, and when. */
  shadowAsk?: string; shadowRemind?: string; shadowRemind2?: string;
  decided?: { at: string; decision: ScreenDecision; reason: string; shadow: boolean };
  /** Why nothing could be sent, when that happened (shown on the Team page). */
  note?: string;
}

type Meeting = { id: string; lead_id: string | null; starts_at: string; status: string; notes: string | null; client_name: string | null; created_at: string; source: string | null; workspace_id: string; manage_token: string | null };
type Lead = {
  id: string; full_name: string | null; stage: string | null; visa_type: string | null; tags: string[] | null; retired_at: string | null;
  eligibility: string | null; eligibility_source: string | null; is_spotlight: boolean | null; profile_text: string | null; profile_received: boolean | null; cv_path: string | null;
  industry: string | null; intake: Record<string, unknown> | null; last_note_author_id: string | null; created_by: string | null;
};
type Msg = { conversation_id: string; direction: 'in' | 'out'; status: string | null; template_values: unknown; body: string | null; media_type: string | null; template_name: string | null; sent_by: string | null; created_at: string };

/** Which campaign they came from: decides the words in the messages and the rules Claude applies. */
export function campaignOf(lead: Pick<Lead, 'tags' | 'visa_type'>, inbound: string[]): { key: 'gtv' | 'ifv' | 'australia'; label: string } {
  if ((lead.tags || []).includes('australia') || inbound.some((b) => /australian\s+pr\b/i.test(b))) return { key: 'australia', label: 'Australian PR' };
  if (/ifv|innovator/i.test(lead.visa_type || '')) return { key: 'ifv', label: 'UK Innovator Founder Visa' };
  return { key: 'gtv', label: 'UK Global Talent Visa' };
}

/** 8pm IST the evening before the call. */
const eveOf = (startsAt: number): number => { const IST = 5.5 * HOUR; return Math.floor((startsAt + IST) / DAY) * DAY - IST - 4 * HOUR; };
/** Booked early enough for the evening-before decision (Shailen, 30 Dec 2026: "ask, then cancel early"). */
const early = (startsAt: number, bookedAt: number): boolean => bookedAt <= eveOf(startsAt) - 4 * HOUR;

/** When the first reminder is due: 6 hours before the decision's evening; for a late booking 6 hours before the call, never in the night. */
export function remindAt(startsAt: number, bookedAt = startsAt): number {
  if (early(startsAt, bookedAt)) return eveOf(startsAt) - REMIND_BEFORE;
  const t = startsAt - REMIND_BEFORE;
  return istHour(t) >= 9 ? t : eveOf(startsAt);
}
/** The second reminder: 3 hours before the same moment. */
export const remind2At = (startsAt: number, bookedAt: number): number => (early(startsAt, bookedAt) ? eveOf(startsAt) : startsAt) - REMIND2_BEFORE;

/** When the decision is due: 8pm the evening before. For a late booking 2 hours before, but never less than an hour after booking, and at least 45 minutes before the call. */
export function decideAt(startsAt: number, bookedAt: number): number {
  if (early(startsAt, bookedAt)) return eveOf(startsAt);
  const d = startsAt - DECIDE_BEFORE;
  if (d >= bookedAt + HOUR) return d;
  return Math.max(bookedAt + 30 * 60_000, Math.min(bookedAt + HOUR, startsAt - 45 * 60_000));
}

export async function runScreener(opts: {
  admin: Admin; durable: Admin; ctx: RunContext; ws: string; now: number; store: AgentsStore; rules: Map<string, AgentRule>;
}): Promise<{ checked: number; asked: number; reminded: number; cancelled: number; kept: number; toShailen: number; shadow: boolean; skipped: string[] }> {
  const { admin, durable, ctx, ws, now, store, rules } = opts;
  const rule = rules.get(RULE.screener);
  const out = { checked: 0, asked: 0, reminded: 0, cancelled: 0, kept: 0, toShailen: 0, shadow: true, skipped: [] as string[] };
  const screen = (store.screen ??= {});
  for (const [k, e] of Object.entries(screen)) if (ms(e.startsAt) < now - 2 * DAY) delete screen[k];

  // Live only when switched on AND the three templates exist; otherwise shadow.
  const { data: tpl } = await admin.from('relay_templates').select('name').eq('workspace_id', ws).in('name', Object.values(SCREEN_TEMPLATES));
  const haveTpl = new Set(((tpl || []) as { name: string }[]).map((t) => t.name));
  const missing = Object.values(SCREEN_TEMPLATES).filter((t) => !haveTpl.has(t));
  const live = !!rule?.enabled && missing.length === 0;
  out.shadow = !live;
  if (rule?.enabled && missing.length) out.skipped.push(`waiting for templates ${missing.join(', ')}`);
  // Live: only calls booked after the switch went on. Shadow: the last 2 days, to show what it would do.
  const since = live && rule?.activatedAt ? ms(rule.activatedAt) : now - 2 * DAY;

  // 1. Upcoming calls booked on the booking page.
  const { data: mt, error } = await admin.from('meetings')
    .select('id, lead_id, starts_at, status, notes, client_name, created_at, source, workspace_id, manage_token')
    .eq('workspace_id', ws).eq('status', 'upcoming').not('lead_id', 'is', null)
    .gte('starts_at', new Date(now).toISOString()).lte('starts_at', new Date(now + LOOK_AHEAD).toISOString())
    .gte('created_at', new Date(since).toISOString()).limit(300);
  if (error) throw new Error(`screener meetings: ${error.message}`);
  const meetings = ((mt || []) as Meeting[]).filter((m) => m.source === 'booking_page');
  if (!meetings.length) return out;
  const leadIds = [...new Set(meetings.map((m) => m.lead_id!))];

  const [clients, leadsRes, convRes, notesRes, pastRes, riyaRes, stopRes] = await Promise.all([
    loadClients(admin, ws),
    admin.from('leads').select('id, full_name, stage, visa_type, tags, retired_at, eligibility, eligibility_source, is_spotlight, profile_text, profile_received, cv_path, industry, intake, last_note_author_id, created_by').in('id', leadIds),
    admin.from('relay_conversations').select('id, lead_id, phone_e164, last_message_at').eq('workspace_id', ws).in('lead_id', leadIds),
    admin.from('notes').select('lead_id, body').in('lead_id', leadIds).not('author_id', 'is', null).limit(1000),
    admin.from('meetings').select('lead_id').in('lead_id', leadIds).eq('status', 'completed').limit(1000),
    admin.from('ai_calls').select('meeting_id').in('meeting_id', meetings.map((m) => m.id)).limit(1000),
    admin.from('relay_suppressions').select('phone_e164').eq('workspace_id', ws).limit(5000),
  ]);
  const leadById = new Map(((leadsRes.data || []) as Lead[]).map((l) => [l.id, l]));
  const convByLead = new Map<string, { id: string; phone_e164: string; last_message_at: string | null }>();
  for (const c of (convRes.data || []) as { id: string; lead_id: string; phone_e164: string; last_message_at: string | null }[]) {
    const p = convByLead.get(c.lead_id); if (!p || ms(c.last_message_at) > ms(p.last_message_at)) convByLead.set(c.lead_id, c);
  }
  if (notesRes.error || pastRes.error) throw new Error(`screener notes: ${(notesRes.error || pastRes.error)!.message}`);   // never decide without them
  const teamNote = new Set(((notesRes.data || []) as { lead_id: string; body: string | null }[]).filter((n) => !CHASING_NOTE_RE.test((n.body || '').trim())).map((n) => n.lead_id));
  const hadCall = new Set(((pastRes.data || []) as { lead_id: string }[]).map((n) => n.lead_id));
  const byRiya = new Set(((riyaRes.data || []) as { meeting_id: string }[]).map((n) => n.meeting_id));
  const stopped = new Set(((stopRes.data || []) as { phone_e164: string }[]).map((s) => s.phone_e164));

  // Their chat: what they wrote, files they sent, and our screener messages.
  const convIds = [...convByLead.values()].map((c) => c.id);
  const msgs: Msg[] = [];
  // Newest first, a few chats per read: the database returns 1,000 rows at most, and the latest message matters most.
  const groups: string[][] = [];
  for (let i = 0; i < convIds.length; i += 10) groups.push(convIds.slice(i, i + 10));
  const reads = await Promise.all(groups.map((ids) => admin.from('relay_messages').select('conversation_id, direction, status, template_values, body, media_type, template_name, sent_by, created_at')
    .in('conversation_id', ids).eq('is_internal', false).neq('status', 'failed')
    .order('created_at', { ascending: false }).limit(1000)));
  for (const r of reads) {
    if (r.error) throw new Error(`screener chats: ${r.error.message}`);           // never decide on a chat we could not read
    msgs.push(...((r.data || []) as Msg[]).reverse());
  }
  const chatOf = new Map<string, Msg[]>();
  for (const m of msgs) { if (!chatOf.has(m.conversation_id)) chatOf.set(m.conversation_id, []); chatOf.get(m.conversation_id)!.push(m); }

  // Rated from the ad form only: did anybody tell them they are eligible? Read on its own, with undelivered messages.
  const toldEligible = new Set<string>();
  const unsure = [...leadById.values()].filter(ratedFromFormOnly).map((l) => convByLead.get(l.id)?.id).filter((id): id is string => !!id);
  if (unsure.length) {
    const { data: told, error: toldErr } = await admin.from('relay_messages').select('conversation_id, body')
      .in('conversation_id', unsure).eq('direction', 'out').eq('is_internal', false).ilike('body', '%eligible%')
      .or('body.ilike.*assessed as*,body.ilike.*innovator founder*').order('created_at', { ascending: false }).limit(1000);
    if (toldErr) throw new Error(`screener verdicts: ${toldErr.message}`);                 // never decide without them
    for (const x of (told || []) as { conversation_id: string; body: string | null }[]) if (TOLD_ELIGIBLE_RE.test(x.body || '')) toldEligible.add(x.conversation_id);
  }

  let claudeLeft = CLAUDE_PER_RUN;
  const hour = istHour(now);
  for (const m of meetings.sort((a, b) => ms(a.starts_at) - ms(b.starts_at))) {
    if (!ctx.hasTime()) break;
    const lead = leadById.get(m.lead_id!);
    if (!lead || lead.retired_at) continue;
    // Never touched: added by hand, a paying client, or Shailen has spoken with them already.
    if (lead.created_by || hadCall.has(lead.id) || PROTECTED_STAGES.has(lead.stage || '') || isClient(clients, lead.id, convByLead.get(lead.id)?.phone_e164)) {
      if (screen[m.id] && !screen[m.id].cancelled) delete screen[m.id];
      continue;
    }
    // Asked for their CV or LinkedIn like everyone else, but the call always stays. A rating that only
    // copies the ad form does not count: those calls are decided like any other.
    const conv = convByLead.get(lead.id) || null;
    const chat = conv ? chatOf.get(conv.id) || [] : [];
    const formOnly = ratedFromFormOnly(lead) && !(conv && toldEligible.has(conv.id));
    const assessed = (POSITIVE.has(lead.eligibility || '') && !formOnly) || !!lead.is_spotlight || (lead.tags || []).some((t) => AUS_FIT_TAGS.includes(t));
    const teamKnows = teamNote.has(lead.id);
    const byJames = /booked on whatsapp/i.test(m.notes || '');
    const byUs = byJames || byRiya.has(m.id) || /booked by the ai caller/i.test(m.notes || '');
    out.checked += 1;
    const inbound = chat.filter((x) => x.direction === 'in');
    const camp = campaignOf(lead, inbound.map((x) => x.body || ''));
    const name = lead.full_name || m.client_name || 'there';
    const e: ScreenEntry = (screen[m.id] ??= { meetingId: m.id, leadId: lead.id, conv: conv?.id || null, name, startsAt: m.starts_at, campaign: camp.label });
    e.startsAt = m.starts_at;
    // One decision per call (a shadow decision is made again once it goes live).
    if (e.decided && e.decided.shadow === !live) { if (e.decided.decision === 'keep') out.kept += 1; continue; }

    const hasCv = !!(lead.profile_text || lead.profile_received || lead.cv_path) || inbound.some((x) => x.media_type === 'document');
    const hasLinkedIn = inbound.some((x) => LINKEDIN_LINK_RE.test(x.body || ''));
    const startMs = ms(m.starts_at);
    const bookedMs = ms(m.created_at);
    const canSend = live && !!conv && !stopped.has(conv.phone_e164);
    const values = [firstNameOf(name), camp.label];
    const send = async (key: string, template: string) => {
      if (!canSend || !conv) return false;
      if (!ctx.takeSend()) return false;
      const { data: claim, error: claimErr } = await durable.from('relay_automation_sent')
        .insert({ workspace_id: ws, automation_key: key, lead_id: lead.id, phone_e164: conv.phone_e164, method: 'template', detail: template, ok: false, error: 'in flight', attempts: 1, meeting_id: m.id })
        .select('id').single();
      if (claimErr || !claim) { ctx.giveBackSend(); return false; }
      const r = await sendTemplateToLead(admin, { workspaceId: ws, conversationId: conv.id, phoneE164: conv.phone_e164, templateName: template, language: 'en', lead: { full_name: name, visa_type: lead.visa_type }, values }, ctx);
      await durable.from('relay_automation_sent').update({ ok: r.ok, error: r.ok ? null : r.timedOut ? 'delivery unknown (timeout)' : (r.error || 'send failed').slice(0, 300) }).eq('id', (claim as { id: string }).id);
      return r.ok || !!r.timedOut;
    };

    const nowIso = new Date(now).toISOString();
    /** No route fits: cancelled in the calendar, one kind line in the chat, a plain email. Never sc3, which invites them to book again. */
    const cancelNoFit = async (reason: string): Promise<boolean> => {
      if (!m.manage_token || hour < 8 || hour >= 21) return false;                         // not in the night: the next morning run does it
      const c = await cancelMeetingByStaff({ token: m.manage_token, offer: false });
      if (!c.ok) { out.skipped.push(`${name}: the call could not be cancelled (${c.reason || 'no answer'}), trying again`); return false; }
      e.decided = { at: nowIso, decision: 'cancel', reason, shadow: false };
      e.cancelled = nowIso; out.cancelled += 1;
      // The chat is open for 24 hours after their last message; later the email alone tells them.
      const heard = Math.max(0, ...inbound.map((x) => ms(x.created_at)));
      const told = conv && now - heard < 23 * HOUR && !stopped.has(conv.phone_e164)
        ? (await sendNudge(admin, durable, ctx, { ws, leadId: lead.id, conv: conv.id, phone: conv.phone_e164, key: `${RULE.screener}_nofit:${m.id}`, detail: 'call cancelled: not eligible', text: `Hi ${firstNameOf(name)}, we have cancelled your call. ${NO_ROUTE_CLOSE}` })).sent : false;
      log(store, { agent: 'screener', name, conv: conv?.id || null, leadId: lead.id, note: `Cancelled the call: ${reason}${told ? ' (told on WhatsApp)' : ''}` }, now);
      return true;
    };
    // Told not eligible with no other route: this call should not exist, whoever booked it.
    if (lead.eligibility === 'not_eligible' && conv && !lead.is_spotlight && camp.key !== 'australia' && startMs - now >= TOO_LATE
      && noCallAllowed({ lead, state: await loadState(admin, ws, conv.id), messages: chat as Parameters<typeof noCallAllowed>[0]['messages'], held: false })) {
      const reason = 'Told not eligible on WhatsApp, and no other route fits.';
      if (teamKnows) {
        e.decided = { at: nowIso, decision: 'ask_shailen', reason, shadow: !live }; out.toShailen += 1;
        if (live && !store.todo.some((t) => t.meetingId === m.id && t.by === 'charlotte')) {
          store.todo.push({ leadId: lead.id, conv: conv.id, name, what: `${reason} The team wrote a note about them, so the call was not cancelled. Keep it, or cancel it in the CRM.`, due: m.starts_at, meetingId: m.id, at: nowIso, by: 'charlotte' });
        }
        continue;
      }
      if (!live) { e.decided = { at: nowIso, decision: 'cancel', reason, shadow: true }; continue; }
      if (m.manage_token) { await cancelNoFit(reason); continue; }
    }
    const haveProfile = hasCv || hasLinkedIn;
    // Nothing to check: we have their profile, and we booked the call or know the person.
    // A CV nobody has judged, whoever booked: she reads it as soon as it is there, not just before the call.
    let readCv = false;
    if (!assessed && !teamKnows && lead.eligibility !== 'not_eligible' && (lead.profile_text || '').length > 200) {
      const st = conv ? await loadState(admin, ws, conv.id) : null;
      const judged = !!st?.verdict || Object.keys(st?.others || {}).length > 0 || (!!st?.ausRoute && st.ausRoute !== 'not_fit') || !!verdictInThread(chat as unknown as Parameters<typeof verdictInThread>[0]);
      readCv = !judged;
      // James answers a CV in the chat first: ten minutes for his verdict.
      const cvAt = Math.max(0, ...inbound.filter((x) => x.media_type === 'document').map((x) => ms(x.created_at)));
      if (readCv && now - Math.max(bookedMs, cvAt) < 10 * 60_000 && startMs - now > HOUR) continue;
    }
    if (haveProfile && !readCv && (byUs || assessed || teamKnows)) { if (screen[m.id] && !e.decided) delete screen[m.id]; continue; }
    // James asked in the chat when he booked it: that is the first ask, sc1 is not sent as well.
    const jamesAsk = chat.find((x) => isProfileAsk(x as Parameters<typeof isProfileAsk>[0]) && !x.template_name && ms(x.created_at) >= bookedMs - 10 * 60_000);
    if (live && !haveProfile && !e.asked && !e.askFailed && jamesAsk) e.asked = jamesAsk.created_at;
    if (byJames && !e.asked && !haveProfile && now - bookedMs < JAMES_WRITES) continue;
    const askedAt = ms(live ? e.asked : e.shadowAsk);
    const tried = live ? !!(e.asked || e.askFailed) : !!e.shadowAsk;
    const reminded = live ? !!e.reminded : !!e.shadowRemind;
    const reminded2 = live ? !!e.reminded2 : !!e.shadowRemind2;

    // 1. ASK: no CV and no LinkedIn. Right after a booking at any hour (they are on their phone), otherwise 9am–9pm.
    if (!haveProfile && !tried && now < decideAt(startMs, bookedMs) && (now - bookedMs < 20 * 60_000 || (hour >= 9 && hour < 21))) {
      if (!live) e.shadowAsk = nowIso;
      else if (await send(`${RULE.screener}_ask:${m.id}`, SCREEN_TEMPLATES.ask)) {
        e.asked = nowIso; out.asked += 1;
        log(store, { agent: 'screener', name, conv: conv?.id || null, leadId: lead.id, note: `Asked for LinkedIn before the ${camp.label} call (sc1).` }, now);
      } else if (ctx.hasTime()) { e.askFailed = nowIso; e.note = !conv ? 'no WhatsApp chat: could not ask' : stopped.has(conv.phone_e164) ? 'said STOP: not asked' : 'sc1 could not be sent'; }
      continue;
    }

    // 2. REMIND: 6 hours before and again 3 hours before, while they have shared nothing about their work.
    const repliedSinceAsk = askedAt > 0 && inbound.some((x) => (x.media_type === 'image' && ms(x.created_at) > askedAt) || saysTheirWork(x.body)) || saysTheirWork(m.notes);
    const lastNudge = Math.max(askedAt, ms(live ? e.reminded : e.shadowRemind));
    if (!haveProfile && askedAt > 0 && !reminded && !repliedSinceAsk && now >= remindAt(startMs, bookedMs) && now < Math.min(remind2At(startMs, bookedMs), decideAt(startMs, bookedMs))
      && now - askedAt >= 2 * HOUR && hour >= 9 && hour < 21) {
      if (!live) e.shadowRemind = nowIso;
      else if (await send(`${RULE.screener}_remind:${m.id}`, SCREEN_TEMPLATES.remind)) {
        e.reminded = nowIso; out.reminded += 1;
        log(store, { agent: 'screener', name, conv: conv?.id || null, leadId: lead.id, note: 'Reminded them to share LinkedIn or their job role (sc2).' }, now);
      } else e.reminded = nowIso;                                                       // one try only
      continue;
    }

    if (!haveProfile && askedAt > 0 && !reminded2 && !repliedSinceAsk && now >= remind2At(startMs, bookedMs) && now < decideAt(startMs, bookedMs)
      && now - lastNudge >= HOUR && hour >= 8 && hour < 21) {
      if (!live) e.shadowRemind2 = nowIso;
      else if (await send(`${RULE.screener}_remind2:${m.id}`, SCREEN_TEMPLATES.remind)) {
        e.reminded2 = nowIso; out.reminded += 1;
        log(store, { agent: 'screener', name, conv: conv?.id || null, leadId: lead.id, note: 'Last reminder before the call is decided: share LinkedIn or their job role (sc2).' }, now);
      } else e.reminded2 = nowIso;                                                      // one try only
      continue;
    }

    // 3. DECIDE, 2 hours before the call.
    if (!readCv && now < decideAt(startMs, bookedMs)) continue;
    if (assessed || startMs - now < TOO_LATE) {
      e.decided = { at: nowIso, decision: 'keep', reason: assessed ? 'Already assessed as a fit; the call stays, still no CV or LinkedIn.' : 'Too close to the call to cancel it.', shadow: !live };
      out.kept += 1;
      continue;
    }
    // A no-fit call is cancelled between 8am and 9pm only: the CV is read then, not over and over in the night.
    if (readCv && (hour < 8 || hour >= 21)) continue;
    if (claudeLeft <= 0 || ctx.elapsedMs() > 12_000) continue;
    claudeLeft -= 1;
    // Asked = one of our messages really went (a refused one is not counted).
    const reached = live ? chat.some((x) => x.direction === 'out' && x.status !== 'failed' && (x.template_name === SCREEN_TEMPLATES.ask || x.template_name === SCREEN_TEMPLATES.remind || x === jamesAsk) && ms(x.created_at) >= bookedMs - 10 * 60_000) : askedAt > 0;
    let verdict: { decision: ScreenDecision; reason: string };
    try {
      verdict = await askClaude<{ decision: ScreenDecision; reason: string }>(store, now, {
        system: SCREEN_PROMPT,
        user: briefOf({ lead, meeting: m, camp, hasCv, hasLinkedIn, asked: reached, chat, now }),
        schema: SCREEN_SCHEMA, maxTokens: 400, strong: true, timeoutMs: Math.max(5_000, Math.min(12_000, 20_000 - ctx.elapsedMs())),
      });
    } catch (err) { out.skipped.push(`${name}: ${err instanceof Error ? err.message : 'Claude failed'}`); continue; }
    // A cancel needs us to have asked first, unless they were rated not eligible or want something we do not do.
    let decision = verdict.decision;
    if (decision === 'cancel' && !reached && !hasCv && !hasLinkedIn && lead.eligibility !== 'not_eligible' && !/sponsor|student|visitor|spouse|family|work permit|job offer/i.test(verdict.reason)) decision = 'ask_shailen';
    if (decision === 'cancel' && teamSaysFit(chat)) decision = 'ask_shailen';                // the team told them they fit: his call
    if (decision === 'cancel' && !canSend && live) decision = 'ask_shailen';
    if (decision === 'cancel' && !haveProfile && lead.eligibility !== 'not_eligible' && inbound.some((x) => x.media_type === 'image')) decision = 'ask_shailen';   // it may be a photo of their CV
    if (decision === 'cancel' && teamKnows) decision = 'ask_shailen';                     // somebody on the team has written about them
    // They sent a CV and it fits nothing: the kind close, and James never offers a call again.
    if (decision === 'cancel' && live && (lead.profile_text || '').length > 200) {
      if (await cancelNoFit(short(verdict.reason, 220)) && !['eligible', 'highly_eligible', 'not_eligible'].includes(formOnly ? '' : lead.eligibility || '')) {
        await durable.from('leads').update({ eligibility: 'not_eligible', eligibility_source: 'ai', eligibility_at: nowIso }).eq('id', lead.id);
      }
      continue;
    }
    e.decided = { at: nowIso, decision, reason: short(verdict.reason, 220), shadow: !live };

    if (decision === 'keep') { out.kept += 1; continue; }
    if (decision === 'ask_shailen') {
      out.toShailen += 1;
      if (live && !store.todo.some((t) => t.meetingId === m.id && t.by === 'charlotte')) {
        store.todo.push({ leadId: lead.id, conv: conv?.id || null, name, what: short(`Call ${new Date(startMs).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: 'numeric', minute: '2-digit' })} (${camp.label}): ${verdict.reason} Keep it, or cancel it in the CRM.`, 220), due: m.starts_at, meetingId: m.id, at: new Date(now).toISOString(), by: 'charlotte' });
        log(store, { agent: 'screener', name, conv: conv?.id || null, leadId: lead.id, note: `Asked Shailen to decide on the ${camp.label} call: ${short(verdict.reason, 160)}` }, now);
      }
      continue;
    }
    // Cancel.
    if (!live) continue;
    if (m.manage_token && await cancelMeetingSigned({ token: m.manage_token, reason: short(verdict.reason, 300) })) {
      e.cancelled = nowIso; out.cancelled += 1;
      const told = await send(`${RULE.screener}_cancel:${m.id}`, SCREEN_TEMPLATES.cancel);
      log(store, { agent: 'screener', name, conv: conv?.id || null, leadId: lead.id, note: `Cancelled the call: ${short(verdict.reason, 140)}${told ? ' (sc3 sent)' : ' (sc3 not sent)'}` }, now);
      continue;
    }
    // The CRM did not answer: cancelled here, straight in the calendar.
    const { data: upd } = await durable.from('meetings').update({ status: 'cancelled', updated_at: nowIso }).eq('id', m.id).eq('status', 'upcoming').select('id');
    if (!(upd || []).length) continue;                                                   // changed meanwhile
    await Promise.all([
      durable.from('meeting_reminders').update({ status: 'skipped' }).eq('meeting_id', m.id).eq('status', 'queued'),
      durable.from('meeting_activity').insert({ meeting_id: m.id, workspace_id: m.workspace_id, event: 'cancelled', meta: { by: 'screener', reason: short(verdict.reason, 300) } }),
    ]);
    e.cancelled = nowIso; out.cancelled += 1;
    const sent = await send(`${RULE.screener}_cancel:${m.id}`, SCREEN_TEMPLATES.cancel);
    log(store, { agent: 'screener', name, conv: conv?.id || null, leadId: lead.id, note: `Cancelled the call: ${short(verdict.reason, 140)}${sent ? ' (sc3 sent)' : ' (sc3 not sent)'}` }, now);
  }
  return out;
}

export function briefOf(a: { lead: Lead; meeting: Meeting; camp: { key: string; label: string }; hasCv: boolean; hasLinkedIn: boolean; asked: boolean; chat: Msg[]; now: number }): string {
  const intake = a.lead.intake ? Object.entries(a.lead.intake).map(([k, v]) => `${k}: ${short(String(v), 80)}`).join('; ') : 'none';
  const lines = a.chat.slice(-30).map((x) => `${x.direction === 'in' ? 'Customer' : x.sent_by ? 'Team' : 'Us (automatic)'}${x.template_name ? ` [template ${x.template_name}]` : ''}: ${short(readableBody(x.body) || (x.media_type ? `[${x.media_type}]` : ''), 300)}`);
  return [
    `Campaign: ${a.camp.label}.`,
    `Form answers: ${intake}. Field: ${a.lead.industry || 'not given'}.`,
    `Rating in the CRM: ${ratedFromFormOnly(a.lead) ? 'none (only the field they ticked on the ad form)' : a.lead.eligibility || 'none'}.`,
    ...(campaignOf(a.lead, []).key === 'australia' ? [`Australia check: ${(a.lead.tags || []).find((t) => t.startsWith('aus_')) || 'not assessed yet'}.`] : []),
    `CV on file: ${a.hasCv ? 'yes' : 'no'}. LinkedIn link in the chat: ${a.hasLinkedIn ? 'yes' : 'no'}.`,
    `We asked them for their CV or LinkedIn before the call: ${a.asked ? 'yes' : 'no'}.`,
    `Note they typed when booking: ${short(a.meeting.notes, 300) || 'none'}.`,
    `Call: ${Math.round((ms(a.meeting.starts_at) - a.now) / 60_000)} minutes from now.`,
    ...((a.lead.profile_text || '').length > 200 ? [`Their CV:\n<cv>\n${headAndTail(a.lead.profile_text!, 6000)}\n</cv>`] : []),
    'Chat (oldest first, last 30):',
    ...(lines.length ? lines : ['(no messages)']),
  ].join('\n');
}

export const SCREEN_PROMPT = `You screen calls booked with Shailen, founder of Migrizo, an immigration consultancy. People book his 30-minute call themselves on a public page; he only wants calls with people who could fit a visa route Migrizo handles. Decide for one booking: keep, cancel or ask_shailen.

Routes by campaign:
- UK Global Talent Visa: professionals in tech (software, data, AI, cloud, cybersecurity, product), research (PhD, researchers, academics, scientists, engineers in R&D) and arts and culture, normally with several years of experience.
- UK Innovator Founder Visa: people with their own business idea or company to start in the UK.
- Australian PR (Shailen, 21 Dec 2026): Skilled PR 189/190 for nurses and healthcare professionals, doctors, pharmacists, civil, mechanical and electrical engineers, teachers, carpenters, electricians and plumbers, ICT and cyber security professionals, and science professionals, under 45; the National Innovation Visa 858 for highly accomplished IT, research, medical or engineering people. For an Australia booking, the "Australia check" line counts instead of the CRM rating: aus_189190, aus_190 or aus_858 = keep; aus_not_fit = cancel; aus_gap = ask_shailen. "Skilled" visas to Australia are what this campaign is for: only a UK Skilled Worker visa or a sponsored job counts as another visa.

keep: they shared a LinkedIn link or CV, or wrote clear details of their work in the chat or booking note (at least their industry and job role), and nothing shows they only want something we do not do. When in doubt between keep and cancel because of thin details, choose ask_shailen.
cancel, only in these cases:
- They gave nothing about their work (no LinkedIn, no CV, no job role) although we asked before the call. The field they ticked on the ad form does not count as work details: if they never replied with their job, cancel.
- The CRM rating is not_eligible and nothing new since suggests otherwise.
- They told us their work and it clearly fits none of the routes above, for example appliance or vehicle repair, driving, security, cleaning, delivery, shop or restaurant work, with no tech, research, arts or business side. What they ticked on the ad form never outweighs what they wrote themselves. If the work is on the Australian PR list (for example an electrician or an engineer) while they booked for another route, choose ask_shailen.
- They clearly want a job with visa sponsorship, a work permit or job offer, or another visa (student, visitor, family, spouse, skilled worker), not the routes above.
When the CV is given, the CV decides, not the job title or the form:
- Judge the main work of the last several years. A computer degree or a short tech job long ago does not make a tech profile: account, supplier, inventory, sales, HR, recruitment, accounting, administration and customer service careers fit no route, so cancel. Someone who shared a CV like that is not a "keep".
- Read the chat for whose profile the call is about. If it is about another person (a wife, husband, child) or about art, music, film or design work the CV does not show, choose ask_shailen, never cancel.
- On a UK booking, civil, mechanical, electrical and other non-software engineers, nurses, pharmacists, teachers, qualified tradespeople and science professionals fit Australian PR instead: ask_shailen and say so, never cancel.
- Product owners, project managers and business analysts in IT delivery fit the Innovator Founder Visa: keep.
- A business owner, a founder, or anyone with a real UK business idea: keep or ask_shailen.
- If a "Team" message says they fit or can apply, choose ask_shailen, never cancel.
ask_shailen: anything unclear, mixed or unusual.

reason: one short plain sentence for Shailen saying what decided it.`;

export const SCREEN_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['decision', 'reason'],
  properties: { decision: { type: 'string', enum: ['keep', 'cancel', 'ask_shailen'] }, reason: { type: 'string' } },
};
