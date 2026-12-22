// =============================================================================
// THE NO-REPLY CHASE (T2 → T3 → T4) — who gets which follow-up on this run.
// -----------------------------------------------------------------------------
// Pure: data in, decisions out, no I/O — exactly like the T1 planner, and for
// the same reason: every rule here can be tested without a database, and the
// tick stays down to a handful of batched reads.
//
// THE SHAPE OF THE CHASE (Shailen, 17 Oct 2026):
//
//   T1 + 1 day  → T2        only if T1 went out and they never answered
//   T1 + 3 days → T3        only after T2, still no answer
//   T1 + 7 days → T4        only after T3, still no answer
//
// There is NO stored queue. Every run recomputes who is due from live data, so
// a stale plan cannot exist: the moment someone replies, or the team writes to
// them, or a human changes their stage, the next run simply no longer sees
// them. The final word is always the data as it stands minutes before sending.
//
// WHO IS IN: a lead whose T1 the AUTOMATION sent successfully
//   * on/after the chase was switched on (activated_at), or
//   * before it, only if Shailen put the phone on the explicit backfill list
//     (the "eligible + willing to pay" non-repliers he picked by hand).
//   Nobody else from the past is ever swept in.
//
// WHO IS OUT, permanently (a settle row records the reason, so the run report
// says it once and the person is never re-examined):
//   * they replied after T1 — the chase's entire premise is gone
//   * the team messaged them by hand after the chase started — a human owns
//     that conversation now
//   * their stage says a human decided: hot / won / junk / lost / retired
//   * they opted out (STOP)
//   * their T1 never actually reached WhatsApp (the message row failed) — a
//     "gentle reminder" about a message they never received reads as a robot
//   * Meta refused them three times under the healthy-ecosystem rule
//
// WHO WAITS (no settle row; re-examined next run):
//   * not due yet, or inside a healthy-ecosystem pause (4 then 10 days)
//   * outside sending hours — the route holds the whole pass, 10:00–19:00 IST
//
// THE GAP IS ALWAYS KEPT FROM THE LAST MESSAGE (Shailen, 24 Oct 2026). Each
// step waits its full intended gap after the step before it actually went:
//   T2 ≥ 1 day after T1 · T3 ≥ 2 days after T2 · T4 ≥ 4 days after T3
// — the same spacing as day 1 / 3 / 7, however late the previous step was
// (caps, Meta pauses, downtime). Before this, only 20 hours were kept, so a T2
// sent late was followed by T3 the next day. A backlog must stretch, never bunch.
// =============================================================================

import { isIfvLead } from './first-message';

export const CHASE_KEYS = ['no_reply_t2', 'no_reply_t3', 'no_reply_t4'] as const;
export type ChaseKey = (typeof CHASE_KEYS)[number];
/**
 * T1 REDELIVERY. When Meta refuses the T1 itself under the healthy-ecosystem
 * cap (131049 — "this message was not delivered to maintain healthy ecosystem
 * engagement"), the person never saw ANY message, so a "gentle reminder" (T2)
 * would be nonsense. Instead T1 itself is sent again, on Shailen's own
 * three-strike clock: after the 4-day pause, then after the 10-day pause, and
 * after a third refusal never again. Only once a T1 is actually delivered does
 * the T2→T4 chain start counting — anchored on the DELIVERED attempt.
 */
export const T1R_KEY = 'no_reply_t1r' as const;
export type AnyChaseKey = ChaseKey | typeof T1R_KEY | AusChaseKey;
/** How close a failed message must be to an attempt to count as that attempt failing. */
export const FAIL_MATCH_MS = 30 * 60_000;

