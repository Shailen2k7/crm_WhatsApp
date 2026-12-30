// =============================================================================
// THE ASSISTANT'S RUN — every minute: answer the chats that are waiting.
// -----------------------------------------------------------------------------
// For each chat whose last message is the customer's and that nobody has
// answered, it reads the chat, asks the brain for the next step, checks that
// step against the rules, and then does it: send a reply, give the verdict with
// the team's saved replies and brochure, book the call on the CRM calendar — or
// stop and call a human.
//
// THE RULES THAT KEEP IT SAFE
//   * Off unless the switch is on, and it only answers messages that arrived
//     after the switch was turned on.
//   * It waits 45 seconds after the customer's last message, so a burst of
//     messages is answered once, not five times.
//   * It keeps out of a chat while a teammate is typing there (10 minutes
//     after any human message), and for good once it has handed the chat over,
//     until a human gives it back or 12 hours pass after their last reply.
//   * Won clients, anyone who said STOP, and the ad-form message of a brand new
//     lead (T1's job) are left alone.
//   * Every message is saved in the chat BEFORE it is sent, and a step whose
//     outcome is unknown is never sent again. A chat is tried three times at
//     most; then it goes to a human.
//   * Whenever it is not sure, it sends nothing and notifies the team.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendMedia, sendText, mediaTypeFrom } from '@/lib/interakt';
import { MAX_UPLOAD_BYTES, RELAY_BUCKET } from '@/lib/files';
import { extractCv } from '@/lib/cv-extract';
import { loadRates, type Rates } from './fees';
import { pushToWorkspace } from '@/lib/push-server';
import { sendTemplateToLead, firstNameOf } from '@/lib/send-template';
import { CALL_TIMEOUT_MS, type RunContext } from '@/lib/automation/run-context';
import { ecosystemStatesByConv, heldByEcosystem } from '@/lib/automation/ecosystem';
import {
  bookSlot, describeSlot, freeSlots, meetingsFor, rescheduleMeeting,
  type BookResult, type MeetingLite, type SlotList,
} from './booking';
import { harrietAsks, QUALIFY_GAP_MS, QUALIFY_MAX_AGE_MS, QUALIFY_MIN_AGE_MS } from './harriet';
import {
  checkDecision, gotAusOpen, isAiMessage, isAustraliaChat, keepWarm, think as realThink, QUALIFY_TEMPLATES,
  wronglyBlamesFile, skipsTheCv, type ChatContext, type ChatFile, type ChatMessage, type Checked, type LeadFacts, type Thinker,
  CLOCK_RE, TIME_HINT_RE, givesClockTime,
} from './brain';
import { loadLearned, learnedBlock } from './learned';
import { asksForCv, isManualLead } from '@/lib/manual-leads';
import { applyAus } from '@/lib/aus/james';
import { addCost, spentToday, usd, ASSISTANT_SAVER_USD } from './cost';
import { NOT_ELIGIBLE_MESSAGE, AUS_OFFER_MESSAGE, AUS_DOCTOR_LINE, JOB_SEEKER_MESSAGE, JOB_SEEKER_AUS_MESSAGE, DOCTOR_ROUTE_MESSAGE, DENTIST_ROUTE_MESSAGE } from './playbook';
import { type FollowUpEntry,
  loadConfig, loadIndex, loadState, loadStates, record, saveIndex, saveState,
  type AiConfig, type AiIndex, type AiState, type PlanStep, type Verdict,
} from './store';

export const AI_BUDGET = { stopStartingAfterMs: 15_000, hardStopMs: 23_000 } as const;
const DEBOUNCE_MS = 45_000;
const HUMAN_ACTIVE_MS = 10 * 60_000;
/** Shailen, 22 Dec 2026: "if they message and we don't reply, then you take over". A customer waits this long at most. */
const TAKE_OVER_MS = 5 * 60_000;
/** The same for a chat that was handed to a person: a new message nobody answers brings the assistant back. */
const HOLD_TAKE_OVER_MS = 15 * 60_000;
/** After a teammate answers, how long before the agreed call is checked and booked. */
const CALL_CHECK_MS = 3 * 60_000;
/** A time they gave that never became a call holds the "share a time" follow-ups back this long, and the team is told. */
const TIME_GIVEN_MS = 3 * 86_400_000;
const WINDOW_SAFE_MS = 23.5 * 3_600_000;
const NEW_LEAD_WAIT_MS = 10 * 60_000;
/** A booking the page did not answer is tried this many more times before a human is called. */
const BOOK_RETRIES = 1;
const MAX_ATTEMPTS = 3;
const MAX_DECISIONS_PER_RUN = 3;
const START_DECISIONS_BEFORE_MS = 5_000;
const THINK_TIMEOUT_MS = 16_000;
const HOLD_RELEASE_MS = 12 * 3_600_000;
const HOLD_EXPIRE_MS = 14 * 86_400_000;
// Shailen, 4 Dec 2026: booking calls with eligible and highly eligible people is the top
// priority, so they are chased until they book or say no. Shailen, 23 Dec 2026: every
// day, not every few days, asking for a time, giving the meeting link, and asking for the
// CV or LinkedIn when we have neither. One step a day, counted from the last message
// either way (22 hours, so it stays inside the same working day). A talent template
// (his own) that is not approved and synced yet is simply waited for.
const DAILY_GAP_MS = 22 * 3_600_000;
export const FOLLOW_UP_TEMPLATES = ['cbr1', 'gtveligible2', 'rr1', 'cbr2', 'cbr3', 'talent1', 'talent2', 'talent3', 'talent4'];
const FOLLOW_UP_GAPS_MS = FOLLOW_UP_TEMPLATES.map(() => DAILY_GAP_MS);
/** The same message under another name: whoever had one has had the other. */
const SAME_AS: Record<string, string[]> = { gtveligible2: ['gtv_e2'], rr1: ['rr2', 'rr3', 'rr4'] };
/** Bumped when the steps change: people already in the chase are lined up again (messages they had are skipped). */
const FOLLOW_UP_PLAN = 2;
/** Templates whose {{2}} is the person's field ("cybersecurity"), not the visa. */
const FIELD_TEMPLATES = new Set(['talent1', 'talent2', 'talent3', 'talent4']);
/** A step the team (or anything) already sent them this recently is skipped, not repeated. */
const ALREADY_SENT_MS = 30 * 86_400_000;
// 40 until 23 Dec 2026: 271 people were waiting, so "every day" was impossible.
const FOLLOW_UP_DAILY_CAP = 150;
/**
 * Shailen, 23 Dec 2026: "don't send altogether at one time, send in the next 5 - 7 hours".
 * One person at a time, about every 2 minutes, instead of everybody who is due at once.
 */
const FOLLOW_UP_PACE_MS = 120_000;
/** The people already waiting on 23 Dec all go that same day: until 9 PM, and past the usual cap. */
const CATCH_UP = { day: '2026-12-23', cap: 220, untilHour: 21 };
const followUpCap = (day: string) => (day === CATCH_UP.day ? CATCH_UP.cap : FOLLOW_UP_DAILY_CAP);
const followUpUntil = (day: string) => (day === CATCH_UP.day ? CATCH_UP.untilHour : 19);
/** New people added to the chase each day, highly eligible first. */
const ENROL_PER_DAY = 30;
/** Only people quiet this long are added, so a live conversation is never interrupted. */
const ENROL_QUIET_MS = DAILY_GAP_MS;
export const TALENT_FIELDS_KEY = 'talent_fields';
/** What a customer says when the call should not be chased any more (Shailen, 4 Dec 2026). */
export const NO_CHASE_RE = /\b(not interested|no interest|too (high|much|expensive|costly)|very (high|expensive|costly)|(fee|fees|price|cost|charges?) (is|are) (high|too)|expensive|costly|out of (my )?budget|not (in|within) (my )?budget|beyond (my )?budget|over (my )?budget|can'?t afford|cannot afford|unable to afford|not affordable|no budget|not now|maybe later|not looking|drop(ped)? (it|the plan|the idea)|not going ahead|don'?t want to (proceed|go ahead|continue)|no thanks|no thank you|not for me|already (applied|working with|have an? (agent|consultant))|another (consultant|agency))\b/i;
const CROSS_ENGINE_GAP_MS = 20 * 3_600_000;
/** Stages the assistant never writes to: the team's own clients. */
const CLIENT_STAGES = new Set(['won', 'invoice_sent']);
const CLOSED_STAGES = new Set(['won', 'invoice_sent', 'junk', 'lost']);
/** Stages a not-eligible verdict moves to Junk. */
const JUNK_FROM = new Set(['cold', 'not_responding', '']);

/** The saved replies each verdict sends, in order. The team's own wording and brochures. */
const VERDICT_REPLIES: Record<Verdict, string[]> = {
  gtv: ['gtveligible1', 'gtveligible2'],
  gtv_high: ['gtveligible1', 'gtveligible2'],
  not: ['noneligiblegtv', 'noneligiblegtv2'],
  ifv: ['ifveligible', 'noneligiblegtv2'],
  // No saved reply: a fixed message from the playbook (VERDICT_FIXED below).
  not_plain: [],
  not_aus: [],
  doctor: [],
  dentist: [],
  job_seeker: [],
};
/** Verdicts whose message is fixed in the playbook rather than a saved reply (Shailen, 2 Dec 2026). */
const VERDICT_FIXED: Partial<Record<Verdict, string>> = {
  not_plain: NOT_ELIGIBLE_MESSAGE,
  not_aus: AUS_OFFER_MESSAGE,
  doctor: DOCTOR_ROUTE_MESSAGE,
  dentist: DENTIST_ROUTE_MESSAGE,
  job_seeker: JOB_SEEKER_MESSAGE,
};
/** The CRM tag on doctors and dentists, so the team can find them (they are not GTV leads). */
const DOCTOR_TAG = 'doctor-route';
/** Offered Australian PR after a GTV no: kept out of Junk for a week, then tidied away if they never answer. */
const AUS_OFFER_TAG = 'aus-offered';
const AUS_OFFER_KEEP_MS = 7 * 86_400_000;
const VERDICT_LABEL: Record<Verdict, string> = {
  gtv: 'Eligible for the Global Talent Visa',
  gtv_high: 'Highly eligible for the Global Talent Visa',
  not: 'Not eligible for the Global Talent Visa (Innovator Founder Visa offered)',
  not_plain: 'Not eligible for the Global Talent Visa (not from tech, so no other route offered)',
  not_aus: 'Not eligible for the Global Talent Visa (Australian PR offered)',
  doctor: 'Doctor: not counted for the Global Talent Visa, PLAB route shared',
  dentist: 'Dentist: not counted for the Global Talent Visa, ORE route shared',
  ifv: 'Eligible to explore the Innovator Founder Visa',
  job_seeker: 'Not a fit: only looking for a job, politely closed',
};

type Admin = SupabaseClient;
const MSG_COLS = 'id, direction, body, created_at, template_name, template_values, sent_by, is_internal, status, media_type, media_name, media_mime, media_path, media_size, media_url';

interface ConvRow {
  id: string; lead_id: string | null; phone_e164: string;
  last_inbound_at: string | null; last_message_at: string | null; last_direction: string | null;
}

export interface EngineDeps {
  think: Thinker;
  freeSlots: (admin: Admin, slug: string, phone: string, now: number) => Promise<SlotList>;
  bookSlot: typeof bookSlot;
  rescheduleMeeting: typeof rescheduleMeeting;
  sendText: typeof sendText;
  sendMedia: typeof sendMedia;
  push: typeof pushToWorkspace;
}
export const realDeps: EngineDeps = { think: realThink, freeSlots, bookSlot, rescheduleMeeting, sendText, sendMedia, push: pushToWorkspace };

export interface RunReport {
  skipped?: string;
  answered: number; verdicts: number; booked: number; handedOver: number; waited: number; followUps: number;
  qualified?: number;
  errors: string[];
}

interface Run {
  admin: Admin; durable: Admin; ctx: RunContext; deps: EngineDeps;
  ws: string; now: number; config: AiConfig; idx: AiIndex; aiUser: string | null; report: RunReport;
  /** Shailen's taught answers, rendered once per run. */
  learned?: string;
  /** The day's Claude bill is close to its limit: read shorter chats (lib/ai/cost.ts). */
  saver?: boolean;
  /** Today's rupee rates, read once per run and only when a chat is being answered. */
  rates?: Promise<Rates>;
  /** Dollars spent on Claude in this run. */
  spend: number;
}

const ms = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : 0);
const nameOf = (lead: LeadFacts | null, phone: string) => lead?.full_name?.trim() || phone;

// ---- the run ------------------------------------------------------------------

/** Claude forgets the cached instructions after an hour without use; a ping goes at 50 minutes, for 4 hours after the last chat. */
const WARM_AFTER_MS = 50 * 60_000;
const WARM_LOST_MS = 59 * 60_000;
const WARM_FOR_MS = 4 * 3_600_000;
/** Tests bring their own thinker: then nothing is sent to Claude here. */
const deps0 = (opts: { deps?: Partial<EngineDeps> }) => !opts.deps?.think;

