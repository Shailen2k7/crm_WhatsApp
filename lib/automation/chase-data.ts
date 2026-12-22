// =============================================================================
// CHASE DATA — everything the T2→T4 planner needs, read in a few batched trips.
// -----------------------------------------------------------------------------
// One loader, two readers: the tick (which sends) and the Automation screen in
// Settings (which only shows). Because both read the SAME facts through the
// SAME code, what the screen says will happen is what the tick will do.
//
// Phones never go into a URL as raw text here: every lookup is a PostgREST
// `in` filter built by the client library, which encodes the '+' properly.
// (A raw '+91…' in a hand-built query string decodes as a space and silently
// matches nothing — that is how an old backfill re-chased 113 people.)
// =============================================================================
import { isManualLead } from '@/lib/manual-leads';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  CHASE_HORIZON_DAYS, GTV_TRACK, trackKeys, type ChaseTrack,
  type AnyChaseKey, type ChaseHistRow, type PersonFacts, type T1Done,
} from './follow-up';
import { ecosystemStatesByConv } from './ecosystem';
import { chunk, inParallel } from './parallel';

export interface ChaseRules {
  ws: string;
  rules: Record<string, any>[];                       // eslint-disable-line @typescript-eslint/no-explicit-any
  ruleByKey: Map<AnyChaseKey, Record<string, any>>;   // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Steps actually switched on right now. */
  enabledKeys: Set<string>;
  /** The chase anchors at the EARLIEST activation among its steps. */
  activatedAtMs: number;
}

export async function loadChaseRules(admin: SupabaseClient, workspaceId: string | null, now: number, track: ChaseTrack = GTV_TRACK): Promise<ChaseRules | null> {
  let q = admin.from('relay_automations').select('*').in('key', trackKeys(track));
  if (workspaceId) q = q.eq('workspace_id', workspaceId);
  const { data, error } = await q;
  if (error) throw new Error(`chase rules: ${error.message}`);
  const rules = (data || []) as Record<string, any>[];  // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!rules.length) return null;
  return {
    ws: rules[0].workspace_id as string,
    rules,
    ruleByKey: new Map(rules.map((r) => [r.key as AnyChaseKey, r])),
    enabledKeys: new Set<string>(rules.filter((r) => r.enabled).map((r) => r.key as string)),
    activatedAtMs: Math.min(...rules.map((r) => (r.activated_at ? new Date(r.activated_at).getTime() : now))),
  };
}

export interface ChaseFacts {
  backfillPhones: Set<string>;
  t1Rows: Map<string, T1Done>;
  history: ChaseHistRow[];
  facts: Map<string, PersonFacts>;
}