const DAY = 86_400_000;
/** Due this long after T1 (shifted later by sending hours and pauses, never earlier). */
export const CHASE_OFFSET_MS: Record<ChaseKey, number> = {
  no_reply_t2: 1 * DAY,
  no_reply_t3: 3 * DAY,
  no_reply_t4: 7 * DAY,
};
/** The step before each step; T2's is the T1 rule itself. */
export const CHASE_PREREQ: Record<ChaseKey, string> = {
  no_reply_t2: 'new_lead_first',
  no_reply_t3: 'no_reply_t2',
  no_reply_t4: 'no_reply_t3',
};
/** The full gap each step keeps after the PREVIOUS message actually went. */
export const STEP_GAP_MS: Record<ChaseKey, number> = {
  no_reply_t2: CHASE_OFFSET_MS.no_reply_t2,                                   // 1 day after T1
  no_reply_t3: CHASE_OFFSET_MS.no_reply_t3 - CHASE_OFFSET_MS.no_reply_t2,     // 2 days after T2
  no_reply_t4: CHASE_OFFSET_MS.no_reply_t4 - CHASE_OFFSET_MS.no_reply_t3,     // 4 days after T3
};
// ---- TRACKS (Shailen, 16 Dec 2026) -----------------------------------------
// The same engine now runs two chases. GTV: T1 → T2 → T3 → T4, exactly as
// before (the default everywhere, so nothing about it changed). AUSTRALIA:
// a1 (the Australia T1) → a2 → a3 → a4 on the same days, with every stop rule
// of the GTV chase, minus the T1 redelivery: an a1 Meta refused is not chased.
export const AUS_CHASE_KEYS = ['aus_a2', 'aus_a3', 'aus_a4'] as const;
export type AusChaseKey = (typeof AUS_CHASE_KEYS)[number];
export interface ChaseTrack {
  name: 'gtv' | 'aus';
  /** The first-message rule whose successful sends are the entry tickets. */
  t1Key: string;
  steps: readonly AnyChaseKey[];
  offsets: Partial<Record<AnyChaseKey, number>>;
  gaps: Partial<Record<AnyChaseKey, number>>;
  /** The T1 redelivery step, or null when a refused first message is simply not chased. */
  t1rKey: typeof T1R_KEY | null;
  /** The hand-picked backfill list in relay_settings, or null for none. */
  backfillKey: string | null;
  /**
   * AUSTRALIA (22 Dec 2026): someone who wrote first gets the assistant's reply instead of
   * a1. That reply asks for the CV just like a1 does, so if they never write again they
   * get a2 → a4 like everyone else. The skip row with this reason is their entry ticket.
   */
  answeredReason?: string;
  /** Step → template: the same template sent by hand counts as that step done. */
  handSent?: Partial<Record<AnyChaseKey, string>>;
}

export const AUS_ANSWERED = 'stopped — they wrote to us; the assistant answers Australia chats';

/** T1s older than this are no longer scanned (the chase is long over for them). */
export const CHASE_HORIZON_DAYS = 30;
/** Attempts per step: the first try plus two retries, then the chain ends. */
export const CHASE_MAX_ATTEMPTS = 3;
/** Wait after attempt N (1-based) before attempt N+1. */
export const CHASE_RETRY_BACKOFF_MS = [0, 30 * 60_000, 4 * 3_600_000];

export const GTV_TRACK: ChaseTrack = {
  name: 'gtv', t1Key: 'new_lead_first', steps: CHASE_KEYS, offsets: CHASE_OFFSET_MS, gaps: STEP_GAP_MS,
  t1rKey: T1R_KEY, backfillKey: 'no_reply_chase_backfill',
};
export const AUS_TRACK: ChaseTrack = {
  name: 'aus', t1Key: 'new_lead_first_aus', steps: AUS_CHASE_KEYS,
  offsets: { aus_a2: 1 * DAY, aus_a3: 3 * DAY, aus_a4: 7 * DAY },
  gaps: { aus_a2: 1 * DAY, aus_a3: 2 * DAY, aus_a4: 4 * DAY },
  t1rKey: null, backfillKey: null,
  answeredReason: AUS_ANSWERED, handSent: { aus_a2: 'a2', aus_a3: 'a3', aus_a4: 'a4' },
};
/** Every rule key a track reads. */
export const trackKeys = (t: ChaseTrack): string[] => [...t.steps, ...(t.t1rKey ? [t.t1rKey] : [])];