export async function runAssistant(opts: {
  admin: Admin; durable: Admin; ctx: RunContext; deps?: Partial<EngineDeps>; now?: number;
}): Promise<RunReport> {
  const { admin, durable, ctx } = opts;
  const now = opts.now ?? Date.now();
  const report: RunReport = { answered: 0, verdicts: 0, booked: 0, handedOver: 0, waited: 0, followUps: 0, errors: [] };

  const { data: wsRow } = await admin.from('workspaces').select('id').order('created_at', { ascending: true }).limit(1).maybeSingle();
  if (!wsRow?.id) return { ...report, skipped: 'no workspace' };
  const ws = wsRow.id as string;

  const config = await loadConfig(admin, ws);
  if (!config.enabled) return { ...report, skipped: 'switched off' };
  const idx = await loadIndex(admin, ws);

  const { data: adminRow } = await admin.from('workspace_members').select('user_id')
    .eq('workspace_id', ws).eq('role', 'admin').eq('status', 'active').order('created_at', { ascending: true }).limit(1).maybeSingle();
  const run: Run = {
    admin, durable, ctx, ws, now, config, idx, report,
    deps: { ...realDeps, ...(opts.deps || {}) },
    aiUser: (adminRow?.user_id as string | undefined) ?? null,
    learned: learnedBlock(await loadLearned(admin, ws).catch(() => [])),
    saver: (await spentToday(admin, ws, now).catch(() => ({ total: 0 }))).total >= ASSISTANT_SAVER_USD,
    spend: 0,
  };
  if (!run.aiUser) return { ...report, skipped: 'no admin to send as' };

  try {
    const sinceMs = Math.max(ms(config.activatedAt), now - 24 * 3_600_000);
    const { data: convData, error: convErr } = await admin.from('relay_conversations')
      .select('id, lead_id, phone_e164, last_inbound_at, last_message_at, last_direction')
      .eq('workspace_id', ws).gte('last_inbound_at', new Date(sinceMs).toISOString())
      .order('last_inbound_at', { ascending: true }).limit(400);
    if (convErr) throw new Error(`conversations: ${convErr.message}`);
    const convs = (convData || []) as ConvRow[];
    const states = await loadStates(admin, ws, convs.map((c) => c.id));

    // 1. Finish anything decided on an earlier run but not fully sent.
    for (const c of convs) {
      const s = states.get(c.id);
      if (!s?.plan || !ctx.hasTime()) continue;
      await carryOut(run, c, s, null);
    }

    // 2. Decide the chats that are waiting, oldest first, a few at a time.
    const waiting = convs.filter((c) => {
      const s = states.get(c.id);
      if (c.last_direction !== 'in' || !c.last_inbound_at) return false;
      if (s && (s.status !== 'active' || s.plan || s.seenInboundAt === c.last_inbound_at)) return false;
      return now - ms(c.last_inbound_at) >= DEBOUNCE_MS && now - ms(c.last_inbound_at) <= WINDOW_SAFE_MS;
    });
    // Chats somebody else answered last: a call time agreed there is still booked (22 Dec 2026).
    const answered = convs.filter((c) => {
      const s = states.get(c.id);
      if (c.last_direction !== 'out' || !c.last_inbound_at) return false;
      if (s && (s.status !== 'active' || s.plan || s.seenInboundAt === c.last_inbound_at)) return false;
      return now - ms(c.last_message_at) >= CALL_CHECK_MS && now - ms(c.last_inbound_at) <= WINDOW_SAFE_MS;
    });
    if (ctx.elapsedMs() < START_DECISIONS_BEFORE_MS) {
      await Promise.all([...waiting.slice(0, MAX_DECISIONS_PER_RUN), ...answered].slice(0, MAX_DECISIONS_PER_RUN).map((c) =>
        handleChat(run, c).catch((e) => { report.errors.push(`${c.id.slice(0, 8)}: ${e instanceof Error ? e.message : 'failed'}`); })));
    }

    // 2b. Chats paused for almost an hour: keep the instructions in Claude's memory (cheaper than loading them again).
    if (deps0(opts) && ctx.elapsedMs() < 8_000) {
      for (const kind of ['gtv', 'aus'] as const) {
        const w = idx.warm?.[kind];
        const age = now - ms(w?.touched);
        if (!w || age < WARM_AFTER_MS || age > WARM_LOST_MS || now - ms(w.used) > WARM_FOR_MS || istHour(now) < 8 || istHour(now) >= 23) continue;
        try { const u = await keepWarm(run.learned, kind === 'aus', 6_000); run.spend += usd(u.model, u); w.touched = new Date(now).toISOString(); }
        catch (e) { console.error('[assistant] keep warm', e instanceof Error ? e.message : e); }
      }
    }

    // 3. Housekeeping, when there is time left.
    if (ctx.hasTime()) await releaseHolds(run).catch((e) => { report.errors.push(`holds: ${e instanceof Error ? e.message : 'failed'}`); });
    if (ctx.hasTime() && config.followUps) await enrolEligible(run).catch((e) => { report.errors.push(`enrol: ${e instanceof Error ? e.message : 'failed'}`); });
    if (ctx.hasTime()) await junkNotEligible(run).catch((e) => { report.errors.push(`junk: ${e instanceof Error ? e.message : 'failed'}`); });
    if (ctx.hasTime()) await runQualifier(run).catch((e) => { report.errors.push(`qualifier: ${e instanceof Error ? e.message : 'failed'}`); });
    if (ctx.hasTime() && config.followUps) await enrolFromOliver(run).catch((e) => { report.errors.push(`oliver: ${e instanceof Error ? e.message : 'failed'}`); });
    if (ctx.hasTime() && config.followUps) await enrolLinkedIn(run).catch((e) => { report.errors.push(`linkedin: ${e instanceof Error ? e.message : 'failed'}`); });
    if (ctx.hasTime() && config.followUps) await chaseAfterAiCalls(run).catch((e) => { report.errors.push(`ai calls: ${e instanceof Error ? e.message : 'failed'}`); });
    if (ctx.hasTime() && config.followUps) await sendFollowUps(run).catch((e) => { report.errors.push(`follow-ups: ${e instanceof Error ? e.message : 'failed'}`); });
  } finally {
    await saveIndex(durable, ws, idx).catch((e) => { report.errors.push(`index: ${e instanceof Error ? e.message : 'failed'}`); });
    await addCost(durable, ws, 'assistant', run.spend, now);
  }
  return report;
}

// ---- one chat -----------------------------------------------------------------

