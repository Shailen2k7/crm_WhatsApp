// =============================================================================
// CHARLOTTE · CALL SCREENER (Shailen, 21 Dec 2026).
// -----------------------------------------------------------------------------
// Anyone can book a call with Shailen on the public booking page, including
// people with no CV, no LinkedIn and no verdict (Kamal Thakur, 21 Dec: "None of
// these", wanted a sponsored job). Charlotte checks every such booking:
//
//   1. ASK      right after the booking, if we have no CV and no LinkedIn:
//               "sc1" asks for their LinkedIn profile (required to keep the
//               call). James, when they reply, asks for at least their
//               industry, job role and years of experience if they have none.
//   2. REMIND   6 hours before the call and again 3 hours before (Shailen, 23
//               Dec 2026), still nothing: "sc2" both times. A 6-hour reminder
//               that would fall in the night goes at 8pm the evening before.
//   3. DECIDE   2 hours before the call, Claude reads the form, the booking
//               note and the chat, with the campaign (GTV, Innovator Founder
//               or Australian PR):
//                 keep         LinkedIn, a CV, or clear job details
//                 cancel       nothing about their work; rated not eligible;
//                              only wants a sponsored job; another visa
//                 ask Shailen  anything unclear (Needs Shailen on the Team page)
//               A cancel marks the call cancelled in the CRM (reminders stop,
//               the calendar updates), sends "sc3" and an
//               email from the CRM with the same words.
//
// NEVER TOUCHED: rated eligible or highly eligible; an Australia lead James assessed as a fit; spotlight; any comment by
// the team on the lead; booked by James or Riya; anyone who already had a call
// with Shailen; won / invoice sent; calls booked before the switch went on.
//
// Switch: relay_automations "agent_screener". OFF = shadow mode: it works out
// what it would do and shows it on the Team page, but sends and cancels nothing.
// It also waits (shadow) until sc1, sc2 and sc3 exist in the templates list.
// =============================================================================
import { AUS_FIT_TAGS } from '@/lib/aus/facts';
import { RULE, DAY, HOUR, ms, short, istHour, askClaude, log, type Admin, type AgentsStore, type AgentRule } from './common';
import { sendTemplateToLead, firstNameOf } from '@/lib/send-template';
import { cancelMeetingSigned } from '@/lib/ai/booking';
import type { RunContext } from '@/lib/automation/run-context';

export const SCREEN_TEMPLATES = { ask: 'sc1', remind: 'sc2', cancel: 'sc3' } as const;
const REMIND_BEFORE = 6 * HOUR;
const REMIND2_BEFORE = 3 * HOUR;
const DECIDE_BEFORE = 2 * HOUR;
/** A reply that shares nothing about their work: they are still reminded. */
const ACK_RE = /^\W*(ok(ay)?|sure|yes|yeah|ya|no|hi|hello|hey|thanks?|thank you|noted|fine|done|great|will (do|share|send)[\w\s]{0,30}|i('ll| will) (share|send)[\w\s]{0,30}|(sure|ok(ay)?|yes)[, ]+(i('ll| will)|will|thanks?|thank you|sir)[\w\s]{0,30})?\W*$/i;
const LOOK_AHEAD = 14 * DAY;
const POSITIVE = new Set(['eligible', 'highly_eligible']);
const PROTECTED_STAGES = new Set(['won', 'invoice_sent']);
const LINKEDIN_RE = /linkedin\.com\/(in|pub)\//i;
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
  eligibility: string | null; is_spotlight: boolean | null; profile_text: string | null; profile_received: boolean | null; cv_path: string | null;
  industry: string | null; intake: Record<string, unknown> | null; last_note_author_id: string | null; created_by: string | null;
};
type Msg = { conversation_id: string; direction: 'in' | 'out'; body: string | null; media_type: string | null; template_name: string | null; sent_by: string | null; created_at: string };

/** Which campaign they came from: decides the words in the messages and the rules Claude applies. */
export function campaignOf(lead: Pick<Lead, 'tags' | 'visa_type'>, inbound: string[]): { key: 'gtv' | 'ifv' | 'australia'; label: string } {
  if ((lead.tags || []).includes('australia') || inbound.some((b) => /australian\s+pr\b/i.test(b))) return { key: 'australia', label: 'Australian PR' };
  if (/ifv|innovator/i.test(lead.visa_type || '')) return { key: 'ifv', label: 'UK Innovator Founder Visa' };
  return { key: 'gtv', label: 'UK Global Talent Visa' };
}

/** When the first reminder is due: 6 hours before; if that is before 9am IST, 8pm the evening before. */
export function remindAt(startsAt: number): number {
  const t = startsAt - REMIND_BEFORE;
  if (istHour(t) >= 9) return t;
  const IST = 5.5 * HOUR;
  return Math.floor((t + IST) / DAY) * DAY - IST - 4 * HOUR;
}