// Settle reasons — written once to relay_automation_sent, shown in reports.
export const SETTLE = {
  replied: 'stopped — they replied after T1',
  team: 'stopped — the team messaged them by hand',
  stage: (s: string) => `stopped — a human set their stage to ${s}`,
  spotlight: 'stopped — starred Spotlight: the Hot & Spotlight nurture looks after them now',
  optedOut: 'stopped — opted out (STOP)',
  ifv: 'stopped — IFV lead: the GTV T1 is never sent to IFV leads',
  australia: 'stopped — Australia lead: the GTV chase is never sent to Australia leads',
  manual: 'stopped — added by hand: no CV request',
  t1Failed: (code: string) => `stopped — T1 was never delivered (Meta error ${code}), nothing to follow up`,
  ecosystem: 'stopped — refused by Meta 3 times, after a 4-day and a 10-day pause',
} as const;

/** Lead stages that mean a human has decided — the chase stays out. */
const HUMAN_STAGES = new Set(['hot', 'won', 'junk', 'lost', 'retired']);

export interface T1Done {
  leadId: string | null;
  phoneE164: string;
  sentAtMs: number;
}

export interface ChaseHistRow {
  id: string;
  automation_key: string;
  lead_id: string | null;
  phone_e164: string;
  ok: boolean;
  attempts: number | null;
  sent_at: string;
  error: string | null;
}

/** Everything the planner needs to know about one person, keyed by phone. */
export interface PersonFacts {
  conversationId: string | null;
  lastInboundMs: number | null;
  /** Latest team-sent (human) outbound at/after the chase activation. */
  lastTeamOutMs: number | null;
  /** Every FAILED automated outbound in this conversation, with Meta's code. */
  failTimes: { atMs: number; code: string | null }[];
  stage: string | null;
  /** Starred Spotlight (lead flag or chat star): the HS nurture owns them. */
  spotlight?: boolean;
  name: string | null;
  visaType: string | null;
  /** Australia campaign lead: the GTV chase is never sent to them (Shailen, 14 Dec 2026). */
  australia?: boolean;
  /** Added by hand in the CRM: every step here asks for a CV, so none goes (Shailen, 22 Dec 2026). */
  manual?: boolean;
  suppressed: boolean;
  ecosystem: { stopped: boolean; pausedUntil: string | null } | null;
}

export interface ChaseJob {
  key: AnyChaseKey;
  phoneE164: string;
  leadId: string | null;
  conversationId: string | null;
  name: string | null;
  visaType: string | null;
  /** The earlier failed attempt this job retries, if it is a retry. */
  prior: ChaseHistRow | null;
  dueMs: number;
}

export interface ChaseSettle {
  key: AnyChaseKey;
  phoneE164: string;
  leadId: string | null;
  reason: string;
}

export interface ChasePlanInput {
  now: number;
  /** When the chase was switched on. Nothing anchors earlier than this. */
  activatedAtMs: number;
  /** Successful T1s, the chase's entry ticket. */
  t1Done: T1Done[];
  /** Every chase row ever written (all three keys). */
  history: ChaseHistRow[];
  facts: Map<string, PersonFacts>;
  /** Pre-activation T1 phones Shailen explicitly chose to chase. */
  backfillPhones: Set<string>;
  /** Which steps are switched on; a step off = the chain pauses there. */
  enabledKeys: Set<string>;
  /** Which chase (default GTV T2–T4). */
  track?: ChaseTrack;
}

export interface ChaseUpcoming {
  key: AnyChaseKey;
  phoneE164: string;
  leadId: string | null;
  name: string | null;
  /** When this step becomes due (before sending hours are applied). */
  dueMs: number;
  /** Why it is waiting: not due yet, an ecosystem pause, or the step is off. */
  wait: 'time' | 'ecosystem' | 'off';
}

export interface ChasePlan {
  jobs: ChaseJob[];
  settles: ChaseSettle[];
  skipped: string[];
  /**
   * DISPLAY ONLY — who is next for each step and when. Never read by the
   * sender: jobs and settles are decided exactly as before, this list is just
   * the planner saying out loud what it is waiting for.
   */
  upcoming: ChaseUpcoming[];
}

export function chaseRetryDue(row: Pick<ChaseHistRow, 'attempts' | 'sent_at'>, now: number): boolean {
  const attempts = Math.max(1, row.attempts ?? 1);
  const wait = CHASE_RETRY_BACKOFF_MS[Math.min(attempts, CHASE_RETRY_BACKOFF_MS.length) - 1] ?? 0;
  return now - new Date(row.sent_at).getTime() >= wait;
}