export async function loadChaseFacts(
  admin: SupabaseClient,
  opts: {
    ws: string; now: number; activatedAtMs: number;
    suppressed?: { workspace_id: string; phone_e164: string }[];
    /**
     * Narrows whose facts are fetched, given the cheap data. The tick passes
     * chaseCandidates (only people who could be due); the screen passes
     * nothing (it shows everyone).
     */
    pick?: (cheap: { t1Rows: Map<string, T1Done>; history: ChaseHistRow[]; backfillPhones: Set<string> }) => Set<string>;
    /** Which chase (default GTV T2–T4). */
    track?: ChaseTrack;
  },
): Promise<ChaseFacts> {
  const { ws, now, activatedAtMs } = opts;
  const track = opts.track ?? GTV_TRACK;

  // ---- entry tickets: successful T1s, plus the hand-picked backfill ---------
  const sinceIso = new Date(now - CHASE_HORIZON_DAYS * 86_400_000).toISOString();
  const { data: bfRow } = track.backfillKey
    ? await admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', track.backfillKey).maybeSingle()
    : { data: null as { value: unknown } | null };
  // relay_settings.value is a TEXT column: the list arrives as a JSON string.
  let backfillPhones = new Set<string>();
  try {
    const parsed = typeof bfRow?.value === 'string' ? JSON.parse(bfRow.value) : bfRow?.value;
    if (Array.isArray(parsed)) backfillPhones = new Set(parsed.filter((x): x is string => typeof x === 'string'));
  } catch { /* unreadable list = empty list; the chase then covers new leads only */ }

  const t1Cols = 'lead_id, phone_e164, sent_at, ok';
  const [recentT1, ...bfParts] = await Promise.all([
    admin.from('relay_automation_sent').select(t1Cols)
      .eq('workspace_id', ws).eq('automation_key', track.t1Key).eq('ok', true)
      .gte('sent_at', sinceIso).limit(5000),               // a month of leads: ~750 today
    ...chunk([...backfillPhones], 100).map((ps) => admin.from('relay_automation_sent').select(t1Cols)
      .eq('workspace_id', ws).eq('automation_key', track.t1Key).eq('ok', true).in('phone_e164', ps)),
  ]);
  if (recentT1.error) throw new Error(`chase t1: ${recentT1.error.message}`);
  const t1Rows = new Map<string, T1Done>();
  for (const part of [recentT1, ...bfParts]) {
    for (const r of (part.data || []) as { lead_id: string | null; phone_e164: string; sent_at: string }[]) {
      if (!t1Rows.has(r.phone_e164)) t1Rows.set(r.phone_e164, { leadId: r.lead_id, phoneE164: r.phone_e164, sentAtMs: new Date(r.sent_at).getTime() });
    }
  }

  // Australia: people the assistant answered instead of a1 (see ChaseTrack.answeredReason).
  const answered = new Set<string>();
  if (track.answeredReason) {
    const { data, error } = await admin.from('relay_automation_sent').select('lead_id, phone_e164, sent_at')
      .eq('workspace_id', ws).eq('automation_key', track.t1Key).eq('ok', false).eq('error', track.answeredReason)
      .gte('sent_at', sinceIso).limit(2000);
    if (error) throw new Error(`chase answered: ${error.message}`);
    for (const r of (data || []) as { lead_id: string | null; phone_e164: string; sent_at: string }[]) {
      if (t1Rows.has(r.phone_e164)) continue;
      t1Rows.set(r.phone_e164, { leadId: r.lead_id, phoneE164: r.phone_e164, sentAtMs: new Date(r.sent_at).getTime() });
      answered.add(r.phone_e164);
    }
  }

  // ---- the chase rows of THESE people only (at most 4 each) --------------------
  // Bounded by who is in the window (≈ a month of leads + the backfill), never
  // by all-time history: until 24 Oct 2026 this read every chase row ever,
  // capped at 5,000 — a ceiling roughly six weeks away at the current pace.
  const histParts = await Promise.all(chunk([...t1Rows.keys()], 100).map((ps) =>
    admin.from('relay_automation_sent')
      .select('id, automation_key, lead_id, phone_e164, ok, attempts, sent_at, error')
      .eq('workspace_id', ws).in('automation_key', trackKeys(track)).in('phone_e164', ps).limit(1000)));
  const history: ChaseHistRow[] = [];
  for (const part of histParts) {
    if (part.error) throw new Error(`chase history: ${part.error.message}`);
    history.push(...((part.data || []) as ChaseHistRow[]));
  }

  const facts = new Map<string, PersonFacts>();
  if (!t1Rows.size) return { backfillPhones, t1Rows, history, facts };

  // ---- the facts, batched — only for the people that matter -------------------
  const wanted = opts.pick ? opts.pick({ t1Rows, history, backfillPhones }) : null;
  const phones = [...t1Rows.keys()].filter((p) => !wanted || wanted.has(p));
  if (!phones.length) return { backfillPhones, t1Rows, history, facts };
  type Conv = { id: string; phone_e164: string; last_inbound_at: string | null; lead_id: string | null; spotlight?: boolean | null };
  const phoneSet = new Set(phones);
  const wantedLeadIds = [...t1Rows.values()].filter((t) => phoneSet.has(t.phoneE164)).map((t) => t.leadId).filter(Boolean) as string[];
  const [byPhoneParts, byLeadParts] = await Promise.all([
    inParallel(chunk(phones, 100), async (ps) => {
      const { data, error } = await admin.from('relay_conversations')
        .select('id, phone_e164, last_inbound_at, lead_id, spotlight').eq('workspace_id', ws).in('phone_e164', ps);
      if (error) throw new Error(`chase convs: ${error.message}`);
      return (data || []) as Conv[];
    }),
    // ONE PERSON, TWO NUMBERS. A lead can chat from a number other than the
    // one the CRM holds (the ad form's). The webhook links that chat to the
    // lead, and here BOTH conversations count as the same person: a reply, a
    // team message or a STOP on either number stops the chase for them.
    inParallel(chunk(wantedLeadIds, 100), async (ids) => {
      const { data, error } = await admin.from('relay_conversations')
        .select('id, phone_e164, last_inbound_at, lead_id, spotlight').eq('workspace_id', ws).in('lead_id', ids);
      if (error) throw new Error(`chase linked convs: ${error.message}`);
      return (data || []) as Conv[];
    }),
  ]);
  const convs: Conv[] = byPhoneParts.flat();
  const seenConv = new Set(convs.map((c) => c.id));
  const convsByLead = new Map<string, Conv[]>();
  for (const c of byLeadParts.flat()) {
    if (!c.lead_id) continue;
    if (!convsByLead.has(c.lead_id)) convsByLead.set(c.lead_id, []);
    convsByLead.get(c.lead_id)!.push(c);
    if (!seenConv.has(c.id)) { seenConv.add(c.id); convs.push(c); }
  }
  const convByPhone = new Map(convs.map((c) => [c.phone_e164, c]));
  const convIds = convs.map((c) => c.id);
  const phoneByConv = new Map(convs.map((c) => [c.id, c.phone_e164]));

  // Team (human) outbound since activation, and failed automated sends — both
  // in the same chunked sweep over the conversations.
  const lastTeamOut = new Map<string, number>();
  const autoFails = new Map<string, { atMs: number; code: string | null }[]>();
  const activatedIso = new Date(activatedAtMs).toISOString();
  const stepOf = new Map(Object.entries(track.handSent ?? {}).map(([k, t]) => [t as string, k as AnyChaseKey]));
  const handDone = new Map<string, Map<AnyChaseKey, string>>();   // phone → step → when it went by hand
  const spoken = new Set<string>();                               // chats where our reply really went out
  await inParallel(chunk(convIds, 100), async (ids) => {
    const [team, fails] = await Promise.all([
      admin.from('relay_messages').select('conversation_id, created_at, template_name, template_values')
        .in('conversation_id', ids).eq('direction', 'out').eq('is_internal', false)
        .not('sent_by', 'is', null).neq('status', 'failed').gte('created_at', activatedIso).limit(2000),
      admin.from('relay_messages').select('conversation_id, created_at, error_code')
        .in('conversation_id', ids).eq('direction', 'out').is('sent_by', null)
        .eq('status', 'failed').limit(2000),
    ]);
    if (team.error) throw new Error(`chase team: ${team.error.message}`);
    if (fails.error) throw new Error(`chase fails: ${fails.error.message}`);
    for (const m of (team.data || []) as { conversation_id: string; created_at: string; template_name: string | null; template_values: { ai?: boolean } | null }[]) {
      const p = phoneByConv.get(m.conversation_id); if (!p) continue;
      if (track.answeredReason) {
        // Australia only: the assistant's own reply is not the team taking over, and
        // a2, a3 or a4 sent by hand is that step done, so the next one keeps its gap.
        spoken.add(p);
        if (m.template_values?.ai === true && !m.template_name) continue;
        const step = m.template_name ? stepOf.get(m.template_name) : undefined;
        if (step) {
          if (!handDone.has(p)) handDone.set(p, new Map());
          const was = handDone.get(p)!.get(step);
          if (!was || was < m.created_at) handDone.get(p)!.set(step, m.created_at);
          continue;
        }
      }
      lastTeamOut.set(p, Math.max(lastTeamOut.get(p) ?? 0, new Date(m.created_at).getTime()));
    }
    for (const m of (fails.data || []) as { conversation_id: string; created_at: string; error_code: string | null }[]) {
      const p = phoneByConv.get(m.conversation_id); if (!p) continue;
      if (!autoFails.has(p)) autoFails.set(p, []);
      autoFails.get(p)!.push({ atMs: new Date(m.created_at).getTime(), code: m.error_code });
    }
  });

  const leadIds = wantedLeadIds;
  const leadInfo = new Map<string, { full_name: string | null; visa_type: string | null; stage: string | null; is_spotlight: boolean | null; tags: string[] | null; created_by: string | null }>();
  type LeadRow = { id: string; full_name: string | null; visa_type: string | null; stage: string | null; is_spotlight: boolean | null; tags: string[] | null; created_by: string | null };
  const [eco] = await Promise.all([
    ecosystemStatesByConv(admin, convIds, now),
    inParallel(chunk(leadIds, 100), async (ids) => {
      const { data, error } = await admin.from('leads').select('id, full_name, visa_type, stage, is_spotlight, tags, created_by').in('id', ids);
      if (error) throw new Error(`chase leads: ${error.message}`);
      for (const l of (data || []) as LeadRow[]) leadInfo.set(l.id, l);
    }),
  ]);

  let suppressed = opts.suppressed;
  if (!suppressed) {
    const { data } = await admin.from('relay_suppressions').select('workspace_id, phone_e164').eq('workspace_id', ws);
    suppressed = (data || []) as { workspace_id: string; phone_e164: string }[];
  }
  const suppressedSet = new Set(suppressed.filter((x) => x.workspace_id === ws).map((x) => x.phone_e164));

  for (const [phone, steps] of handDone) {
    for (const [key, at] of steps) {
      if (history.some((h) => h.phone_e164 === phone && h.automation_key === key)) continue;   // the chase's own record wins
      history.push({ id: `hand:${phone}:${key}`, automation_key: key, lead_id: null, phone_e164: phone, ok: true, attempts: 1, sent_at: at, error: null });
    }
  }

  // Never ask for a CV they already sent, and never "remind" someone nobody answered.
  if (answered.size) {
    const ids = convs.filter((c) => answered.has(c.phone_e164)).map((c) => c.id);
    const docs = await inParallel(chunk(ids, 100), async (part) => {
      const { data, error } = await admin.from('relay_messages').select('conversation_id')
        .in('conversation_id', part).eq('direction', 'in').eq('media_type', 'document').limit(2000);
      if (error) throw new Error(`chase docs: ${error.message}`);
      return (data || []) as { conversation_id: string }[];
    });
    const sentDoc = new Set(docs.flat().map((d) => phoneByConv.get(d.conversation_id)));
    for (const p of answered) if (sentDoc.has(p) || !spoken.has(p)) t1Rows.delete(p);
  }

  for (const t1 of t1Rows.values()) {
    if (!phoneSet.has(t1.phoneE164)) continue;
    const conv = convByPhone.get(t1.phoneE164) ?? null;
    const lead = t1.leadId ? leadInfo.get(t1.leadId) ?? null : null;
    // Every conversation that is this person: the T1 number's, plus any chat
    // the webhook linked to their lead from another number.
    const mine: Conv[] = [...new Map([
      ...(conv ? [[conv.id, conv] as const] : []),
      ...((t1.leadId ? convsByLead.get(t1.leadId) : undefined) ?? []).map((c) => [c.id, c] as const),
    ]).values()];
    const maxMs = (xs: (number | null)[]) => xs.reduce<number | null>((a, b) => (b === null ? a : a === null ? b : Math.max(a, b)), null);
    const ecoStates = mine.map((c) => eco.get(c.id)).filter(Boolean) as { stopped: boolean; pausedUntil: string | null }[];
    facts.set(t1.phoneE164, {
      conversationId: conv?.id ?? null,
      lastInboundMs: maxMs(mine.map((c) => (c.last_inbound_at ? new Date(c.last_inbound_at).getTime() : null))),
      lastTeamOutMs: maxMs(mine.map((c) => lastTeamOut.get(c.phone_e164) ?? null)),
      failTimes: autoFails.get(t1.phoneE164) || [],
      stage: lead?.stage ?? null,
      spotlight: !!lead?.is_spotlight || mine.some((c) => !!c.spotlight),
      name: lead?.full_name ?? null,
      visaType: lead?.visa_type ?? null,
      australia: (lead?.tags || []).includes('australia'),
      manual: isManualLead(lead),
      suppressed: mine.some((c) => suppressedSet.has(c.phone_e164)) || suppressedSet.has(t1.phoneE164),
      ecosystem: ecoStates.length ? {
        stopped: ecoStates.some((e) => e.stopped),
        pausedUntil: maxMs(ecoStates.map((e) => (e.pausedUntil ? new Date(e.pausedUntil).getTime() : null))) !== null
          ? new Date(maxMs(ecoStates.map((e) => (e.pausedUntil ? new Date(e.pausedUntil).getTime() : null)))!).toISOString()
          : null,
      } : null,
    });
  }
  return { backfillPhones, t1Rows, history, facts };
}