async function handleChat(run: Run, conv: ConvRow): Promise<void> {
  const { admin, durable, ws, now, idx, deps, report } = run;
  const state = await loadState(admin, ws, conv.id);
  if (state.status !== 'active' || state.plan) return;

  const [msgRes, leadRes, suppRes] = await Promise.all([
    admin.from('relay_messages').select(MSG_COLS).eq('conversation_id', conv.id).order('created_at', { ascending: false }).limit(60),
    conv.lead_id
      ? admin.from('leads').select('id, full_name, stage, visa_type, eligibility, eligibility_source, email, source, tags, created_by, profile_received, cv_path').eq('id', conv.lead_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    admin.from('relay_suppressions').select('id').eq('workspace_id', ws).eq('phone_e164', conv.phone_e164).limit(1),
  ]);
  if (msgRes.error) throw new Error(`messages: ${msgRes.error.message}`);
  const messages = ((msgRes.data || []) as ChatMessage[]).filter((m) => !m.is_internal).reverse();
  const lead = (leadRes.data as LeadFacts | null) ?? null;
  const name = nameOf(lead, conv.phone_e164);

  const delivered = messages.filter((m) => !(m.direction === 'out' && m.status === 'failed'));
  const last = delivered[delivered.length - 1];
  const newest = [...messages].reverse().find((m) => m.direction === 'in');
  const settle = async (kind: string | null, note: string) => {
    if (newest) state.handledId = newest.id;
    state.seenInboundAt = conv.last_inbound_at ?? undefined;
    state.claim = undefined;
    if (kind) record(idx, state, { conversationId: conv.id, name, kind, note }, new Date(now).toISOString());
    await saveState(durable, ws, conv.id, state);
  };

  // Nothing of theirs waiting, or already dealt with.
  if (!newest || !last || newest.id === state.handledId) return settle(null, '');
  // Somebody else wrote after their last message: nothing to answer, but a call time agreed there gets booked.
  const callCheck = last.direction !== 'in';
  if (callCheck) {
    const from = ms(newest.created_at) - 24 * 3_600_000;
    const recent = delivered.filter((m) => ms(m.created_at) >= from && !m.template_name && !/filled (in|out) your form/i.test(m.body || ''));
    const typed = recent.some((m) => m.direction === 'out' && m.sent_by && !isAiMessage(m));
    const theirs = recent.some((m) => m.direction === 'in' && TIME_HINT_RE.test(m.body || ''));
    const ours = typed && recent.some((m) => m.direction === 'out' && !isAiMessage(m) && m.sent_by && CLOCK_RE.test(m.body || ''));
    if (!theirs && !ours) return settle(null, '');
  }
  // Only what arrived after the switch was turned on.
  if (ms(newest.created_at) <= ms(run.config.activatedAt)) return settle(null, '');
  if ((suppRes.data || []).length) return settle('left', 'They said STOP: no reply.');
  if (lead && CLIENT_STAGES.has((lead.stage || '').toLowerCase())) return settle('left', 'An existing client: left to the team.');

  // A teammate is in this chat right now: keep out, look again next minute.
  // Only a message a teammate TYPED counts. A WhatsApp template they sent (cbr1, t3,
  // a broadcast…) is a nudge, not a conversation, so it does not pause the
  // assistant (Shailen, 14 Dec 2026: customers answering a follow-up template were
  // left waiting).
  const humanAt = Math.max(0, ...messages.filter((m) => m.direction === 'out' && m.sent_by && !isAiMessage(m) && !m.template_name).map((m) => ms(m.created_at)));
  // …but never for longer than five minutes after the customer wrote (22 Dec 2026).
  if (now - humanAt < (callCheck ? CALL_CHECK_MS : HUMAN_ACTIVE_MS) && (callCheck || now - ms(newest.created_at) < TAKE_OVER_MS)) return;

  // A brand new lead's ad-form message belongs to the first-message automation —
  // except an Australia lead's: the assistant answers that itself, with the
  // Australia script (the Australia T1 template is only for people who never wrote).
  const australia = isAustraliaChat(lead, messages);
  const outAfter = messages.some((m) => m.direction === 'out' && ms(m.created_at) >= ms(newest.created_at));
  if (!australia && /filled (in|out) your form/i.test(newest.body || '') && !outAfter && now - ms(newest.created_at) < NEW_LEAD_WAIT_MS) return;

  // Count the tries. Three failed attempts and a human gets it.
  const attempts = state.claim?.inboundId === newest.id ? state.claim.attempts + 1 : 1;
  if (attempts > MAX_ATTEMPTS) {
    if (callCheck) return settle(null, '');
    await handOver(run, conv, state, name, `The assistant could not work out a reply after ${MAX_ATTEMPTS} tries (${state.claim?.error || 'no detail'}).`);
    return settle(null, '');
  }
  const [files, slots, meetings, rates] = await Promise.all([
    // Once their profile is assessed, a CV or photo they sent earlier is not read in full on every reply.
    readFiles(admin, messages, australia && !state.ausRoute ? 0 : assessedAt(state), conv.lead_id),
    deps.freeSlots(admin, run.config.bookingSlug, conv.phone_e164, now),
    meetingsFor(admin, ws, { leadId: conv.lead_id, phoneE164: conv.phone_e164, email: lead?.email ?? null }),
    (run.rates ??= loadRates(admin, durable, ws, now)),
  ]);
  const chat: ChatContext = { now, phoneE164: conv.phone_e164, lead, state, messages, files, slots, meetings, australia, learned: run.learned, callCheck, lean: run.saver, rates };

  // A file they just sent did not load: that is our side. Try again next minute instead of telling
  // them it did not open; after three tries the team is told (Shailen, 29 Dec 2026).
  const lost = files.find((f) => f.lost && now - ms(f.at) < 24 * 3_600_000);
  if (lost && !callCheck) {
    console.error('[assistant] file did not load', conv.id, `try ${attempts}`);
    if (attempts >= MAX_ATTEMPTS) {
      await handOver(run, conv, state, name, `They sent "${lost.name}" and our system could not load it after ${MAX_ATTEMPTS} tries. Please open it in the chat and reply; do not ask them for it again.`);
      return settle(null, '');
    }
    state.claim = { inboundId: newest.id, attempts, error: 'their file did not load' };
    await saveState(durable, ws, conv.id, state);
    return;
  }

  const timeoutMs = Math.min(THINK_TIMEOUT_MS, AI_BUDGET.hardStopMs - 4_000 - run.ctx.elapsedMs());
  if (timeoutMs < 6_000) return;                       // not enough of this run left; the next one takes it
  state.claim = { inboundId: newest.id, attempts };
  await saveState(durable, ws, conv.id, state);
  const thought = await deps.think(chat, { signal: run.ctx.signal, timeoutMs, onUsage: (u) => {
    run.spend += usd(u.model, u);
    (idx.warm ??= {})[australia ? 'aus' : 'gtv'] = { used: new Date(now).toISOString(), touched: new Date(now).toISOString() };
  } });

  if (!thought.ok) {
    report.errors.push(`${name}: ${thought.error}`);
    if (/ANTHROPIC_API_KEY|key was rejected|out of credit/i.test(thought.error)) {
      // The whole assistant is down, not this chat. Say so once on the page; do not burn the chat's tries.
      const fresh = !idx.problem || now - ms(idx.problem.at) > 3_600_000;
      idx.problem = { at: fresh ? new Date(now).toISOString() : idx.problem!.at, text: thought.error };
      if (fresh) await deps.push(admin, ws, { title: 'The assistant has stopped', body: thought.error, url: '/', tag: 'ai-problem' });
      state.claim = { inboundId: newest.id, attempts: attempts - 1 };
      await saveState(durable, ws, conv.id, state);
      return;
    }
    if (!thought.retryable) {
      if (callCheck) return settle(null, '');
      await handOver(run, conv, state, name, `The assistant could not answer this chat (${thought.error}).`);
      return settle(null, '');
    }
    state.claim = { inboundId: newest.id, attempts, error: thought.error };
    await saveState(durable, ws, conv.id, state);
    return;
  }
  idx.problem = null;

  // It says a file did not open although we have it: not sent, thought through again next minute.
  if (!callCheck && wronglyBlamesFile(thought.decision, files)) {
    report.errors.push(`${name}: said a file did not open, but we have it`);
    state.claim = { inboundId: newest.id, attempts, error: 'said a file did not open, but we have it' };
    await saveState(durable, ws, conv.id, state);
    return;
  }

  // No check, no call: it books or offers a call although their CV has not been judged. Thought through again.
  if (skipsTheCv(thought.decision, chat)) {
    report.errors.push(`${name}: wanted a call before judging the CV`);
    if (callCheck) {
      await alertTeam(run, conv, state, name, 'A call time was agreed, but their CV has not been checked yet, so it was not booked. Please check the CV, and book the call if they fit.', 'Nothing was sent to the customer.');
      return settle('waited', 'Call not booked: the CV has not been judged.');
    }
    state.claim = { inboundId: newest.id, attempts, error: 'they want a call, and their CV could not be judged' };
    await saveState(durable, ws, conv.id, state);
    return;
  }

  // Fee too high, not interested, not now: no more call-booking chasing, whatever happens next.
  if (thought.decision.stop_chasing && !callCheck && !state.noChase) {
    state.noChase = { at: new Date(now).toISOString(), why: (thought.decision.note || 'They said no to the call for now.').slice(0, 200) };
    delete idx.followUps[conv.id];
    (idx.chased ??= {})[conv.id] = state.noChase.at;
    record(idx, state, { conversationId: conv.id, name, kind: 'chase stopped', note: `No more call follow-ups: ${state.noChase.why}` }, state.noChase.at);
  }

  const checked = checkDecision(thought.decision, chat);
  // A teammate has answered already: only the call itself may follow.
  if (callCheck && checked.kind !== 'book' && checked.kind !== 'reply') return settle(checked.kind === 'wait' ? null : 'waited', 'A teammate answered; no call time to book.');
  if (checked.kind === 'handoff') {
    await handOver(run, conv, state, name, checked.reason);
    return settle(null, '');
  }
  if (checked.kind === 'wait') {
    report.waited++;
    return settle('waited', checked.note);
  }

  const plan = await makePlan(run, checked, lead);
  if ('error' in plan) {
    await handOver(run, conv, state, name, plan.error);
    return settle(null, '');
  }
  // AUSTRALIA only (21 Dec 2026): the guide picture goes with the reply, and James's route goes on the lead.
  if (australia && !callCheck && thought.decision.aus) await applyAus(run, conv, state, lead, name, thought.decision.aus, checked.kind === 'reply' ? plan.steps : null, thought.decision.other_person, gotAusOpen(messages));
  state.plan = { inboundId: newest.id, madeAt: new Date(now).toISOString(), kind: checked.kind, steps: plan.steps };
  state.slotTaken = undefined;
  await settle(null, '');
  await carryOut(run, conv, state, { lead, meetings, note: checked.note });
  // After the reply has gone, so the customer's answer is never held up by the note.
  if (checked.alert) await alertTeam(run, conv, state, name, checked.alert);
}

/** The customer's recent files, read so the brain can see them. */
/** When someone in this chat was last assessed. Files from before that were read in full for it; a minute's room for one that arrived meanwhile. */
const assessedAt = (s: AiState): number => Math.max(0, ms(s.verdictAt), ms(s.ausRouteAt), ...Object.values(s.others || {}).map((o) => ms(o.at))) - 60_000;
/** The start of a CV (who they are now) and its end (their studies) are what later replies need. */
const SEEN_HEAD = 2000, SEEN_TAIL = 1000;
/** One try at something, given up after `limit` ms. Null when it fails. */
async function within<T>(limit: number, fn: () => Promise<T | null>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([fn(), new Promise<null>((r) => { timer = setTimeout(() => r(null), limit); })]); }
  catch { return null; }
  finally { clearTimeout(timer); }
}
/** The file's bytes: our copy, then our copy again and WhatsApp's own copy side by side. */
async function fileBytes(admin: Admin, m: ChatMessage): Promise<Buffer | null> {
  const ours = async (): Promise<Buffer | null> => {
    if (!m.media_path) return null;
    const { data, error } = await admin.storage.from(RELAY_BUCKET).download(m.media_path);
    if (error || !data) return null;
    const b = Buffer.from(await data.arrayBuffer());
    return b.byteLength ? b : null;
  };
  const theirs = async (): Promise<Buffer | null> => {
    if (!m.media_url || !/^https:\/\//i.test(m.media_url) || (m.media_size || 0) > MAX_UPLOAD_BYTES) return null;
    const res = await fetch(m.media_url, { signal: AbortSignal.timeout(3_000) });
    if (!res.ok) return null;
    const b = Buffer.from(await res.arrayBuffer());
    return b.byteLength ? b : null;
  };
  const first = await within(3_000, ours);
  if (first) return first;
  const need = async (fn: () => Promise<Buffer | null>) => { const b = await fn(); if (!b) throw new Error('nothing'); return b; };
  return within(3_000, () => Promise.any([need(ours), need(theirs)]));
}
/** The text the app took from this very file when it arrived (lib/cv-capture.ts). */
async function savedText(admin: Admin, m: ChatMessage, leadId?: string | null): Promise<string | null> {
  const { data: cap } = await admin.from('relay_cv_captures').select('status, lead_id, extracted_text').eq('message_id', m.id).maybeSingle();
  if (cap?.extracted_text) return cap.extracted_text as string;
  const id = (cap?.lead_id as string | null) || leadId;
  if (cap?.status !== 'saved' || !id) return null;
  const { data: lead } = await admin.from('leads').select('profile_text, cv_name').eq('id', id).maybeSingle();
  return lead?.cv_name === m.media_name ? (lead?.profile_text as string | null) || null : null;
}
export async function readFiles(admin: Admin, messages: ChatMessage[], assessed = 0, leadId?: string | null): Promise<ChatFile[]> {
  const inbound = messages.filter((m) => m.direction === 'in' && (m.media_path || m.media_url)).slice(-15);
  const docs = inbound.filter((m) => m.media_type === 'document').slice(-2);
  const images = inbound.filter((m) => m.media_type === 'image').slice(-2);
  const shown = (name: string, text: string, seen: boolean): ChatFile =>
    seen && text.length > SEEN_HEAD + SEEN_TAIL + 500 ? { name, seen, text: `${text.slice(0, SEEN_HEAD)}\n[…]\n${text.slice(-SEEN_TAIL)}` } : { name, text };
  const load = async (m: ChatMessage): Promise<ChatFile> => {
    const name = m.media_name || (m.media_type === 'image' ? 'a photo they sent' : 'file');
    const seen = ms(m.created_at) < assessed;
    if (seen && m.media_type === 'image') return { name, seen };
    try {
      const buf = await fileBytes(admin, m);
      if (!buf) {
        const text = m.media_type === 'document' ? await within(2_000, () => savedText(admin, m, leadId)) : null;
        if (text && text.length >= 400) return shown(name, text, seen);
        if (seen) return { name, seen };
        // Too big for us to keep: really not readable here. Anything else is our side, for now.
        return (m.media_size || 0) > MAX_UPLOAD_BYTES ? { name } : { name, lost: true, at: m.created_at };
      }
      // A photo of a CV is often sent as a "document": look at it as a photo.
      if (m.media_type === 'image' || /^image\//i.test(m.media_mime || '')) {
        const mime = (m.media_mime || '').toLowerCase();
        if (!/^image\/(jpeg|png|webp|gif)$/.test(mime) || buf.byteLength > 4_000_000) return { name };
        return { name, imageBase64: buf.toString('base64'), mime };
      }
      const cv = await extractCv(buf, name, m.media_mime).catch(() => null);
      if (cv && cv.text.length >= 400) return shown(name, cv.text, seen);
      if (seen) return { name, seen };
      // A scanned or oddly encoded PDF: let the model read the pages themselves.
      const isPdf = (m.media_mime || '').includes('pdf') || /\.pdf$/i.test(name);
      if (isPdf && buf.byteLength <= 6_000_000) return { name, pdfBase64: buf.toString('base64') };
      return cv?.text ? { name, text: cv.text } : { name };
    } catch { return { name }; }
  };
  return Promise.all([...docs, ...images].map(load));
}

// ---- from a decision to the messages to send ------------------------------------

async function makePlan(run: Run, checked: Exclude<Checked, { kind: 'handoff' } | { kind: 'wait' }>, lead: LeadFacts | null):
Promise<{ steps: PlanStep[] } | { error: string }> {
  const text = (body: string): PlanStep => ({ kind: 'text', body, status: 'todo' });
  if (checked.kind === 'reply') {
    const steps = checked.messages.map((m) => m.replace(/\{\{IFV_PDF\}\}/g, '').trim()).filter(Boolean).map(text);
    // "Yes, send me the details": the Innovator Founder brochure from the saved reply goes with the answer (30 Dec 2026).
    if (checked.messages.some((m) => m.includes('{{IFV_PDF}}'))) {
      const { data } = await run.admin.from('relay_quick_replies').select('attachments').eq('workspace_id', run.ws).eq('shortcut', 'ifveligible').maybeSingle();
      for (const a of ((data as { attachments: { path: string; name: string; mime: string; size: number }[] | null } | null)?.attachments || []).slice(0, 1)) {
        steps.push({ kind: 'media', path: a.path, name: a.name, mime: a.mime, size: a.size, status: 'todo' });
      }
      if (!steps.length) return { error: 'The Innovator Founder brochure is missing from the saved replies.' };
    }
    return { steps };
  }
  if (checked.kind === 'book') {
    return { steps: [{ kind: 'book', slot: checked.slot, email: checked.email, reschedule: checked.reschedule, thenTexts: checked.messages.map((m) => m.replace(/\{\{IFV_PDF\}\}/g, '').trim()).filter(Boolean), status: 'todo' }] };
  }

  const verdict: Verdict = checked.verdict === 'gtv_eligible' ? 'gtv' : checked.verdict === 'gtv_highly_eligible' ? 'gtv_high'
    : checked.verdict === 'ifv_eligible' ? 'ifv' : checked.verdict === 'not_eligible' ? 'not_plain' : checked.verdict === 'not_eligible_offer_aus' ? 'not_aus'
      : checked.verdict === 'doctor_plab' ? 'doctor' : checked.verdict === 'dentist_ore' ? 'dentist' : checked.verdict === 'job_seeker' ? 'job_seeker' : 'not';
  const other = checked.other;
  const fixed = other && (verdict === 'not_plain' || verdict === 'not_aus') ? undefined
    : verdict === 'job_seeker' && (lead?.tags || []).includes('australia') ? JOB_SEEKER_AUS_MESSAGE : VERDICT_FIXED[verdict];
  // Someone they asked for, not eligible: only our own line about that person goes.
  if (other && (verdict === 'not' || verdict === 'not_plain' || verdict === 'not_aus')) {
    return { steps: [...checked.messages.map(text), { kind: 'lead', verdict, reason: checked.note, other, status: 'todo' }] };
  }
  if (fixed) {
    const steps: PlanStep[] = [text(fixed.replace(/\{\{\s*name\s*\}\}/gi, firstNameOf(lead?.full_name)).trim())];
    if (verdict === 'doctor') steps.push(text(AUS_DOCTOR_LINE));
    for (const m of checked.messages) steps.push(text(m));
    steps.push({ kind: 'lead', verdict, reason: checked.note, other, status: 'todo' });
    return { steps };
  }
  const shortcuts = VERDICT_REPLIES[verdict];
  const { data, error } = await run.admin.from('relay_quick_replies').select('shortcut, body, attachments')
    .eq('workspace_id', run.ws).in('shortcut', shortcuts);
  if (error) return { error: `Could not read the saved replies (${error.message}).` };
  type Qr = { shortcut: string; body: string | null; attachments: { path: string; name: string; mime: string; size: number }[] | null };
  const byShortcut = new Map(((data || []) as Qr[]).map((q) => [q.shortcut, q]));
  // Another person: our own line first, then only the brochure from the saved replies (they say "your profile").
  const steps: PlanStep[] = other ? checked.messages.map(text) : [];
  for (const sc of shortcuts) {
    const qr = byShortcut.get(sc);
    if (!qr || !(qr.body || '').trim()) return { error: `The saved reply "${sc}" is missing, so the verdict could not be sent.` };
    if (!other) steps.push(text((qr.body as string).replace(/\{\{\s*name\s*\}\}/gi, firstNameOf(lead?.full_name)).trim()));
    for (const a of qr.attachments || []) steps.push({ kind: 'media', path: a.path, name: a.name, mime: a.mime, size: a.size, status: 'todo' });
  }
  if (!other) for (const m of checked.messages) steps.push(text(m));
  steps.push({ kind: 'lead', verdict, reason: checked.note, other, status: 'todo' });
  return { steps };
}

// ---- sending ------------------------------------------------------------------

async function carryOut(
  run: Run, conv: ConvRow, state: AiState,
  known: { lead: LeadFacts | null; meetings: MeetingLite[]; note: string } | null,
): Promise<void> {
  const { admin, durable, ws, now, idx, deps, report, ctx } = run;
  const plan = state.plan;
  if (!plan) return;
  const save = () => saveState(durable, ws, conv.id, state);
  const at = new Date(now).toISOString();

  let lead = known?.lead ?? null;
  if (!known && conv.lead_id) {
    const { data } = await admin.from('leads').select('id, full_name, stage, visa_type, eligibility, eligibility_source, email, source, tags, created_by, profile_received, cv_path').eq('id', conv.lead_id).maybeSingle();
    lead = (data as LeadFacts | null) ?? null;
  }
  const name = nameOf(lead, conv.phone_e164);
  const untouched = plan.steps.every((s) => s.status === 'todo');

  // A step that was mid-flight when an earlier run ended: outcome unknown, never repeated.
  for (const s of plan.steps) if (s.status === 'doing') s.status = 'unknown';

  // Before the first message goes: has the chat moved on since this was decided?
  if (untouched) {
    const { data: since } = await admin.from('relay_messages').select('id, direction, sent_by, template_values, template_name, is_internal')
      .eq('conversation_id', conv.id).gt('created_at', plan.madeAt).limit(20);
    const rows = (since || []) as { id: string; direction: string; sent_by: string | null; template_values: { ai?: boolean } | null; template_name: string | null; is_internal: boolean | null }[];
    // A template a teammate sent meanwhile is not a typed reply: the draft still goes.
    const humanSpoke = rows.some((m) => m.direction === 'out' && !m.is_internal && m.sent_by && m.template_values?.ai !== true && !m.template_name);
    const customerSpoke = rows.some((m) => m.direction === 'in');
    if (humanSpoke || (customerSpoke && plan.kind === 'reply')) {
      state.plan = undefined;
      // Looked at again either way: a teammate's "let me book it" does not put the call in the calendar.
      state.handledId = undefined; state.seenInboundAt = undefined;
      record(idx, state, { conversationId: conv.id, name, kind: 'dropped', note: humanSpoke ? 'A teammate replied first; the draft was dropped.' : 'They wrote again before the reply went; deciding again.' }, at);
      return save();
    }
  }

  const fail = async (reason: string) => {
    state.plan = undefined;
    await handOver(run, conv, state, name, reason);
    await save();
  };
  const limits = { timeoutMs: CALL_TIMEOUT_MS, signal: ctx.signal };
  const insertOut = async (row: Record<string, unknown>) => {
    const { data } = await durable.from('relay_messages').insert({
      workspace_id: ws, conversation_id: conv.id, direction: 'out', status: 'queued',
      sent_by: run.aiUser, template_values: { ai: true }, ...row,
    }).select('id').single();
    return (data?.id as string | undefined) ?? null;
  };
  const stamp = async (id: string, r: { ok: boolean; code?: string; detail?: string; providerMsgId?: string }) => {
    const timedOut = !r.ok && r.code === 'timeout';
    await durable.from('relay_messages').update({
      status: r.ok ? 'sent' : timedOut ? 'queued' : 'failed',
      provider_msg_id: r.ok ? r.providerMsgId || null : null,
      error_code: r.ok ? null : r.code || 'unknown',
      error_detail: r.ok ? null : (r.detail || '').slice(0, 500),
      updated_at: new Date().toISOString(),
    }).eq('id', id);
    return timedOut;
  };

  let sentAny = false;
  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    if (step.status !== 'todo') continue;
    if (ctx.signal.aborted || ctx.elapsedMs() > AI_BUDGET.hardStopMs - 5_000) return save();   // the next run carries on

    if (step.kind === 'text' || step.kind === 'media') {
      const id = step.kind === 'text'
        ? await insertOut({ body: step.body })
        : await insertOut({ body: '', media_path: step.path, media_name: step.name, media_mime: step.mime, media_size: step.size, media_type: mediaTypeFrom(step.mime) || 'document' });
      if (!id) return fail('A reply could not be saved to the chat, so nothing more was sent.');
      step.status = 'doing'; step.messageId = id;
      await save();
      let r: { ok: boolean; code?: string; detail?: string; providerMsgId?: string };
      if (step.kind === 'text') {
        r = await deps.sendText({ phoneE164: conv.phone_e164, message: step.body, callbackData: id, limits });
      } else {
        const { data: signed } = await admin.storage.from(RELAY_BUCKET).createSignedUrl(step.path, 3600);
        const mt = mediaTypeFrom(step.mime) || 'document';
        r = signed?.signedUrl
          ? await deps.sendMedia({ phoneE164: conv.phone_e164, mediaUrl: signed.signedUrl, mediaType: mt === 'sticker' ? 'image' : mt, fileName: step.name, callbackData: id, limits })
          : { ok: false, code: 'no_file', detail: 'The brochure file could not be opened.' };
      }
      const timedOut = await stamp(id, r);
      step.status = r.ok ? 'done' : timedOut ? 'unknown' : 'failed';
      // A guide picture is an extra: his reply already went, so the chat carries on without it.
      if (!r.ok && !timedOut && step.kind === 'media' && step.path.startsWith('aus-guides/') && sentAny) { await save(); continue; }
      if (!r.ok && !timedOut) return fail(`A message could not be sent (${r.code || 'unknown'}${r.detail ? `: ${r.detail.slice(0, 120)}` : ''}).`);
      sentAny = true;
      await save();
      continue;
    }

    if (step.kind === 'book') {
      step.status = 'doing';
      await save();
      const meetings = known?.meetings ?? await meetingsFor(admin, ws, { leadId: conv.lead_id, phoneE164: conv.phone_e164, email: lead?.email ?? step.email });
      const current = meetings.find((m) => m.status === 'upcoming' && ms(m.starts_at) > now);
      let r: BookResult;
      if (step.reschedule && current?.manage_token) r = await deps.rescheduleMeeting({ token: current.manage_token, slot: step.slot });
      else r = await deps.bookSlot({ slug: run.config.bookingSlug, slot: step.slot, name: lead?.full_name?.trim() || 'WhatsApp lead', email: step.email, phoneE164: conv.phone_e164 });

      if (!r.ok && (r.reason === 'timeout' || r.reason === 'network')) {
        // It may have landed. The calendar is the truth.
        const after = await meetingsFor(admin, ws, { leadId: conv.lead_id, phoneE164: conv.phone_e164, email: step.email }).catch(() => []);
        const landed = after.find((m) => m.status === 'upcoming' && ms(m.starts_at) === ms(step.slot));
        if (landed) r = { ok: true, reason: null, meetLink: landed.meet_link };
        // Nothing landed: the booking page was slow or unreachable for a moment.
        // Try once more on the next run before calling a human (28 Nov 2026).
        else if ((step.tries ?? 0) < BOOK_RETRIES) {
          step.tries = (step.tries ?? 0) + 1;
          step.status = 'todo';
          record(idx, state, { conversationId: conv.id, name, kind: 'booking retry', note: `The booking page did not answer (${r.reason}); trying ${describeSlot(step.slot, conv.phone_e164)} again on the next run.` }, at);
          return save();
        }
      }
      if (!r.ok) {
        step.status = 'failed';
        if (r.reason === 'slot_taken') {
          // Somebody took it a moment ago: decide again, offering other times.
          state.plan = undefined; state.slotTaken = step.slot; state.handledId = undefined; state.seenInboundAt = undefined;
          record(idx, state, { conversationId: conv.id, name, kind: 'slot taken', note: `${describeSlot(step.slot, conv.phone_e164)} was just taken; offering other times.` }, at);
          return save();
        }
        return fail(`The call could not be booked (${r.reason || 'unknown'}). They asked for ${describeSlot(step.slot, conv.phone_e164)}.`);
      }
      step.status = 'done';
      const link = r.meetLink || current?.meet_link || '';
      const texts = step.thenTexts.map((t) => link
        ? t.replace(/\{\{MEET_LINK\}\}/g, link)
        : t.split('\n').filter((line) => !line.includes('{{MEET_LINK}}')).join('\n').replace(/\s*Meeting link:\s*\{\{MEET_LINK\}\}\.?/g, '').trim()).filter(Boolean);
      plan.steps.push(...texts.map((body): PlanStep => ({ kind: 'text', body, status: 'todo' })));
      state.meetingStart = step.slot; state.meetingSeenAt = at;
      delete idx.followUps[conv.id];
      report.booked++;
      record(idx, state, { conversationId: conv.id, name, kind: step.reschedule && current ? 'rescheduled' : 'booked', note: `Call ${step.reschedule && current ? 'moved to' : 'booked for'} ${describeSlot(step.slot, conv.phone_e164)}.` }, at);
      await save();
      continue;
    }

    if (step.kind === 'lead') {
      step.status = 'doing';
      const v = step.verdict;
      const good = v === 'gtv' || v === 'gtv_high' || v === 'ifv';
      const wasJobSeeker = !step.other && state.verdict === 'job_seeker';
      const label = step.other ? `Their ${step.other}: ${VERDICT_LABEL[v]}` : VERDICT_LABEL[v];
      if (step.other) (state.others ??= {})[step.other] = { verdict: v, at };
      else { state.verdict = v; state.verdictAt = at; }
      // A second person never lowers the lead: someone already assessed keeps their own result.
      const leaveLead = !!step.other && ((!good && (!!state.verdict || ['eligible', 'highly_eligible'].includes(lead?.eligibility || ''))) || (v !== 'gtv_high' && lead?.eligibility === 'highly_eligible'));
      // Only wanted a job: no chase of any kind from here on.
      if (v === 'job_seeker') { state.noChase = { at, why: 'Only looking for a job: politely closed.' }; delete idx.followUps[conv.id]; (idx.chased ??= {})[conv.id] = at; }
      if ((step.other || wasJobSeeker) && good) {
        state.noChase = undefined;
        if (idx.chased) delete idx.chased[conv.id];
        if (lead?.stage === 'junk') {
          await durable.from('leads').update({ stage: 'cold' }).eq('id', lead.id).eq('stage', 'junk');
          await durable.from('activity').insert({ workspace_id: ws, user_id: run.aiUser, lead_id: lead.id, action: 'moved_stage', meta: { from: 'junk', to: 'cold' } });
          lead.stage = 'cold';
        }
      }
      if (lead && !leaveLead) {
        const isIfvLead = /ifv|innovator/i.test(lead.visa_type || '');
        // Doctors and dentists are not counted for GTV (not_eligible keeps the GTV chases and the
        // PC1 / PC2 call messages away), but they are live leads for their own route: tagged, never Junk.
        const eligibility = v === 'gtv_high' ? 'highly_eligible' : v === 'gtv' || (v === 'ifv' && isIfvLead) ? 'eligible' : 'not_eligible';
        await durable.from('leads').update({ eligibility, eligibility_at: at, eligibility_source: 'ai' }).eq('id', lead.id);
        if (v === 'doctor' || v === 'dentist') {
          const { data: tagRow } = await durable.from('leads').select('tags').eq('id', lead.id).maybeSingle();
          const tags = ((tagRow as { tags: string[] | null } | null)?.tags || []);
          if (!tags.includes(DOCTOR_TAG)) await durable.from('leads').update({ tags: [...tags, DOCTOR_TAG] }).eq('id', lead.id);
        }
        if (v === 'not_aus') {
          const { data: tagRow } = await durable.from('leads').select('tags').eq('id', lead.id).maybeSingle();
          const tags = ((tagRow as { tags: string[] | null } | null)?.tags || []);
          if (!tags.includes(AUS_OFFER_TAG)) await durable.from('leads').update({ tags: [...tags, AUS_OFFER_TAG] }).eq('id', lead.id);
        }
        // Not eligible for GTV: the team moves these leads to Junk (with or without the IFV offer).
        // Only from the early stages; a lead the team is working (hot, won, lost…) keeps its stage.
        if ((v === 'not' || v === 'not_plain' || v === 'job_seeker') && JUNK_FROM.has(lead.stage || '')) {
          const { error: stErr } = await durable.from('leads').update({ stage: 'junk' }).eq('id', lead.id).eq('stage', lead.stage || '');
          if (!stErr) {
            await durable.from('activity').insert({
              workspace_id: ws, user_id: run.aiUser, lead_id: lead.id, action: 'moved_stage', meta: { from: lead.stage || null, to: 'junk' },
            });
          }
        }
      }
      // The strongest profiles are starred, so the Hot & Spotlight series keeps educating them.
      if (v === 'gtv_high') await durable.from('relay_conversations').update({ spotlight: true }).eq('id', conv.id);
      if ((v === 'gtv' || v === 'gtv_high') && !state.noChase) {
        state.linkAt = at;
        idx.followUps[conv.id] = { since: at, step: 0, name, phone: conv.phone_e164, leadId: conv.lead_id };
      }
      await durable.from('relay_messages').insert({
        workspace_id: ws, conversation_id: conv.id, direction: 'out', is_internal: true, status: 'sent',
        sent_by: run.aiUser, template_values: { ai: true },
        body: `Assistant's verdict: ${label}.${step.reason ? ` ${step.reason}` : ''}`,
      });
      step.status = 'done';
      report.verdicts++;
      record(idx, state, { conversationId: conv.id, name, kind: 'verdict', note: `${label}.${step.reason ? ` ${step.reason}` : ''}` }, at);
      await save();
      continue;
    }
  }

  // Everything went.
  if (plan.kind === 'reply' && sentAny) {
    report.answered++;
    record(idx, state, { conversationId: conv.id, name, kind: 'replied', note: known?.note || 'Replied.' }, at);
  }
  state.plan = undefined;
  await save();
}