/**
 * WHO NEEDS LOOKING AT ON THIS RUN — decided from the chase's own records
 * alone, before any per-person facts are fetched.
 *
 * On 22 Oct 2026 the chase was switched on and sent NOTHING: fetching facts for
 * all ~900 people in the window, one query after another, took 7–9 s — longer
 * than a run may spend before it stops starting sends. The loader now runs its
 * queries in parallel (≈2 s for everyone), and this filter drops the people
 * whose chase is already OVER by its own records: a step marked stopped, a step
 * out of attempts, or T4 delivered. The planner can never produce a send for
 * them, so leaving them out cannot change who gets a message — a property the
 * tests check across thousands of random cases.
 *
 * Deliberately NOT a "due by the clock" filter: a T1 retry can fall due on a
 * Meta pause that started before the latest attempt, which timestamps alone
 * cannot see. When in doubt, include.
 */
export function chaseCandidates(input: {
  now: number; activatedAtMs: number; t1Done: T1Done[]; history: ChaseHistRow[]; backfillPhones: Set<string>; track?: ChaseTrack;
}): Set<string> {
  const { now, activatedAtMs, t1Done, history, backfillPhones } = input;
  const track = input.track ?? GTV_TRACK;
  const lastStep = track.steps[track.steps.length - 1];
  const hist = new Map<string, ChaseHistRow>();
  for (const h of history) hist.set(`${h.automation_key}:${h.phone_e164}`, h);
  const horizonMs = now - CHASE_HORIZON_DAYS * DAY;
  const over = (r: ChaseHistRow | null) =>
    !!r && !r.ok && ((r.error || '').startsWith('stopped') || (r.attempts ?? 1) >= CHASE_MAX_ATTEMPTS);
  const out = new Set<string>();

  for (const t1 of t1Done) {
    if (!t1.phoneE164 || out.has(t1.phoneE164)) continue;
    const isBackfill = t1.sentAtMs < activatedAtMs;
    if (isBackfill && !backfillPhones.has(t1.phoneE164)) continue;
    if (t1.sentAtMs < horizonMs && !isBackfill) continue;

    if (track.t1rKey && over(hist.get(`${track.t1rKey}:${t1.phoneE164}`) || null)) continue;     // T1 can never arrive
    let finished = false;
    for (const key of track.steps) {
      const row = hist.get(`${key}:${t1.phoneE164}`) || null;
      if (row?.ok) { if (key === lastStep) finished = true; continue; } // done → next step
      if (over(row)) finished = true;                                        // chase ended here
      break;
    }
    if (!finished) out.add(t1.phoneE164);
  }
  return out;
}