/** When the decision is due: 2 hours before, but never less than an hour after a late booking, and at least 45 minutes before the call. */
export function decideAt(startsAt: number, bookedAt: number): number {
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

  const [leadsRes, convRes, notesRes, pastRes, riyaRes, stopRes] = await Promise.all([
    admin.from('leads').select('id, full_name, stage, visa_type, tags, retired_at, eligibility, is_spotlight, profile_text, profile_received, cv_path, industry, intake, last_note_author_id, created_by').in('id', leadIds),
    admin.from('relay_conversations').select('id, lead_id, phone_e164, last_message_at').eq('workspace_id', ws).in('lead_id', leadIds),
    admin.from('notes').select('lead_id').in('lead_id', leadIds).not('author_id', 'is', null).limit(1000),
    admin.from('meetings').select('lead_id').in('lead_id', leadIds).eq('status', 'completed').limit(1000),
    admin.from('ai_calls').select('meeting_id').in('meeting_id', meetings.map((m) => m.id)).limit(1000),
    admin.from('relay_suppressions').select('phone_e164').eq('workspace_id', ws).limit(5000),
  ]);
  const leadById = new Map(((leadsRes.data || []) as Lead[]).map((l) => [l.id, l]));
  const convByLead = new Map<string, { id: string; phone_e164: string; last_message_at: string | null }>();
  for (const c of (convRes.data || []) as { id: string; lead_id: string; phone_e164: string; last_message_at: string | null }[]) {
    const p = convByLead.get(c.lead_id); if (!p || ms(c.last_message_at) > ms(p.last_message_at)) convByLead.set(c.lead_id, c);
  }
  const teamNote = new Set(((notesRes.data || []) as { lead_id: string }[]).map((n) => n.lead_id));
  const hadCall = new Set(((pastRes.data || []) as { lead_id: string }[]).map((n) => n.lead_id));
  const byRiya = new Set(((riyaRes.data || []) as { meeting_id: string }[]).map((n) => n.meeting_id));
  const stopped = new Set(((stopRes.data || []) as { phone_e164: string }[]).map((s) => s.phone_e164));

  // Their chat: what they wrote, files they sent, and our screener messages.
  const convIds = [...convByLead.values()].map((c) => c.id);
  const msgs: Msg[] = [];
  for (let i = 0; i < convIds.length; i += 100) {
    const { data } = await admin.from('relay_messages').select('conversation_id, direction, body, media_type, template_name, sent_by, created_at')
      .in('conversation_id', convIds.slice(i, i + 100)).eq('is_internal', false).neq('status', 'failed')
      .order('created_at', { ascending: true }).limit(3000);
    msgs.push(...((data || []) as Msg[]));
  }
  const chatOf = new Map<string, Msg[]>();
  for (const m of msgs) { if (!chatOf.has(m.conversation_id)) chatOf.set(m.conversation_id, []); chatOf.get(m.conversation_id)!.push(m); }

  let claudeLeft = CLAUDE_PER_RUN;
  const hour = istHour(now);
  for (const m of meetings.sort((a, b) => ms(a.starts_at) - ms(b.starts_at))) {
    if (!ctx.hasTime()) break;
    const lead = leadById.get(m.lead_id!);
    if (!lead || lead.retired_at) continue;
    // Never touched.
    if (POSITIVE.has(lead.eligibility || '') || lead.is_spotlight || lead.created_by || (lead.tags || []).some((t) => AUS_FIT_TAGS.includes(t)) || teamNote.has(lead.id) || lead.last_note_author_id
      || hadCall.has(lead.id) || byRiya.has(m.id) || /booked on whatsapp/i.test(m.notes || '') || PROTECTED_STAGES.has(lead.stage || '')) {
      if (screen[m.id] && !screen[m.id].cancelled) delete screen[m.id];
      continue;
    }
    out.checked += 1;
    const conv = convByLead.get(lead.id) || null;
    const chat = conv ? chatOf.get(conv.id) || [] : [];
    const inbound = chat.filter((x) => x.direction === 'in');
    const camp = campaignOf(lead, inbound.map((x) => x.body || ''));
    const name = lead.full_name || m.client_name || 'there';
    const e: ScreenEntry = (screen[m.id] ??= { meetingId: m.id, leadId: lead.id, conv: conv?.id || null, name, startsAt: m.starts_at, campaign: camp.label });
    e.startsAt = m.starts_at;
    // One decision per call (a shadow decision is made again once it goes live).
    if (e.decided && e.decided.shadow === !live) { if (e.decided.decision === 'keep') out.kept += 1; continue; }

    const hasCv = !!(lead.profile_text || lead.profile_received || lead.cv_path) || inbound.some((x) => x.media_type === 'document');
    const hasLinkedIn = inbound.some((x) => LINKEDIN_RE.test(x.body || ''));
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
    const askedAt = ms(live ? e.asked : e.shadowAsk);
    const tried = live ? !!(e.asked || e.askFailed) : !!e.shadowAsk;
    const reminded = live ? !!e.reminded : !!e.shadowRemind;
    const reminded2 = live ? !!e.reminded2 : !!e.shadowRemind2;

    // 1. ASK: no CV and no LinkedIn. Right after a booking at any hour (they are on their phone), otherwise 9am–9pm.
    if (!hasCv && !hasLinkedIn && !tried && now < decideAt(startMs, bookedMs) && (now - bookedMs < 20 * 60_000 || (hour >= 9 && hour < 21))) {
      if (!live) e.shadowAsk = nowIso;
      else if (await send(`${RULE.screener}_ask:${m.id}`, SCREEN_TEMPLATES.ask)) {
        e.asked = nowIso; out.asked += 1;
        log(store, { agent: 'screener', name, conv: conv?.id || null, leadId: lead.id, note: `Asked for LinkedIn before the ${camp.label} call (sc1).` }, now);
      } else if (ctx.hasTime()) { e.askFailed = nowIso; e.note = !conv ? 'no WhatsApp chat: could not ask' : stopped.has(conv.phone_e164) ? 'said STOP: not asked' : 'sc1 could not be sent'; }
      continue;
    }

    // 2. REMIND: 6 hours before and again 3 hours before, while they have shared nothing about their work.
    const repliedSinceAsk = askedAt > 0 && inbound.some((x) => ms(x.created_at) > askedAt && !ACK_RE.test((x.body || '').trim()));
    const lastNudge = Math.max(askedAt, ms(live ? e.reminded : e.shadowRemind));
    if (!hasCv && !hasLinkedIn && askedAt > 0 && !reminded && !repliedSinceAsk && now >= remindAt(startMs) && now < Math.min(startMs - REMIND2_BEFORE, decideAt(startMs, bookedMs))
      && now - askedAt >= 2 * HOUR && hour >= 9 && hour < 21) {
      if (!live) e.shadowRemind = nowIso;
      else if (await send(`${RULE.screener}_remind:${m.id}`, SCREEN_TEMPLATES.remind)) {
        e.reminded = nowIso; out.reminded += 1;
        log(store, { agent: 'screener', name, conv: conv?.id || null, leadId: lead.id, note: 'Reminded them to share LinkedIn or their job role (sc2).' }, now);
      } else e.reminded = nowIso;                                                       // one try only
      continue;
    }

    if (!hasCv && !hasLinkedIn && askedAt > 0 && !reminded2 && !repliedSinceAsk && now >= startMs - REMIND2_BEFORE && now < decideAt(startMs, bookedMs)
      && now - lastNudge >= HOUR && hour >= 8 && hour < 21) {
      if (!live) e.shadowRemind2 = nowIso;
      else if (await send(`${RULE.screener}_remind2:${m.id}`, SCREEN_TEMPLATES.remind)) {
        e.reminded2 = nowIso; out.reminded += 1;
        log(store, { agent: 'screener', name, conv: conv?.id || null, leadId: lead.id, note: 'Last reminder, 3 hours before the call: share LinkedIn or their job role (sc2).' }, now);
      } else e.reminded2 = nowIso;                                                      // one try only
      continue;
    }

    // 3. DECIDE, 2 hours before the call.
    if (now < decideAt(startMs, bookedMs)) continue;
    if (claudeLeft <= 0 || ctx.elapsedMs() > 12_000) continue;
    claudeLeft -= 1;
    // Asked = one of our messages really went (a refused one is not counted).
    const reached = live ? chat.some((x) => x.direction === 'out' && (x.template_name === SCREEN_TEMPLATES.ask || x.template_name === SCREEN_TEMPLATES.remind) && ms(x.created_at) >= bookedMs) : askedAt > 0;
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
    if (decision === 'cancel' && !canSend && live) decision = 'ask_shailen';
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
  const lines = a.chat.slice(-30).map((x) => `${x.direction === 'in' ? 'Customer' : x.sent_by ? 'Team' : 'Us (automatic)'}${x.template_name ? ` [template ${x.template_name}]` : ''}: ${short(x.body || (x.media_type ? `[${x.media_type}]` : ''), 300)}`);
  return [
    `Campaign: ${a.camp.label}.`,
    `Form answers: ${intake}. Field: ${a.lead.industry || 'not given'}.`,
    `Rating in the CRM: ${a.lead.eligibility || 'none'}.`,
    ...(campaignOf(a.lead, []).key === 'australia' ? [`Australia check: ${(a.lead.tags || []).find((t) => t.startsWith('aus_')) || 'not assessed yet'}.`] : []),
    `CV on file: ${a.hasCv ? 'yes' : 'no'}. LinkedIn link in the chat: ${a.hasLinkedIn ? 'yes' : 'no'}.`,
    `We asked them for their LinkedIn before the call: ${a.asked ? 'yes' : 'no'}.`,
    `Note they typed when booking: ${short(a.meeting.notes, 300) || 'none'}.`,
    `Call: ${Math.round((ms(a.meeting.starts_at) - a.now) / 60_000)} minutes from now.`,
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
- They clearly want a job with visa sponsorship, a work permit or job offer, or another visa (student, visitor, family, spouse, skilled worker), not the routes above.
ask_shailen: anything unclear, mixed or unusual.

reason: one short plain sentence for Shailen saying what decided it.`;

export const SCREEN_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['decision', 'reason'],
  properties: { decision: { type: 'string', enum: ['keep', 'cancel', 'ask_shailen'] }, reason: { type: 'string' } },
};