// ---- telling Shailen, while the assistant keeps replying (14 Dec 2026) ----------

/** Something only a person can do: a note in the chat and a push to the team's phones. The chat stays with the assistant. */
async function alertTeam(run: Run, conv: ConvRow, state: AiState, name: string, text: string, tail = 'The assistant has replied to the customer and is still handling this chat.'): Promise<void> {
  const { durable, ws, now, idx } = run;
  const at = new Date(now).toISOString();
  record(idx, state, { conversationId: conv.id, name, kind: 'alerted', note: text }, at);
  await durable.from('relay_messages').insert({
    workspace_id: ws, conversation_id: conv.id, direction: 'out', is_internal: true, status: 'sent',
    sent_by: run.aiUser, template_values: { ai: true },
    body: `For Shailen: ${text} (${tail})`,
  }).then(() => undefined, () => undefined);
  await run.deps.push(run.admin, ws, { title: `Action needed · ${name}`, body: text.slice(0, 160), url: '/', tag: `ai-alert-${conv.id}` })
    .catch(() => undefined);
}

// ---- handing a chat to a human --------------------------------------------------

async function handOver(run: Run, conv: ConvRow, state: AiState, name: string, reason: string): Promise<void> {
  const { durable, ws, now, idx, report } = run;
  const at = new Date(now).toISOString();
  state.status = 'hold'; state.holdReason = reason; state.holdAt = at; state.claim = undefined; state.plan = undefined;
  idx.holds[conv.id] = { at, reason, name, phone: conv.phone_e164 };
  record(idx, state, { conversationId: conv.id, name, kind: 'handed over', note: reason }, at);
  report.handedOver++;
  // Saving any message marks the chat as read and answered (a database rule). This chat is neither:
  // put the unread badge and "waiting for us" back, so it still stands out in the list.
  const { data: before } = await durable.from('relay_conversations').select('unread_count').eq('id', conv.id).maybeSingle();
  await durable.from('relay_messages').insert({
    workspace_id: ws, conversation_id: conv.id, direction: 'out', is_internal: true, status: 'sent',
    sent_by: run.aiUser, template_values: { ai: true },
    body: `The assistant has stopped replying here and needs you. ${reason}`,
  });
  await durable.from('relay_conversations')
    .update({ unread_count: Math.max(1, Number(before?.unread_count) || 0), last_direction: 'in' }).eq('id', conv.id);
  await run.deps.push(run.admin, ws, { title: `Needs you · ${name}`, body: reason.slice(0, 160), url: '/', tag: `ai-${conv.id}` });
}