export function planChase(input: ChasePlanInput): ChasePlan {
  const { now, activatedAtMs, t1Done, history, facts, backfillPhones, enabledKeys } = input;
  const track = input.track ?? GTV_TRACK;
  const gtv = track.name === 'gtv';
  const jobs: ChaseJob[] = [];
  const settles: ChaseSettle[] = [];
  const skipped: string[] = [];
  const upcoming: ChaseUpcoming[] = [];

  // One row per person per step (the unique indexes guarantee it in the DB).
  const hist = new Map<string, ChaseHistRow>();
  for (const h of history) hist.set(`${h.automation_key}:${h.phone_e164}`, h);

  const horizonMs = now - CHASE_HORIZON_DAYS * DAY;
  const seen = new Set<string>();

  for (const t1 of t1Done) {
    if (!t1.phoneE164 || seen.has(t1.phoneE164)) continue;
    seen.add(t1.phoneE164);

    // In: T1 after activation, or hand-picked backfill. Everyone else: not ours.
    const isBackfill = t1.sentAtMs < activatedAtMs;
    if (isBackfill && !backfillPhones.has(t1.phoneE164)) continue;
    if (t1.sentAtMs < horizonMs && !isBackfill) continue;

    const f = facts.get(t1.phoneE164);
    if (!f) continue; // facts not loaded for this person on this run — next run

    // ---- the universal stop checks — they apply BEFORE any send, including a
    // T1 redelivery: a person who replied, or whom a human took over, gets
    // nothing automated, full stop.
    const settle = (key: AnyChaseKey, reason: string) =>
      settles.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, reason });
    const failNear = (atMs: number) => f.failTimes.find((x) => Math.abs(x.atMs - atMs) <= FAIL_MATCH_MS) || null;

    // ---- DID T1 ACTUALLY ARRIVE? ------------------------------------------
    // Interakt accepting the send is not delivery: Meta can refuse minutes
    // later (the webhook stamps the message row failed). The chase must never
    // "remind" someone about a message they never received.
    const t1r = track.t1rKey ? hist.get(`${track.t1rKey}:${t1.phoneE164}`) || null : null;
    const lastAttemptMs = t1r?.ok ? new Date(t1r.sent_at).getTime() : t1.sentAtMs;
    const lastAttemptFail = failNear(lastAttemptMs);
    let deliveredMs: number | null = null;
    if (!lastAttemptFail) {
      deliveredMs = lastAttemptMs;              // accepted and never refused → it arrived
    } else if (!track.t1rKey) {
      // Australia: a first message Meta refused is not chased (no redelivery step).
      settle(track.steps[0], SETTLE.t1Failed(lastAttemptFail.code || 'unknown'));
      continue;
    } else {
      // The latest T1 attempt was refused. Redeliver — or stop — by the rules.
      const key = T1R_KEY;
      if (f.lastInboundMs !== null && f.lastInboundMs > t1.sentAtMs) { settle(key, SETTLE.replied); continue; }
      if (f.lastTeamOutMs !== null && f.lastTeamOutMs > Math.max(t1.sentAtMs, activatedAtMs)) { settle(key, SETTLE.team); continue; }
      if (f.stage && HUMAN_STAGES.has(f.stage)) { settle(key, SETTLE.stage(f.stage)); continue; }
      if (f.spotlight) { settle(key, SETTLE.spotlight); continue; }
      if (f.suppressed) { settle(key, SETTLE.optedOut); continue; }
      if (f.manual) { settle(key, SETTLE.manual); continue; }
      if (isIfvLead(f.visaType)) { settle(key, SETTLE.ifv); continue; }
      if (f.australia) { settle(key, SETTLE.australia); continue; }
      if (lastAttemptFail.code !== '131049') {
        // Undeliverable number, experiment group, etc. — trying again cannot
        // help; the chat shows the red failure for the team to act on.
        settle(key, SETTLE.t1Failed(lastAttemptFail.code || 'unknown')); continue;
      }
      if (f.ecosystem?.stopped) { settle(key, SETTLE.ecosystem); continue; }
      if (f.ecosystem?.pausedUntil && new Date(f.ecosystem.pausedUntil).getTime() > now) {
        skipped.push(`${f.name || t1.phoneE164}: T1 redelivery waits — ecosystem pause until ${f.ecosystem.pausedUntil.slice(0, 10)}`);
        upcoming.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, name: f.name, dueMs: new Date(f.ecosystem.pausedUntil).getTime(), wait: 'ecosystem' });
        continue;
      }
      if (!enabledKeys.has(key)) {                                  // step off — wait
        upcoming.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, name: f.name, dueMs: now, wait: 'off' });
        continue;
      }
      if (t1r && !t1r.ok && (t1r.attempts ?? 1) >= CHASE_MAX_ATTEMPTS) continue;
      if (t1r && !t1r.ok && !chaseRetryDue(t1r, now)) continue;     // in-flight/timeout back-off
      jobs.push({
        key, phoneE164: t1.phoneE164, leadId: t1.leadId, conversationId: f.conversationId,
        name: f.name, visaType: f.visaType, prior: t1r, dueMs: now,
      });
      continue;                                                     // nothing else until T1 lands
    }

    // The clock starts at the DELIVERED T1 — but for the backfill at
    // activation: those people are being picked up late on purpose, not owed
    // three messages at once.
    const anchorMs = Math.max(deliveredMs, activatedAtMs);

    // Walk the chain to the first step that still needs doing.
    let prevSentMs = deliveredMs;
    let chainOk = true;
    for (const key of track.steps) {
      const row = hist.get(`${key}:${t1.phoneE164}`) || null;

      if (row?.ok) { prevSentMs = new Date(row.sent_at).getTime(); continue; }  // done → next step

      // A settle or an exhausted retry ends the chain for good.
      if (row && (row.error || '').startsWith('stopped')) { chainOk = false; break; }
      if (row && (row.attempts ?? 1) >= CHASE_MAX_ATTEMPTS) { chainOk = false; break; }

      // This is the step to do. Is it due?
      const dueMs = Math.max(anchorMs + (track.offsets[key] ?? 0), prevSentMs + (track.gaps[key] ?? 0));
      if (now < dueMs) {                                                        // not yet — wait
        upcoming.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, name: f.name, dueMs, wait: 'time' });
        chainOk = false; break;
      }

      if (!enabledKeys.has(key)) {                                              // step off — chain waits here
        // Only people the stop checks would still let through are "waiting".
        const stopped = (f.lastInboundMs !== null && f.lastInboundMs > t1.sentAtMs)
          || (f.lastTeamOutMs !== null && f.lastTeamOutMs > Math.max(t1.sentAtMs, activatedAtMs))
          || (!!f.stage && HUMAN_STAGES.has(f.stage)) || !!f.spotlight || f.suppressed || !!f.manual || !!f.ecosystem?.stopped || (gtv && !!f.australia);
        if (!stopped) upcoming.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, name: f.name, dueMs, wait: 'off' });
        chainOk = false; break;
      }

      // ---- the stop checks, in the order a human would ask them ------------
      if (f.lastInboundMs !== null && f.lastInboundMs > t1.sentAtMs) {
        settles.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, reason: SETTLE.replied });
        chainOk = false; break;
      }
      if (f.lastTeamOutMs !== null && f.lastTeamOutMs > Math.max(t1.sentAtMs, activatedAtMs)) {
        settles.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, reason: SETTLE.team });
        chainOk = false; break;
      }
      if (f.stage && HUMAN_STAGES.has(f.stage)) {
        settles.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, reason: SETTLE.stage(f.stage) });
        chainOk = false; break;
      }
      // ONE ENGINE PER PERSON. Hot leads already leave the chase via the stage
      // check above; a Spotlight star on a lead still marked Cold must too —
      // otherwise the same person could be in the T-chase AND the HS nurture.
      if (f.spotlight) {
        settles.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, reason: SETTLE.spotlight });
        chainOk = false; break;
      }
      if (f.suppressed) {
        settles.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, reason: SETTLE.optedOut });
        chainOk = false; break;
      }
      if (f.manual) {
        settles.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, reason: SETTLE.manual });
        chainOk = false; break;
      }
      if (gtv && f.australia) {
        settles.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, reason: SETTLE.australia });
        chainOk = false; break;
      }
      if (f.ecosystem?.stopped) {
        settles.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, reason: SETTLE.ecosystem });
        chainOk = false; break;
      }
      if (f.ecosystem?.pausedUntil && new Date(f.ecosystem.pausedUntil).getTime() > now) {
        skipped.push(`${f.name || t1.phoneE164}: ${key} waits — ecosystem pause until ${f.ecosystem.pausedUntil.slice(0, 10)}`);
        upcoming.push({ key, phoneE164: t1.phoneE164, leadId: t1.leadId, name: f.name, dueMs: new Date(f.ecosystem.pausedUntil).getTime(), wait: 'ecosystem' });
        chainOk = false; break;
      }

      // A retry must respect its back-off.
      if (row && !chaseRetryDue(row, now)) { chainOk = false; break; }

      jobs.push({
        key, phoneE164: t1.phoneE164, leadId: t1.leadId, conversationId: f.conversationId,
        name: f.name, visaType: f.visaType, prior: row, dueMs,
      });
      chainOk = false; break;                                                   // one step per person per run
    }
    void chainOk;
  }

  // Longest-waiting first, so a backlog clears oldest-first under the caps.
  jobs.sort((a, b) => a.dueMs - b.dueMs);
  upcoming.sort((a, b) => a.dueMs - b.dueMs);
  return { jobs, settles, skipped, upcoming };
}