/** Gives a chat back to the assistant once a human has dealt with it and gone quiet. */
async function releaseHolds(run: Run): Promise<void> {
  const { admin, durable, ws, now, idx } = run;
  const ids = Object.keys(idx.holds).slice(0, 100);
  if (!ids.length) return;
  const oldest = Math.min(...ids.map((id) => ms(idx.holds[id].at)));
  const { data } = await admin.from('relay_messages').select('conversation_id, created_at, template_values')
    .in('conversation_id', ids).eq('direction', 'out').eq('is_internal', false).not('sent_by', 'is', null)
    .gte('created_at', new Date(oldest).toISOString()).order('created_at', { ascending: false }).limit(1000);
  // They wrote again after the hand-over and nobody answered: the assistant takes the chat back
  // and answers (Shailen, 22 Dec 2026). A chat switched off by hand stays off.
  const { data: held } = await admin.from('relay_conversations').select('id, last_inbound_at').in('id', ids);
  const wrote = new Map(((held || []) as { id: string; last_inbound_at: string | null }[]).map((c) => [c.id, ms(c.last_inbound_at)]));
  const lastHuman = new Map<string, number>();
  for (const m of (data || []) as { conversation_id: string; created_at: string; template_values: { ai?: boolean } | null }[]) {
    if (m.template_values?.ai === true) continue;
    lastHuman.set(m.conversation_id, Math.max(lastHuman.get(m.conversation_id) ?? 0, ms(m.created_at)));
  }
  for (const id of ids) {
    const h = idx.holds[id];
    const human = lastHuman.get(id) ?? 0;
    const answered = human > ms(h.at) && now - human >= HOLD_RELEASE_MS;
    const stale = now - ms(h.at) >= HOLD_EXPIRE_MS;
    const theirs = wrote.get(id) ?? 0;
    const ignored = theirs > ms(h.at) && theirs > human && now - theirs >= HOLD_TAKE_OVER_MS && now - theirs <= WINDOW_SAFE_MS;
    if (!answered && !stale && !ignored) continue;
    const state = await loadState(admin, ws, id);
    if (ignored && state.status === 'hold') {
      state.status = 'active'; state.holdReason = undefined; state.holdAt = undefined;
      state.claim = undefined; state.plan = undefined; state.handledId = undefined; state.seenInboundAt = undefined;
      record(idx, state, { conversationId: id, name: h.name, kind: 'resumed', note: 'They wrote again and nobody answered: the assistant is back on this chat.' }, new Date(now).toISOString());
      await saveState(durable, ws, id, state);
      delete idx.holds[id];
      continue;
    }
    if (state.status === 'hold') {
      await resumeChat(admin, id, state);
      record(idx, state, { conversationId: id, name: h.name, kind: 'resumed', note: answered ? 'A teammate replied and 12 hours passed: the assistant is back on this chat.' : 'Two weeks passed: the assistant is back on this chat.' }, new Date(now).toISOString());
      await saveState(durable, ws, id, state);
    }
    delete idx.holds[id];
  }
}

/** Back to active, without answering anything that came in while a human had the chat. */
export async function resumeChat(admin: Admin, conversationId: string, state: AiState): Promise<void> {
  const [{ data: conv }, { data: newest }] = await Promise.all([
    admin.from('relay_conversations').select('last_inbound_at').eq('id', conversationId).maybeSingle(),
    admin.from('relay_messages').select('id').eq('conversation_id', conversationId).eq('direction', 'in').order('created_at', { ascending: false }).limit(1),
  ]);
  state.status = 'active'; state.holdReason = undefined; state.holdAt = undefined; state.claim = undefined; state.plan = undefined;
  state.seenInboundAt = (conv?.last_inbound_at as string | undefined) ?? undefined;
  state.handledId = (newest?.[0]?.id as string | undefined) ?? state.handledId;
}

// ---- making sure eligible people book -------------------------------------------

const istDay = (now: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
const istHour = (now: number) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }).format(new Date(now)));

/** A chunked `in` filter: PostgREST URLs get too long past a few hundred ids. */
async function inChunks<T>(ids: string[], size: number, read: (chunk: string[]) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  const parts: string[][] = [];
  for (let i = 0; i < ids.length; i += size) parts.push(ids.slice(i, i + size));
  for (const r of await Promise.all(parts.map((c) => read(c)))) {
    if (r.error) throw new Error(r.error.message);
    out.push(...((r.data || []) as T[]));
  }
  return out;
}

/**
 * Once a day, adds eligible and highly eligible people who sent a CV, have no call
 * booked or held, and have gone quiet, to the call-booking chase (Shailen, 4 Dec 2026).
 * Highly eligible first. Never someone who said no (fee, not interested, not now),
 * someone a human switched the assistant off for, or someone already chased.
 */
const JUNK_SWEEP_MS = 15 * 60_000;
/**
 * NOT ELIGIBLE → JUNK, whoever said so (Shailen, 22 Dec 2026). The assistant's own GTV
 * verdict already moves the lead; a verdict set by the team in the CRM, an older one from
 * the chat, and an Australia "not a fit" did not. Only from Cold / Not responding.
 * Left alone: Australia leads who are only not eligible for GTV, doctors, IFV leads,
 * anyone with a call coming up, and anyone the team once took back out of Junk.
 */
export async function pickJunk(admin: Admin, ws: string, now: number): Promise<{ id: string; full_name: string | null; stage: string; aus: boolean }[]> {
  type L = { id: string; full_name: string | null; stage: string; eligibility: string | null; eligibility_at: string | null; tags: string[] | null; visa_type: string | null };
  const cols = 'id, full_name, stage, eligibility, eligibility_at, tags, visa_type';
  const open = ['cold', 'not_responding'];
  const [gtv, aus] = await Promise.all([
    admin.from('leads').select(cols).eq('workspace_id', ws).eq('eligibility', 'not_eligible').in('stage', open).is('retired_at', null).limit(300),
    admin.from('leads').select(cols).eq('workspace_id', ws).contains('tags', ['aus_not_fit']).in('stage', open).is('retired_at', null).limit(300),
  ]);
  if (gtv.error || aus.error) throw new Error((gtv.error || aus.error)!.message);
  const all = new Map([...((gtv.data || []) as L[]), ...((aus.data || []) as L[])].map((l) => [l.id, l]));
  const picks = [...all.values()].filter((l) => {
    const tags = l.tags || [];
    if (tags.includes('aus_not_fit')) return true;
    return l.eligibility === 'not_eligible' && !tags.includes('australia') && !tags.includes(DOCTOR_TAG) && !/ifv|innovator/i.test(l.visa_type || '')
      && !(tags.includes(AUS_OFFER_TAG) && now - ms(l.eligibility_at) < AUS_OFFER_KEEP_MS);
  });
  if (!picks.length) return [];
  const ids = picks.map((l) => l.id);
  const [back, calls] = await Promise.all([
    inChunks<{ lead_id: string }>(ids, 100, (c) => admin.from('activity').select('lead_id').in('lead_id', c).eq('action', 'moved_stage').eq('meta->>from', 'junk')),
    inChunks<{ lead_id: string }>(ids, 100, (c) => admin.from('meetings').select('lead_id').in('lead_id', c).eq('status', 'upcoming').gte('starts_at', new Date(now).toISOString())),
  ]);
  const keep = new Set([...back, ...calls].map((r) => r.lead_id));
  return picks.filter((l) => !keep.has(l.id)).map((l) => ({ id: l.id, full_name: l.full_name, stage: l.stage, aus: (l.tags || []).includes('aus_not_fit') }));
}

async function junkNotEligible(run: Run): Promise<void> {
  const { admin, durable, ws, now, idx } = run;
  if (now - ms(idx.junkSweptAt) < JUNK_SWEEP_MS) return;
  idx.junkSweptAt = new Date(now).toISOString();
  const picks = (await pickJunk(admin, ws, now)).slice(0, 60);
  for (const l of picks) {
    if (!run.ctx.hasTime()) return;
    const { data } = await durable.from('leads').update({ stage: 'junk' }).eq('id', l.id).eq('stage', l.stage).select('id');
    if (!data?.length) continue;
    await durable.from('activity').insert({ workspace_id: ws, user_id: run.aiUser, lead_id: l.id, action: 'moved_stage', meta: { from: l.stage, to: 'junk' } });
    idx.activity.push({ at: idx.junkSweptAt, conversationId: '', name: l.full_name || 'Lead', kind: 'moved to junk', note: l.aus ? 'Not a fit for any Australia route.' : 'Not eligible for the Global Talent Visa.' });
  }
}

async function enrolEligible(run: Run): Promise<void> {
  const { admin, ws, now, idx, ctx } = run;
  const today = istDay(now);
  const hour = istHour(now);
  if (idx.enrolledOn === today || hour < 10 || hour >= 19 || ctx.elapsedMs() > 8_000) return;
  idx.enrolledOn = today;
  const chased = (idx.chased ??= {});
  const since = new Date(now - 150 * 86_400_000).toISOString();

  // Who sent a document (a CV) in the last five months.
  const { data: docRows, error: docErr } = await admin.from('relay_messages').select('conversation_id')
    .eq('workspace_id', ws).eq('direction', 'in').eq('media_type', 'document').gte('created_at', since).limit(5000);
  if (docErr) throw new Error(docErr.message);
  const convIds = [...new Set(((docRows || []) as { conversation_id: string }[]).map((r) => r.conversation_id))]
    .filter((id) => !idx.followUps[id] && !chased[id]);
  if (!convIds.length) return;

  type Conv = { id: string; lead_id: string | null; phone_e164: string; last_inbound_at: string | null; last_message_at: string | null };
  const convs = (await inChunks<Conv>(convIds, 150, (c) => admin.from('relay_conversations')
    .select('id, lead_id, phone_e164, last_inbound_at, last_message_at').in('id', c)))
    .filter((c) => c.lead_id && now - ms(c.last_message_at) >= ENROL_QUIET_MS);
  const leadIds = [...new Set(convs.map((c) => c.lead_id as string))];
  if (!leadIds.length) return;

  type Lead = { id: string; full_name: string | null; eligibility: string | null; stage: string | null; retired_at: string | null; tags: string[] | null };
  const [leads, meetings, supp] = await Promise.all([
    inChunks<Lead>(leadIds, 150, (c) => admin.from('leads').select('id, full_name, eligibility, stage, retired_at, tags')
      .in('id', c).in('eligibility', ['eligible', 'highly_eligible'])),
    inChunks<{ lead_id: string }>(leadIds, 150, (c) => admin.from('meetings').select('lead_id')
      .eq('workspace_id', ws).in('lead_id', c).in('status', ['upcoming', 'completed'])),
    admin.from('relay_suppressions').select('phone_e164').eq('workspace_id', ws).limit(5000),
  ]);
  const met = new Set(meetings.map((m) => m.lead_id));
  const stopped = new Set(((supp.data || []) as { phone_e164: string }[]).map((r) => r.phone_e164));
  // Australia leads are never put on the GTV call-booking chase (Shailen, 14 Dec 2026).
  const leadById = new Map(leads.filter((l) => !met.has(l.id) && !l.retired_at && !CLOSED_STAGES.has((l.stage || '').toLowerCase())
    && !(l.tags || []).includes('australia')).map((l) => [l.id, l]));

  // One chat per person (the newest), highly eligible first, then the most recently active.
  const byLead = new Map<string, Conv>();
  for (const c of convs) {
    if (!leadById.has(c.lead_id as string) || stopped.has(c.phone_e164)) continue;
    const prev = byLead.get(c.lead_id as string);
    if (!prev || ms(c.last_message_at) > ms(prev.last_message_at)) byLead.set(c.lead_id as string, c);
  }
  const rank = (c: Conv) => (leadById.get(c.lead_id as string)!.eligibility === 'highly_eligible' ? 0 : 1);
  const picks = [...byLead.values()].sort((a, b) => rank(a) - rank(b) || ms(b.last_inbound_at) - ms(a.last_inbound_at)).slice(0, ENROL_PER_DAY * 2);
  if (!picks.length) return;

  // Anyone who said no anywhere in the chat is left alone.
  const said = await inChunks<{ conversation_id: string; body: string | null }>(picks.map((c) => c.id), 60, (c) => admin.from('relay_messages')
    .select('conversation_id, body').in('conversation_id', c).eq('direction', 'in').not('body', 'is', null).limit(4000));
  const saidNo = new Set(said.filter((m) => NO_CHASE_RE.test(m.body || '')).map((m) => m.conversation_id));
  const states = await loadStates(admin, ws, picks.map((c) => c.id));

  const at = new Date(now).toISOString();
  let added = 0;
  for (const c of picks) {
    if (added >= ENROL_PER_DAY) break;
    const st = states.get(c.id);
    if (st?.status === 'off' || st?.noChase) { chased[c.id] = at; continue; }
    if (saidNo.has(c.id)) { chased[c.id] = at; continue; }
    const lead = leadById.get(c.lead_id as string)!;
    // Backdated so the first step is due now: they have been quiet for a day already.
    idx.followUps[c.id] = { since: new Date(now - FOLLOW_UP_GAPS_MS[0]).toISOString(), step: 0, name: lead.full_name || 'Customer', phone: c.phone_e164, leadId: c.lead_id };
    added++;
  }
  if (added) {
    idx.activity.push({ at, conversationId: '', name: 'Call-booking chase', kind: 'enrolled', note: `${added} eligible people who have not booked a call were added to the follow-ups.` });
    idx.activity = idx.activity.slice(-300);
  }
}

/**
 * Oliver's "chase" steps (Shailen, 21 Dec 2026): the people he hands to James join the
 * call-booking chase, first step due now. He writes them to relay_settings
 * "oliver_chase" (lib/planner/act.ts); this run is the only writer of the chase list,
 * so it is picked up here. Each request is taken once.
 */
async function enrolFromOliver(run: Run): Promise<void> {
  const { admin, ws, now, idx } = run;
  const { data } = await admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', 'oliver_chase').maybeSingle();
  let items: Record<string, { leadId: string; name: string; phone: string; at: string; why: string }> = {};
  try { items = (JSON.parse((data as { value: string } | null)?.value || '{}') as { items?: typeof items }).items || {}; } catch { return; }
  const taken = (idx.oliverTaken ??= {});
  for (const [k, at] of Object.entries(taken)) if (now - ms(at) > 30 * 86_400_000) delete taken[k];
  let added = 0;
  for (const [conv, it] of Object.entries(items)) {
    if (taken[conv] === it.at) continue;
    taken[conv] = it.at;
    if (idx.followUps[conv]) continue;
    // Oliver asked for it, so a chase that ran its course long ago may run again (steps sent in the last 30 days are skipped).
    delete (idx.chased ??= {})[conv];
    idx.followUps[conv] = { since: new Date(now - FOLLOW_UP_GAPS_MS[0]).toISOString(), step: 0, name: it.name, phone: it.phone, leadId: it.leadId };
    added++;
  }
  if (added) {
    idx.activity.push({ at: new Date(now).toISOString(), conversationId: '', name: 'Call-booking chase', kind: 'enrolled', note: `Oliver handed ${added} ${added === 1 ? 'person' : 'people'} to the call-booking chase.` });
    idx.activity = idx.activity.slice(-300);
  }
}

// ---- after an AI phone call (Shailen, 15 Dec 2026) ---------------------------------
// Riya (the CRM's AI caller) reaches someone but they cannot talk properly: a bad
// line, they never spoke, they asked for WhatsApp or a call back with no time, or
// they talked but did not book. The assistant then messages them on WhatsApp the
// same day and books the call from there: ONE message (aic1, his "I tried calling
// you" template, once approved; until then cbr1), then the normal call-booking
// chase, whose next step is two days later at the earliest.
// Never for a booked call, a "no", a wrong number, STOP, or a call back already
// scheduled by phone.
// Not too many messages (Shailen, 15 Dec): nothing extra if they had aic1 or cbr1 in
// the last 7 days, or any automated message in the last 20 hours (the offer, the
// chase…), or another automation is holding them; it counts towards the chase's
// daily cap; and the chase's clock restarts, so it never sends the same day.
const AI_CALL_FIRST_TEMPLATES = ['aic1', 'cbr1'];
const AI_CALL_LOOKBACK_MS = 24 * 3_600_000;

async function chaseAfterAiCalls(run: Run): Promise<void> {
  const { admin, durable, ws, now, idx, ctx, report } = run;
  const hourIst = istHour(now);
  if (hourIst < 10 || hourIst >= 20) return;
  const done = (idx.aiCallsDone ??= {});
  for (const [k, at] of Object.entries(done)) if (now - ms(at) > 3 * 86_400_000) delete done[k];

  type CallRow = { id: string; lead_id: string | null; phone_e164: string; name: string | null; outcome: string | null; callback_note: string | null; summary: string | null; processed_at: string | null };
  const { data, error } = await admin.from('ai_calls')
    .select('id, lead_id, phone_e164, name, outcome, callback_note, summary, processed_at')
    .eq('workspace_id', ws).eq('is_test', false)
    .in('outcome', ['other', 'no_conversation', 'callback_requested'])
    .gte('processed_at', new Date(now - AI_CALL_LOOKBACK_MS).toISOString())
    .order('processed_at', { ascending: true }).limit(50);
  if (error) {
    if (/ai_calls/.test(error.message)) return;   // the CRM's AI calling is not set up
    throw new Error(error.message);
  }
  const calls = ((data || []) as CallRow[]).filter((c) => !done[c.id] && c.lead_id);
  if (!calls.length) return;

  const today = istDay(now);
  if (idx.followSent?.day !== today) idx.followSent = { day: today, n: 0 };
  const [tplRes, queuedRes] = await Promise.all([
    admin.from('relay_templates').select('name').eq('workspace_id', ws).in('name', AI_CALL_FIRST_TEMPLATES),
    admin.from('ai_calls').select('lead_id').eq('workspace_id', ws).eq('status', 'queued')
      .in('lead_id', calls.map((c) => c.lead_id as string)),
  ]);
  const ready = new Set(((tplRes.data || []) as { name: string }[]).map((t) => t.name));
  // A call back already on the phone list (they gave a time): the phone handles it.
  const phoneAgain = new Set(((queuedRes.data || []) as { lead_id: string }[]).map((r) => r.lead_id));

  for (const call of calls) {
    if (!ctx.hasTime()) return;
    const at = new Date(now).toISOString();
    const skip = () => { done[call.id] = at; };
    if (call.outcome === 'callback_requested' && phoneAgain.has(call.lead_id as string)) { skip(); continue; }

    // Their WhatsApp chat: by lead, else by phone.
    const { data: convs } = await admin.from('relay_conversations').select('id, lead_id, phone_e164, last_message_at')
      .eq('workspace_id', ws).or(`lead_id.eq.${call.lead_id},phone_e164.eq.${call.phone_e164}`)
      .order('last_message_at', { ascending: false }).limit(1);
    const conv = ((convs || []) as { id: string; lead_id: string | null; phone_e164: string; last_message_at: string | null }[])[0];
    if (!conv) { skip(); continue; }

    const [state, leadRes, suppRes, meetings, sentRes, saidRes, autoRes, eco] = await Promise.all([
      loadState(admin, ws, conv.id),
      admin.from('leads').select('id, full_name, stage, visa_type, eligibility, retired_at, tags, profile_received, cv_path, eligibility_source').eq('id', call.lead_id as string).maybeSingle(),
      admin.from('relay_suppressions').select('id').eq('workspace_id', ws).eq('phone_e164', conv.phone_e164).limit(1),
      meetingsFor(admin, ws, { leadId: call.lead_id, phoneE164: conv.phone_e164, email: null }),
      admin.from('relay_messages').select('template_name').eq('conversation_id', conv.id).eq('direction', 'out')
        .in('template_name', AI_CALL_FIRST_TEMPLATES).neq('status', 'failed')
        .gte('created_at', new Date(now - 7 * 86_400_000).toISOString()).limit(20),
      admin.from('relay_messages').select('body').eq('conversation_id', conv.id).eq('direction', 'in')
        .not('body', 'is', null).order('created_at', { ascending: false }).limit(30),
      admin.from('relay_messages').select('id').eq('conversation_id', conv.id).eq('direction', 'out').is('sent_by', null)
        .neq('status', 'failed').gte('created_at', new Date(now - CROSS_ENGINE_GAP_MS).toISOString()).limit(1),
      ecosystemStatesByConv(admin, [conv.id], now),
    ]);
    const lead = leadRes.data as { full_name: string | null; stage: string | null; visa_type: string | null; eligibility: string | null; retired_at: string | null; tags: string[] | null; profile_received: boolean | null; cv_path: string | null; eligibility_source: string | null } | null;
    if (!lead || lead.retired_at || CLOSED_STAGES.has((lead.stage || '').toLowerCase()) || (lead.tags || []).includes('australia')) { skip(); continue; }
    // A PROFILE call (no CV yet, 21 Dec 2026): Riya asked about their work. No call-booking chase for
    // them: Oliver reads the call and decides the next step (usually asking for the CV or LinkedIn).
    const profileSeen = !!lead.profile_received || !!lead.cv_path || ['ai', 'manual'].includes(lead.eligibility_source || '');
    if (!(['eligible', 'highly_eligible'].includes(lead.eligibility || '') && profileSeen)) { skip(); continue; }
    if ((suppRes.data || []).length || state.noChase || state.status === 'off') { skip(); continue; }
    if (meetings.some((m) => m.status === 'upcoming')) { skip(); continue; }
    if (((saidRes.data || []) as { body: string }[]).some((m) => NO_CHASE_RE.test(m.body || ''))) { skip(); continue; }
    if (state.status !== 'active' || state.plan) continue;                     // a human has it, or a reply is mid-flight: try next run

    const hadOneThisWeek = ((sentRes.data || []) as { template_name: string }[]).length > 0;
    const busyInbox = (autoRes.data || []).length > 0 || heldByEcosystem(eco.get(conv.id), now)
      || idx.followSent.n >= followUpCap(today);
    const template = hadOneThisWeek || busyInbox ? undefined : AI_CALL_FIRST_TEMPLATES.find((t) => ready.has(t));
    const name = lead.full_name || call.name || 'Customer';
    const why = call.outcome === 'no_conversation' ? 'answered but could not be heard'
      : call.outcome === 'callback_requested' ? `asked for a call back or WhatsApp${call.callback_note ? ` (${call.callback_note.slice(0, 80)})` : ''}`
      : 'spoke but did not book';

    if (template) {
      const r = await sendTemplateToLead(admin, {
        workspaceId: ws, conversationId: conv.id, phoneE164: conv.phone_e164,
        templateName: template, language: 'en',
        lead: { full_name: lead.full_name, visa_type: lead.visa_type },
      }, ctx);
      if (r.timedOut) continue;
      if (!r.ok) { skip(); record(idx, state, { conversationId: conv.id, name, kind: 'follow-up', note: `After the AI call (${why}): WhatsApp could not be sent (${r.error || 'unknown'}).` }, at); await saveState(durable, ws, conv.id, state); continue; }
      report.followUps++;
      idx.followSent.n += 1;
    }
    // Then the normal call-booking chase, its next step two days on at the earliest.
    const f = idx.followUps[conv.id];
    // Someone whose chase already ran its course is not put through it again: the one message is enough.
    if (!f && !(idx.chased ??= {})[conv.id]) {
      idx.followUps[conv.id] = { since: at, step: 0, name, phone: conv.phone_e164, leadId: call.lead_id, lastAt: at };
    } else if (f && template) {
      f.lastAt = at;                                                          // already in the chase: restart its clock
    }
    done[call.id] = at;
    record(idx, state, { conversationId: conv.id, name, kind: 'follow-up',
      note: `After the AI call (${why}): ${template ? `${template} sent on WhatsApp` : hadOneThisWeek ? 'no new message (they had one this week)' : busyInbox ? 'no new message (they got another message today)' : 'no template ready'}; the call-booking chase continues and the assistant books from their reply.` }, at);
    await saveState(durable, ws, conv.id, state);
  }
}

// ---- the Qualifier (Shailen, 16 Dec 2026) --------------------------------------------
// Most open leads never sent a CV, so nobody ever learnt whether they are eligible.
// Once their CV chase (T1→T4) is over and they have gone quiet, the Qualifier sends
// ONE message (qq1, his template) asking three quick things: field and role, years
// of experience, highest qualification. Their one-line answer is enough for the
// assistant to give the verdict (playbook 1a), and an eligible verdict puts them on
// the call-booking chase like anyone else.
//   * switch: relay_automations key "qualifier" (template, daily cap); off = nothing
//   * once per person ever (relay_automation_sent key "qualifier")
//   * 10am–7pm IST, up to the daily cap, one every 24 minutes (Shailen, 23 Dec 2026)
//   * only people whose eligibility nobody knows (harrietAsks, lib/ai/harriet.ts); people
//     who have written to us before come first, then the newest
//   * never: a CV already in, a verdict from a CV, IFV, Australia or LinkedIn leads,
//     Hot / Won / Junk / Lost, STOP, a "no", a call booked or held, anyone in the
//     call-booking chase, anyone messaged in the last 3 days or by any automation
//     in the last 20 hours, or held by WhatsApp's healthy-ecosystem rule.
export const QUALIFIER_KEY = 'qualifier';
const QUALIFY_PER_RUN = 1;
const QUALIFY_QUIET_MS = 3 * 86_400_000;
type QualifyItem = { leadId: string; conv: string; phone: string; name: string };

type QualifyLead = { id: string; full_name: string | null; visa_type: string | null; tags: string[] | null; eligibility: string | null; eligibility_source: string | null; stage: string | null; created_at: string };

async function buildQualifyQueue(run: Run, cap: number): Promise<QualifyItem[]> {
  const { admin, ws, now, idx } = run;
  const rows: QualifyLead[] = [];
  for (let from = 0; from < 8000; from += 1000) {
    const { data, error } = await admin.from('leads')
      .select('id, full_name, visa_type, tags, eligibility, eligibility_source, stage, created_at')
      .is('created_by', null)                                    // added by hand: never asked for a CV or profile
      .eq('workspace_id', ws).eq('is_sample', false).is('retired_at', null).is('profile_received', null)   // text: 'cv', 'linkedin' or 'both' once a profile came in
     
      .in('stage', ['cold', 'not_responding'])
      .gte('created_at', new Date(now - QUALIFY_MAX_AGE_MS).toISOString()).lte('created_at', new Date(now - QUALIFY_MIN_AGE_MS).toISOString())
      .order('created_at', { ascending: false }).range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...((data || []) as QualifyLead[]));
    if ((data || []).length < 1000) break;
  }
  const leads = rows.filter(harrietAsks);
  if (!leads.length) return [];
  const ids = leads.map((l) => l.id);

  type Conv = { id: string; lead_id: string; phone_e164: string; last_message_at: string | null; last_inbound_at: string | null };
  const [asked, convs, meetings, supp] = await Promise.all([
    inChunks<{ lead_id: string }>(ids, 150, (c) => admin.from('relay_automation_sent').select('lead_id').eq('workspace_id', ws).eq('automation_key', QUALIFIER_KEY).in('lead_id', c)),
    inChunks<Conv>(ids, 150, (c) => admin.from('relay_conversations').select('id, lead_id, phone_e164, last_message_at, last_inbound_at').eq('workspace_id', ws).in('lead_id', c)),
    inChunks<{ lead_id: string }>(ids, 150, (c) => admin.from('meetings').select('lead_id').eq('workspace_id', ws).in('lead_id', c)),
    admin.from('relay_suppressions').select('phone_e164').eq('workspace_id', ws).limit(5000),
  ]);
  const skip = new Set([...asked.map((a) => a.lead_id), ...meetings.map((m) => m.lead_id)]);
  const stopped = new Set(((supp.data || []) as { phone_e164: string }[]).map((r) => r.phone_e164));
  const chased = idx.chased || {};
  const convByLead = new Map<string, Conv>();
  for (const c of convs) {
    const prev = convByLead.get(c.lead_id);
    if (!prev || ms(c.last_message_at) > ms(prev.last_message_at)) convByLead.set(c.lead_id, c);
  }
  const pool = leads.filter((l) => {
    const c = convByLead.get(l.id);
    return c && !skip.has(l.id) && !stopped.has(c.phone_e164) && !idx.followUps[c.id] && !chased[c.id]
      && now - ms(c.last_message_at) >= QUALIFY_QUIET_MS;
  });
  // Anyone who ever sent a document in the chat already gave us a CV.
  const docs = await inChunks<{ conversation_id: string }>(pool.map((l) => convByLead.get(l.id)!.id), 150, (c) => admin.from('relay_messages')
    .select('conversation_id').in('conversation_id', c).eq('direction', 'in').eq('media_type', 'document').limit(2000));
  const sentCv = new Set(docs.map((d) => d.conversation_id));
  const replied = (l: QualifyLead) => (convByLead.get(l.id)!.last_inbound_at ? 0 : 1);   // people who have written to us before come first
  return pool.filter((l) => !sentCv.has(convByLead.get(l.id)!.id))
    .sort((a, b) => replied(a) - replied(b) || ms(b.created_at) - ms(a.created_at))
    .slice(0, cap * 2)
    .map((l) => { const c = convByLead.get(l.id)!; return { leadId: l.id, conv: c.id, phone: c.phone_e164, name: l.full_name || 'Customer' }; });
}

async function runQualifier(run: Run): Promise<void> {
  const { admin, durable, ws, now, idx, ctx, report } = run;
  const hour = istHour(now);
  if (hour < 10 || hour >= 19) return;
  const { data: rule } = await admin.from('relay_automations').select('enabled, template_name, daily_cap')
    .eq('workspace_id', ws).eq('key', QUALIFIER_KEY).maybeSingle();
  const r = rule as { enabled: boolean; template_name: string | null; daily_cap: number | null } | null;
  if (!r?.enabled) return;
  const template = r.template_name || QUALIFY_TEMPLATES[0];
  const cap = Number(r.daily_cap) || 40;
  const { data: tpl } = await admin.from('relay_templates').select('name').eq('workspace_id', ws).eq('name', template).maybeSingle();
  if (!tpl) return;                                                              // not approved and synced yet: wait for it

  const today = istDay(now);
  if (idx.qualify?.day !== today) {
    if (ctx.elapsedMs() > 8_000) return;                                          // build it on a quieter run
    const queue = await buildQualifyQueue(run, cap);
    idx.qualify = { day: today, queue, sent: 0, built: queue.length };
    return;                                                                       // sending starts on the next run
  }
  const q = idx.qualify;
  if (q.nextAt && now < ms(q.nextAt)) return;
  let n = 0;
  while (q.queue.length && q.sent < cap && n < QUALIFY_PER_RUN && ctx.hasTime()) {
    const item = q.queue.shift() as QualifyItem;
    const at = new Date(now).toISOString();
    const [state, leadRes, convRes, suppRes, meetings, autoRes, saidRes, docRes, eco] = await Promise.all([
      loadState(admin, ws, item.conv),
      admin.from('leads').select('full_name, visa_type, tags, eligibility, eligibility_source, stage, retired_at, profile_received, created_by').eq('id', item.leadId).maybeSingle(),
      admin.from('relay_conversations').select('last_message_at').eq('id', item.conv).maybeSingle(),
      admin.from('relay_suppressions').select('id').eq('workspace_id', ws).eq('phone_e164', item.phone).limit(1),
      meetingsFor(admin, ws, { leadId: item.leadId, phoneE164: item.phone, email: null }),
      admin.from('relay_messages').select('id').eq('conversation_id', item.conv).eq('direction', 'out').is('sent_by', null)
        .neq('status', 'failed').gte('created_at', new Date(now - CROSS_ENGINE_GAP_MS).toISOString()).limit(1),
      admin.from('relay_messages').select('body').eq('conversation_id', item.conv).eq('direction', 'in').not('body', 'is', null)
        .order('created_at', { ascending: false }).limit(40),
      admin.from('relay_messages').select('id').eq('conversation_id', item.conv).eq('direction', 'in').eq('media_type', 'document').limit(1),
      ecosystemStatesByConv(admin, [item.conv], now),
    ]);
    const lead = leadRes.data as (QualifyLead & { retired_at: string | null; profile_received: string | null; created_by: string | null }) | null;
    if (!lead || lead.retired_at || lead.profile_received || isManualLead(lead) || !harrietAsks(lead)) continue;
    if ((suppRes.data || []).length || meetings.length || (docRes.data || []).length) continue;
    if (state.noChase || state.status !== 'active' || state.plan || idx.followUps[item.conv]) continue;
    if (((saidRes.data || []) as { body: string }[]).some((m) => NO_CHASE_RE.test(m.body || ''))) continue;
    if (now - ms((convRes.data as { last_message_at: string | null } | null)?.last_message_at) < QUALIFY_QUIET_MS) continue;
    if ((autoRes.data || []).length || heldByEcosystem(eco.get(item.conv), now)) continue;

    // The claim: one row per person, ever. A second run (or a duplicate) cannot send twice.
    const { data: claim, error: claimErr } = await durable.from('relay_automation_sent')
      .insert({ workspace_id: ws, automation_key: QUALIFIER_KEY, lead_id: item.leadId, phone_e164: item.phone, method: 'template', detail: template, ok: false, error: 'in flight', attempts: 1 })
      .select('id').single();
    if (claimErr || !claim) continue;
    const sent = await sendTemplateToLead(admin, {
      workspaceId: ws, conversationId: item.conv, phoneE164: item.phone, templateName: template, language: 'en',
      lead: { full_name: lead.full_name, visa_type: lead.visa_type },
    }, ctx);
    await durable.from('relay_automation_sent').update({
      ok: sent.ok, error: sent.ok ? null : sent.timedOut ? 'delivery unknown (timeout)' : (sent.error || 'send failed').slice(0, 300),
    }).eq('id', (claim as { id: string }).id);
    n++;
    if (sent.ok || sent.timedOut) {
      q.sent += 1;
      q.nextAt = new Date(now + QUALIFY_GAP_MS).toISOString();
      report.qualified = (report.qualified || 0) + 1;
      record(idx, state, { conversationId: item.conv, name: item.name, kind: 'qualify', note: `No CV yet: asked the 3 quick questions (${template}). Their answer gets the verdict.` }, at);
      await saveState(durable, ws, item.conv, state);
    }
  }
}

// ---- LinkedIn leads (Shailen, 15 Dec 2026) ----------------------------------------
// Prateek adds them by hand, tagged "LinkedIn lead". The first-message rule
// new_lead_first_linkedin sends gtv_e1 + gtv_e2 instead of the CV request; here they
// join the call-booking chase like anyone rated highly eligible, the clock starting
// from that message (so cbr1 goes two days later if they have not booked).
const LINKEDIN_RULE = 'new_lead_first_linkedin';

async function enrolLinkedIn(run: Run): Promise<void> {
  const { admin, ws, now, idx } = run;
  const { data, error } = await admin.from('relay_automation_sent').select('lead_id, phone_e164, sent_at')
    .eq('workspace_id', ws).eq('automation_key', LINKEDIN_RULE).eq('ok', true)
    .gte('sent_at', new Date(now - 7 * 86_400_000).toISOString()).limit(200);
  if (error) throw new Error(error.message);
  const rows = (data || []) as { lead_id: string | null; phone_e164: string; sent_at: string }[];
  if (!rows.length) return;
  const { data: convs } = await admin.from('relay_conversations').select('id, phone_e164')
    .eq('workspace_id', ws).in('phone_e164', rows.map((r) => r.phone_e164));
  const convByPhone = new Map(((convs || []) as { id: string; phone_e164: string }[]).map((c) => [c.phone_e164, c.id]));
  const chased = (idx.chased ??= {});
  const todo = rows.filter((r) => { const id = convByPhone.get(r.phone_e164); return id && !idx.followUps[id] && !chased[id]; });
  if (!todo.length) return;
  const ids = todo.map((r) => r.lead_id).filter(Boolean) as string[];
  const { data: leads } = ids.length ? await admin.from('leads').select('id, full_name').in('id', ids) : { data: [] };
  const nameById = new Map(((leads || []) as { id: string; full_name: string | null }[]).map((l) => [l.id, l.full_name]));
  for (const r of todo) {
    const id = convByPhone.get(r.phone_e164) as string;
    const name = (r.lead_id && nameById.get(r.lead_id)) || 'Customer';
    idx.followUps[id] = { since: r.sent_at, step: 0, name, phone: r.phone_e164, leadId: r.lead_id, lastAt: r.sent_at };
    idx.activity.push({ at: new Date(now).toISOString(), conversationId: id, name, kind: 'enrolled', note: 'LinkedIn lead: sent the GTV-eligible messages, now on the call-booking chase.' });
  }
  idx.activity = idx.activity.slice(-300);
}

/** Someone looked at and not sent to is left alone this long, so nobody blocks the queue. */
const FOLLOW_UP_RECHECK_MS = 3 * 3_600_000;
/**
 * Who is looked at on this run (22 Dec 2026). It used to be the first five due people in
 * the list; when those five could not be sent to (a template not approved yet, Meta's
 * pause), the same five came up on every run and nobody behind them was ever reached.
 * Now people who cannot go are passed over: highly eligible first, then the newest.
 */
export async function pickFollowUps(run: Pick<Run, 'admin' | 'ws' | 'now' | 'idx'>, gap: (step: number) => number): Promise<[string, FollowUpEntry][]> {
  const { admin, ws, now, idx } = run;
  for (const f of Object.values(idx.followUps)) if (f.plan !== FOLLOW_UP_PLAN) { f.plan = FOLLOW_UP_PLAN; f.step = 0; }
  const dueAll = Object.entries(idx.followUps).filter(([, f]) =>
    now - Math.max(ms(f.since), ms(f.lastAt)) >= gap(f.step) && now - ms(f.checkedAt) >= FOLLOW_UP_RECHECK_MS);
  if (!dueAll.length) return [];
  const { data: tpl } = await admin.from('relay_templates').select('name').eq('workspace_id', ws).in('name', FOLLOW_UP_TEMPLATES);
  const ready = new Set(((tpl || []) as { name: string }[]).map((t) => t.name));
  const due = dueAll.filter(([, f]) => f.step >= FOLLOW_UP_TEMPLATES.length || ready.has(FOLLOW_UP_TEMPLATES[f.step]));
  if (!due.length) return [];
  const leadIds = [...new Set(due.map(([, f]) => f.leadId).filter(Boolean))] as string[];
  const [convs, leads] = await Promise.all([
    inChunks<{ id: string; last_message_at: string | null }>(due.map(([id]) => id), 100, (c) =>
      admin.from('relay_conversations').select('id, last_message_at').in('id', c)),
    inChunks<{ id: string; eligibility: string | null }>(leadIds, 100, (c) =>
      admin.from('leads').select('id, eligibility').in('id', c)),
  ]);
  const lastAt = new Map(convs.map((c) => [c.id, ms(c.last_message_at)]));
  const high = new Set(leads.filter((l) => l.eligibility === 'highly_eligible').map((l) => l.id));
  const started = (f: FollowUpEntry) => (now - ms(f.lastAt) < 5 * 86_400_000 ? 0 : 1);
  const rank = (f: FollowUpEntry) => (f.leadId && high.has(f.leadId) ? 0 : 1);
  return due
    .filter(([id, f]) => now - (lastAt.get(id) ?? 0) >= gap(f.step))               // a live conversation is never interrupted
    // Whoever is in the middle of the chase goes first, so "every day" holds for them; then new people.
    .sort(([, a], [, b]) => started(a) - started(b) || rank(a) - rank(b) || ms(b.since) - ms(a.since))
    .slice(0, 8);
}

async function sendFollowUps(run: Run): Promise<void> {
  const { admin, durable, ws, now, idx, ctx, report } = run;
  const hourIst = istHour(now);
  const today = istDay(now);
  if (hourIst < 10 || hourIst >= followUpUntil(today)) return;
  if (idx.followSent?.day !== today) idx.followSent = { day: today, n: 0 };
  if (idx.followSent.n >= followUpCap(today)) return;
  if (now < ms(idx.followSent.nextAt)) return;                                     // spread over the day, never a burst
  const chased = (idx.chased ??= {});
  const gap = (step: number) => FOLLOW_UP_GAPS_MS[Math.min(step, FOLLOW_UP_GAPS_MS.length - 1)];
  const due = await pickFollowUps(run, gap);
  if (!due.length) return;
  const ids = due.map(([id]) => id);
  const oldestSince = new Date(Math.min(...due.map(([, f]) => ms(f.since)))).toISOString();
  const [convRes, eco, autoRes, tplRes, sentRes, saidRes, fieldsRes, docRes] = await Promise.all([
    admin.from('relay_conversations').select('id, lead_id, phone_e164, last_inbound_at, last_message_at, last_direction').in('id', ids),
    ecosystemStatesByConv(admin, ids, now),
    admin.from('relay_messages').select('conversation_id, body').in('conversation_id', ids).eq('direction', 'out').is('sent_by', null)
      .neq('status', 'failed').gte('created_at', new Date(now - CROSS_ENGINE_GAP_MS).toISOString()).limit(200),
    admin.from('relay_templates').select('name').eq('workspace_id', ws).in('name', FOLLOW_UP_TEMPLATES),
    admin.from('relay_messages').select('conversation_id, template_name').in('conversation_id', ids).eq('direction', 'out')
      .in('template_name', [...FOLLOW_UP_TEMPLATES, ...Object.values(SAME_AS).flat()]).neq('status', 'failed').gte('created_at', new Date(now - ALREADY_SENT_MS).toISOString()).limit(500),
    admin.from('relay_messages').select('conversation_id, body').in('conversation_id', ids).eq('direction', 'in')
      .gte('created_at', oldestSince).not('body', 'is', null).limit(1000),
    admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', TALENT_FIELDS_KEY).maybeSingle(),
    // A CV or a LinkedIn link in the chat: they are not asked for it again.
    admin.from('relay_messages').select('conversation_id').in('conversation_id', ids).eq('direction', 'in')
      .or('media_type.eq.document,body.ilike.%linkedin.com/%').limit(1000),
  ]);
  if (docRes.error || sentRes.error) return;                                       // cannot tell what they had: ask nobody twice
  const sentProfile = new Set(((docRes.data || []) as { conversation_id: string }[]).map((m) => m.conversation_id));
  const convById = new Map(((convRes.data || []) as ConvRow[]).map((c) => [c.id, c]));
  // The WhatsApp Channel invite is not a follow-up, so it does not cost them a day of the chase.
  const recentlyAutomated = new Set(((autoRes.data || []) as { conversation_id: string; body: string | null }[]).filter((m) => !/official WhatsApp Channel/i.test(m.body || '')).map((m) => m.conversation_id));
  const ready = new Set(((tplRes.data || []) as { name: string }[]).map((t) => t.name));
  const alreadySent = new Set(((sentRes.data || []) as { conversation_id: string; template_name: string }[]).map((m) => `${m.conversation_id}|${m.template_name}`));
  const said = (saidRes.data || []) as { conversation_id: string; body: string }[];
  let fields: Record<string, string> = {};
  try {
    const raw = (fieldsRes.data as { value: unknown } | null)?.value;
    fields = (typeof raw === 'string' ? JSON.parse(raw) : raw || {}) as Record<string, string>;
  } catch { fields = {}; }

  for (const [id, f] of due) {
    if (!ctx.hasTime()) return;
    const at = new Date(now).toISOString();
    const conv = convById.get(id);
    const end = async (why: string, noChase = false) => {
      delete idx.followUps[id];
      chased[id] = at;
      const s = await loadState(admin, ws, id);
      if (noChase && !s.noChase) s.noChase = { at, why };
      record(idx, s, { conversationId: id, name: f.name, kind: 'follow-ups ended', note: why }, at);
      await saveState(durable, ws, id, s);
    };
    if (!conv) { delete idx.followUps[id]; continue; }
    f.checkedAt = at;                                                              // cannot go now: the others get their turn first

    const [state, leadRes, suppRes, meetings] = await Promise.all([
      loadState(admin, ws, id),
      conv.lead_id ? admin.from('leads').select('id, full_name, stage, visa_type, eligibility, email, source, retired_at, industry, tags, created_by, profile_received, cv_path').eq('id', conv.lead_id).maybeSingle() : Promise.resolve({ data: null }),
      admin.from('relay_suppressions').select('id').eq('workspace_id', ws).eq('phone_e164', conv.phone_e164).limit(1),
      meetingsFor(admin, ws, { leadId: conv.lead_id, phoneE164: conv.phone_e164, email: null }),
    ]);
    const lead = leadRes.data as (LeadFacts & { retired_at?: string | null; industry?: string | null; created_by?: string | null; profile_received?: boolean | null; cv_path?: string | null }) | null;
    // Steps they already got (from the team or earlier) are not repeated, and nobody whose CV or
    // LinkedIn we have, or whom the team added by hand, is asked for one.
    const noAsk = !lead || isManualLead(lead) || !!lead.profile_received || !!lead.cv_path || sentProfile.has(id);
    const had = (t: string) => [t, ...(SAME_AS[t] || [])].some((x) => alreadySent.has(`${id}|${x}`));
    while (f.step < FOLLOW_UP_TEMPLATES.length && (had(FOLLOW_UP_TEMPLATES[f.step]) || (noAsk && asksForCv(FOLLOW_UP_TEMPLATES[f.step])))) f.step += 1;
    if (f.step >= FOLLOW_UP_TEMPLATES.length) { await end('The call-booking follow-ups are finished.'); continue; }
    const template = FOLLOW_UP_TEMPLATES[f.step];
    if (state.noChase) { await end(`They said no to the call: ${state.noChase.why}`); continue; }
    if (state.status === 'off') { await end('A teammate switched the assistant off in this chat.'); continue; }
    if (state.status !== 'active' || state.plan) continue;                         // a human has it, or a reply is mid-flight
    if ((suppRes.data || []).length) { await end('They said STOP.'); continue; }
    if ((lead?.tags || []).includes('australia')) { await end('An Australia lead: the GTV call-booking follow-ups are not for them.'); continue; }
    if (lead && (CLOSED_STAGES.has((lead.stage || '').toLowerCase()) || lead.retired_at)) { await end(`Their stage is now ${lead.stage || 'closed'}.`); continue; }
    if (lead && lead.eligibility && !['eligible', 'highly_eligible'].includes(lead.eligibility)) { await end(`Their eligibility is now ${lead.eligibility}.`); continue; }
    const no = said.find((m) => m.conversation_id === id && NO_CHASE_RE.test(m.body || ''));
    if (no) { await end(`They said "${(no.body || '').slice(0, 80)}", so no more call follow-ups.`, true); continue; }
    const booked = meetings.find((m) => ['upcoming', 'completed'].includes(m.status) && ms(m.created_at) >= ms(f.since) - 3_600_000)
      || meetings.find((m) => m.status === 'upcoming');
    if (booked) {
      delete idx.followUps[id];
      chased[id] = at;
      state.meetingStart = booked.starts_at; state.meetingSeenAt = at;
      record(idx, state, { conversationId: id, name: f.name, kind: 'booked', note: `They booked a call for ${describeSlot(booked.starts_at, conv.phone_e164)}.` }, at);
      await saveState(durable, ws, id, state);
      continue;
    }
    if (!ready.has(template)) continue;                                            // not approved and synced yet: wait for it
    // The clock runs from the last message either way: a live conversation is never interrupted.
    const quietSince = Math.max(ms(f.since), ms(f.lastAt), ms(conv.last_message_at));
    if (now - quietSince < gap(f.step)) continue;
    if (heldByEcosystem(eco.get(id), now) || recentlyAutomated.has(id)) continue;
    // They already gave a time and it never became a call: do not ask "please share a time" again.
    if (now - ms(conv.last_inbound_at) < TIME_GIVEN_MS) {
      const { data: tail } = await admin.from('relay_messages').select('id, direction, body, template_values, created_at')
        .eq('conversation_id', id).eq('is_internal', false).order('created_at', { ascending: false }).limit(12);
      const rows = (tail || []) as { id: string; direction: string; body: string | null; template_values: { ai?: boolean } | null; created_at: string }[];
      const at0 = rows.findIndex((m) => m.direction === 'in');
      const theirs = rows[at0];
      if (theirs && givesClockTime(theirs.body) && !/filled (in|out) your form/i.test(theirs.body || '') && !rows.slice(0, at0).some((m) => m.template_values?.ai === true)) {
        if (state.timeAlerted !== theirs.id) {
          state.timeAlerted = theirs.id;
          await alertTeam(run, conv, state, f.name, `${f.name} gave a time for the call ("${(theirs.body || '').slice(0, 60)}") and nothing is booked. Please book it.`, 'The follow-up message was held back.');
          await saveState(durable, ws, id, state);
        }
        continue;
      }
    }

    const field = fields[conv.lead_id || ''] || (lead?.industry === 'research' ? 'research' : 'technology');
    const r = await sendTemplateToLead(admin, {
      workspaceId: ws, conversationId: id, phoneE164: conv.phone_e164,
      templateName: template, language: 'en',
      lead: { full_name: lead?.full_name ?? null, visa_type: lead?.visa_type ?? null },
      values: FIELD_TEMPLATES.has(template) ? [firstNameOf(lead?.full_name), field] : undefined,
    }, ctx);
    // One message a run, sent or refused. The next slot counts from this one's slot (not from
    // this run), so a run each minute still keeps the pace; time missed is never made up in a burst.
    idx.followSent.nextAt = new Date(Math.max(ms(idx.followSent.nextAt) + FOLLOW_UP_PACE_MS, now + 45_000)).toISOString();
    if (r.timedOut) return;
    if (r.ok) {
      f.step += 1; f.lastAt = at; f.fails = 0;
      idx.followSent.n += 1;
      report.followUps++;
      record(idx, state, { conversationId: id, name: f.name, kind: 'follow-up', note: `Call-booking follow-up sent (${template}, ${f.step} of ${FOLLOW_UP_TEMPLATES.length}).` }, at);
      await saveState(durable, ws, id, state);
      if (f.step >= FOLLOW_UP_TEMPLATES.length) { delete idx.followUps[id]; chased[id] = at; }
    } else {
      f.fails = (f.fails || 0) + 1; f.lastAt = at;
      if (f.fails >= 2) await end(`The follow-up could not be sent (${r.error || 'unknown'}).`);
    }
    return;
  }
}
