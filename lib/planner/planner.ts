// =============================================================================
// THE SALES PLANNER — phase 1, SHADOW MODE (Shailen, 16 Dec 2026).
// -----------------------------------------------------------------------------
// Every 10 minutes it looks at the open leads whose situation changed (or that it
// has not looked at for 3 days), builds a short factual picture of each one, and
// asks Claude for the single best next step: wait, a template, the quick
// questions, an AI call, a reply, the team, nurture or stop. It SENDS NOTHING.
// Its decisions are stored and shown on the Planner page next to what actually
// happened afterwards, so Shailen can compare it with the current rules before
// it is ever allowed to act.
//
// Storage: relay_settings key "planner" (latest decision per lead, the change
// signatures, run history and today's token use). Lock: "planner_lock".
// =============================================================================
import Anthropic from '@anthropic-ai/sdk';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AI_MODEL } from '@/lib/ai/brain';
import { PLANNER_PLAYBOOK } from './playbook';
import { loadAgents } from '@/lib/agents/common';

export const PLANNER_SETTINGS_KEY = 'planner';
export const PLANNER_LOCK_KEY = 'planner_lock';
const DAY = 86_400_000;
const POOL_AGE_MS = 150 * DAY;
/** An unchanged lead is looked at again after this long. */
const STALE_MS = 3 * DAY;
const PER_RUN = 24;
/** Four leads per call: each answer is short, so a call takes ~5 s and fits a Netlify run with room to spare. */
const BATCH = 4;
const THINK_TIMEOUT_MS = 14_000;
const OPEN_STAGES = ['cold', 'not_responding', 'hot'];

export const PLAN_ACTIONS = ['wait', 'send_template', 'qualify', 'ai_call', 'reply_now', 'team', 'nurture', 'stop'] as const;
export type PlanAction = (typeof PLAN_ACTIONS)[number];
const STAGES = ['new', 'needs_profile', 'eligible_not_booked', 'call_booked', 'after_call', 'not_now', 'not_eligible', 'client', 'dead'] as const;

export interface PlanDecision {
  leadId: string; convId: string; name: string;
  action: PlanAction; template: string; inDays: number;
  priority: 'high' | 'medium' | 'low'; stage: string; reason: string; rulesCover: string;
  at: string;
}
export interface PlannerRun { at: string; ms: number; pool: number; due: number; decided: number; errors: string[] }
/**
 * HOW IT IS STORED (kept light on purpose — 1,800 full decisions in one row
 * was ~1 MB read and written every run and on every page refresh):
 *   "planner"          a small index: one short line per lead (what changed-hash,
 *                      when decided, action, priority, in-days, rule-covered),
 *                      plus the run history and today's token use
 *   "plan:<leadId>"    the full decision for one lead (one small row each)
 *   "planner_summary"  what the Team page and the other agents read: counts,
 *                      the top items per teammate, Riya's suggested calls
 */
export interface PlannerStore {
  idx: Record<string, string>;
  runs: PlannerRun[];
  usage?: { day: string; calls: number; input: number; output: number; cached: number };
}
export interface IdxEntry { leadId: string; hash: string; at: string; atMs: number; action: PlanAction; priority: 'high' | 'medium' | 'low'; inDays: number; ruled: boolean }
export const PLANNER_SUMMARY_KEY = 'planner_summary';
export const planKey = (leadId: string) => `plan:${leadId}`;
const PRI = { h: 'high', m: 'medium', l: 'low' } as const;

const emptyStore = (): PlannerStore => ({ idx: {}, runs: [] });
const ms = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : 0);
const istDay = (now: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
const ago = (iso: string | null | undefined, now: number) => {
  if (!iso) return 'never';
  const d = (now - ms(iso)) / DAY;
  return d < 1 / 24 ? 'just now' : d < 1 ? `${Math.round(d * 24)}h ago` : `${Math.round(d)}d ago`;
};
const short = (s: string | null | undefined, n: number) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const hashOf = (text: string) => { let h = 5381; for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };

const packIdx = (hash: string, d: Pick<PlanDecision, 'at' | 'action' | 'priority' | 'inDays' | 'rulesCover'>) =>
  `${hash}|${Math.round(ms(d.at) / 60_000)}|${d.action}|${d.priority[0]}|${d.inDays}|${d.rulesCover && d.rulesCover !== 'none' ? 1 : 0}`;
export function readIdx(leadId: string, line: string): IdxEntry | null {
  const [hash, min, action, p, days, ruled] = line.split('|');
  if (!hash || !PLAN_ACTIONS.includes(action as PlanAction)) return null;
  const atMs = Number(min) * 60_000;
  return { leadId, hash, at: new Date(atMs).toISOString(), atMs, action: action as PlanAction, priority: PRI[p as 'h' | 'm' | 'l'] || 'low', inDays: Number(days) || 0, ruled: ruled === '1' };
}
export const entriesOf = (store: PlannerStore): IdxEntry[] => Object.entries(store.idx).map(([id, line]) => readIdx(id, line)).filter(Boolean) as IdxEntry[];

export async function loadPlanner(admin: SupabaseClient, ws: string): Promise<PlannerStore> {
  const { data, error } = await admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', PLANNER_SETTINGS_KEY).maybeSingle();
  if (error) throw new Error(`planner: ${error.message}`);
  const raw = (data as { value: string } | null)?.value;
  if (!raw) return emptyStore();
  try { const v = JSON.parse(raw) as Partial<PlannerStore>; return { ...emptyStore(), idx: v.idx || {}, runs: v.runs || [], usage: v.usage }; } catch { return emptyStore(); }
}
async function savePlanner(admin: SupabaseClient, ws: string, s: PlannerStore): Promise<void> {
  const { error } = await admin.from('relay_settings').upsert(
    { workspace_id: ws, key: PLANNER_SETTINGS_KEY, value: JSON.stringify({ idx: s.idx, runs: s.runs, usage: s.usage }), updated_at: new Date().toISOString() },
    { onConflict: 'workspace_id,key' },
  );
  if (error) throw new Error(`planner save: ${error.message}`);
}
/** The full decisions of these leads. */
export async function loadDecisions(admin: SupabaseClient, ws: string, leadIds: string[]): Promise<Map<string, PlanDecision>> {
  const out = new Map<string, PlanDecision>();
  const parts: string[][] = [];
  for (let i = 0; i < leadIds.length; i += 100) parts.push(leadIds.slice(i, i + 100));
  await Promise.all(parts.map(async (part) => {
    const { data, error } = await admin.from('relay_settings').select('value').eq('workspace_id', ws).in('key', part.map(planKey));
    if (error) throw new Error(`planner decisions: ${error.message}`);
    for (const r of (data || []) as { value: string }[]) { try { const d = JSON.parse(r.value) as PlanDecision; out.set(d.leadId, d); } catch { /* skip */ } }
  }));
  return out;
}

// ---- the summary the Team page and the other agents read ----------------------------
export interface PlanLine { at: string; leadId: string; conv: string; name: string; action: PlanAction; priority: string; template: string; reason: string }
export interface PlanSummary {
  at: string; lastRun: PlannerRun | null; total: number; plannedToday: number; dueTotal: number;
  counts: Record<string, number>;              // every decision, by action
  due: Record<string, number>;                 // steps due now, by action
  top: Record<string, PlanLine[]>;             // the first few due steps per action
  today: PlanLine[];                           // the latest decisions of today
  channel: PlanLine[];                         // today's high-priority hand-outs
}
const emptySummary = (): PlanSummary => ({ at: '', lastRun: null, total: 0, plannedToday: 0, dueTotal: 0, counts: {}, due: {}, top: {}, today: [], channel: [] });
export async function loadSummary(admin: SupabaseClient, ws: string): Promise<PlanSummary> {
  const { data } = await admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', PLANNER_SUMMARY_KEY).maybeSingle();
  try { return { ...emptySummary(), ...(JSON.parse((data as { value: string } | null)?.value || '{}') as Partial<PlanSummary>) }; } catch { return emptySummary(); }
}
const TOP_N: Record<string, number> = { ai_call: 30, team: 15 };
async function saveSummary(admin: SupabaseClient, ws: string, store: PlannerStore, now: number, fresh: Map<string, PlanDecision>): Promise<void> {
  const all = entriesOf(store);
  const midnight = new Date(`${istDay(now)}T00:00:00+05:30`).getTime();
  const rank = (a: IdxEntry, b: IdxEntry) => (a.priority === 'high' ? 0 : a.priority === 'medium' ? 1 : 2) - (b.priority === 'high' ? 0 : b.priority === 'medium' ? 1 : 2) || b.atMs - a.atMs;
  const counts: Record<string, number> = {}; const due: Record<string, number> = {}; const topIds: Record<string, IdxEntry[]> = {};
  for (const e of all) {
    counts[e.action] = (counts[e.action] || 0) + 1;
    if (e.action !== 'wait' && e.action !== 'stop' && e.atMs + e.inDays * DAY <= now) { due[e.action] = (due[e.action] || 0) + 1; (topIds[e.action] ??= []).push(e); }
  }
  for (const k of Object.keys(topIds)) topIds[k] = topIds[k].sort(rank).slice(0, TOP_N[k] || 8);
  const todays = all.filter((e) => e.atMs >= midnight).sort((a, b) => b.atMs - a.atMs);
  const channel = todays.filter((e) => e.priority === 'high' && e.action !== 'wait' && e.action !== 'stop').slice(0, 25);
  const need = [...new Set([...Object.values(topIds).flat(), ...todays.slice(0, 8), ...channel].map((e) => e.leadId))].filter((id) => !fresh.has(id));
  const got = need.length ? await loadDecisions(admin, ws, need) : new Map<string, PlanDecision>();
  const line = (e: IdxEntry): PlanLine | null => {
    const d = fresh.get(e.leadId) || got.get(e.leadId);
    return d ? { at: d.at, leadId: d.leadId, conv: d.convId, name: d.name, action: d.action, priority: d.priority, template: d.template, reason: d.reason } : null;
  };
  const lines = (list: IdxEntry[]) => list.map(line).filter(Boolean) as PlanLine[];
  const summary: PlanSummary = {
    at: new Date(now).toISOString(), lastRun: store.runs[store.runs.length - 1] || null, total: all.length, plannedToday: todays.length,
    dueTotal: Object.values(due).reduce((a, b) => a + b, 0), counts, due,
    top: Object.fromEntries(Object.entries(topIds).map(([k, v]) => [k, lines(v)])), today: lines(todays.slice(0, 8)), channel: lines(channel),
  };
  const { error } = await admin.from('relay_settings').upsert(
    { workspace_id: ws, key: PLANNER_SUMMARY_KEY, value: JSON.stringify(summary), updated_at: new Date().toISOString() }, { onConflict: 'workspace_id,key' });
  if (error) throw new Error(`planner summary: ${error.message}`);
}

async function inChunks<T>(ids: string[], size: number, read: (chunk: string[]) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
  const parts: string[][] = [];
  for (let i = 0; i < ids.length; i += size) parts.push(ids.slice(i, i + size));
  const out: T[] = [];
  for (const r of await Promise.all(parts.map((c) => read(c)))) {
    if (r.error) throw new Error(r.error.message);
    out.push(...((r.data || []) as T[]));
  }
  return out;
}

type Lead = {
  id: string; full_name: string | null; phone: string | null; visa_type: string | null; stage: string | null;
  eligibility: string | null; eligibility_source: string | null; profile_received: boolean | null;
  tags: string[] | null; source: string | null; created_at: string; updated_at: string | null;
};
type Conv = { id: string; lead_id: string; phone_e164: string; last_inbound_at: string | null; last_message_at: string | null; last_direction: string | null; spotlight: boolean | null };
type Msg = { conversation_id: string; direction: 'in' | 'out'; body: string | null; template_name: string | null; created_at: string; sent_by: string | null; media_type: string | null; template_values: { ai?: boolean } | null; status: string | null };

/** What changed about a lead since the planner last looked. */
const signature = (l: Lead, c: Conv) => [l.stage, l.eligibility, l.profile_received ? 1 : 0, c.last_message_at, l.updated_at].join('|');

const ELIGIBILITY_LABEL = (l: Lead) => {
  const src = l.eligibility_source === 'ai' ? 'from their CV (Assistant)' : l.eligibility_source === 'manual' ? 'set by the team'
    : ['rule', 'derived', 'whatsapp'].includes(l.eligibility_source || '') ? 'from the ad form only' : l.eligibility_source || '';
  return l.eligibility ? `${l.eligibility.replace('_', ' ')}${src ? ` (${src})` : ''}` : 'no verdict yet';
};

// ---- the run -----------------------------------------------------------------

export async function runPlanner(opts: { admin: SupabaseClient; now?: number; deadlineMs: number }): Promise<PlannerRun & { skipped?: string }> {
  const { admin } = opts;
  const now = opts.now ?? Date.now();
  const started = Date.now();
  const run: PlannerRun = { at: new Date(now).toISOString(), ms: 0, pool: 0, due: 0, decided: 0, errors: [] };
  if (!process.env.ANTHROPIC_API_KEY) return { ...run, skipped: 'ANTHROPIC_API_KEY is not set' };

  const { data: wsRow } = await admin.from('workspaces').select('id').order('created_at', { ascending: true }).limit(1).maybeSingle();
  const ws = (wsRow as { id: string } | null)?.id;
  if (!ws) return { ...run, skipped: 'no workspace' };
  const store = await loadPlanner(admin, ws);
  // The team lead's priorities: the Coach's (Arthur's) latest report tells the Planner (Oliver) what matters now.
  const coach = (await loadAgents(admin, ws).catch(() => null))?.coach.slice(-1)[0];
  const priorities = coach?.focus?.length ? `\nThe team lead's priorities (from the Coach's report of ${coach.day}), to weigh when you choose and rank steps:\n${coach.focus.map((f) => `- ${f}`).join('\n')}` : '';

  // 1. The pool: open leads from the last five months, and their newest chat.
  const leads: Lead[] = [];
  for (let from = 0; from < 10_000; from += 1000) {
    const { data, error } = await admin.from('leads')
      .select('id, full_name, phone, visa_type, stage, eligibility, eligibility_source, profile_received, tags, source, created_at, updated_at')
      .eq('workspace_id', ws).eq('is_sample', false).is('retired_at', null).in('stage', OPEN_STAGES)
      .gte('created_at', new Date(now - POOL_AGE_MS).toISOString()).order('created_at', { ascending: false }).range(from, from + 999);
    if (error) throw new Error(error.message);
    leads.push(...((data || []) as Lead[]));
    if ((data || []).length < 1000) break;
  }
  const convs = await inChunks<Conv>(leads.map((l) => l.id), 150, (c) => admin.from('relay_conversations')
    .select('id, lead_id, phone_e164, last_inbound_at, last_message_at, last_direction, spotlight').eq('workspace_id', ws).in('lead_id', c));
  const convByLead = new Map<string, Conv>();
  for (const c of convs) { const p = convByLead.get(c.lead_id); if (!p || ms(c.last_message_at) > ms(p.last_message_at)) convByLead.set(c.lead_id, c); }
  const pool = leads.filter((l) => convByLead.has(l.id));
  run.pool = pool.length;

  // Leads that left the pool (won, junk, retired…) drop off the page.
  const inPool = new Set(pool.map((l) => l.id));
  const gone = Object.keys(store.idx).filter((id) => !inPool.has(id));
  for (const id of gone) delete store.idx[id];
  for (let i = 0; i < gone.length; i += 100) await admin.from('relay_settings').delete().eq('workspace_id', ws).in('key', gone.slice(i, i + 100).map(planKey));
  const fresh = new Map<string, PlanDecision>();

  // 2. Who needs a fresh look: changed since last time, never looked at, or stale.
  const rank = (l: Lead) => (l.stage === 'hot' ? 0 : l.eligibility === 'highly_eligible' ? 1 : l.eligibility === 'eligible' ? 2 : 3);
  const due = pool.filter((l) => {
    const st = store.idx[l.id] ? readIdx(l.id, store.idx[l.id]) : null;
    return !st || st.hash !== hashOf(signature(l, convByLead.get(l.id)!)) || now - st.atMs > STALE_MS;
  }).sort((a, b) => {
    const ca = store.idx[a.id] ? 0 : 1; const cb = store.idx[b.id] ? 0 : 1;     // changed ones before never-seen ones
    return ca - cb || rank(a) - rank(b) || ms(convByLead.get(b.id)!.last_message_at) - ms(convByLead.get(a.id)!.last_message_at);
  });
  run.due = due.length;
  const picks = due.slice(0, PER_RUN);
  if (!picks.length) { run.ms = Date.now() - started; store.runs = [...store.runs, run].slice(-50); await savePlanner(admin, ws, store); await saveSummary(admin, ws, store, now, fresh); return run; }

  // 3. The facts for each pick.
  const pickConvs = picks.map((l) => convByLead.get(l.id)!);
  const leadIds = picks.map((l) => l.id);
  const [msgs, sent, meetings, calls, states, supp, idxRow, tpls] = await Promise.all([
    Promise.all(pickConvs.map((c) => admin.from('relay_messages')
      .select('conversation_id, direction, body, template_name, created_at, sent_by, media_type, template_values, status')
      .eq('conversation_id', c.id).eq('is_internal', false).order('created_at', { ascending: false }).limit(14)
      .then((r) => ((r.data || []) as Msg[]).reverse()))),
    admin.from('relay_automation_sent').select('lead_id, automation_key, ok, sent_at').in('lead_id', leadIds).eq('ok', true),
    admin.from('meetings').select('lead_id, status, starts_at').eq('workspace_id', ws).in('lead_id', leadIds),
    admin.from('ai_calls').select('lead_id, status, outcome, created_at, duration_s').in('lead_id', leadIds).neq('status', 'queued'),
    admin.from('relay_settings').select('key, value').eq('workspace_id', ws).in('key', pickConvs.map((c) => `ai:${c.id}`)),
    admin.from('relay_suppressions').select('phone_e164').eq('workspace_id', ws).in('phone_e164', pickConvs.map((c) => c.phone_e164)),
    admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', 'ai_index').maybeSingle(),
    admin.from('relay_templates').select('name, body').eq('workspace_id', ws).order('name'),
  ]);
  const queuedCalls = await admin.from('ai_calls').select('lead_id').in('lead_id', leadIds).eq('status', 'queued');
  const stopped = new Set(((supp.data || []) as { phone_e164: string }[]).map((r) => r.phone_e164));
  const stateOf = new Map<string, { status?: string; noChase?: { why: string }; verdict?: string }>();
  for (const r of (states.data || []) as { key: string; value: string }[]) { try { stateOf.set(r.key.slice(3), JSON.parse(r.value)); } catch { /* skip */ } }
  let followUps: Record<string, { step: number; lastAt?: string; since: string }> = {};
  let chased: Record<string, string> = {};
  try { const v = JSON.parse((idxRow.data as { value: string } | null)?.value || '{}'); followUps = v.followUps || {}; chased = v.chased || {}; } catch { /* empty */ }
  const catalogue = ((tpls.data || []) as { name: string; body: string | null }[]).map((t) => `- ${t.name}: ${short(t.body, 110)}`).join('\n');

  const describe = (l: Lead, i: number): string => {
    const c = convByLead.get(l.id)!;
    const m = msgs[i];
    const st = stateOf.get(c.id);
    const fu = followUps[c.id];
    const mts = ((meetings.data || []) as { lead_id: string; status: string; starts_at: string }[]).filter((x) => x.lead_id === l.id);
    const ac = ((calls.data || []) as { lead_id: string; status: string; outcome: string | null; created_at: string; duration_s: number | null }[]).filter((x) => x.lead_id === l.id);
    const autos = ((sent.data || []) as { lead_id: string; automation_key: string; sent_at: string }[]).filter((x) => x.lead_id === l.id)
      .sort((a, b) => ms(a.sent_at) - ms(b.sent_at)).map((x) => `${x.automation_key} ${ago(x.sent_at, now)}`);
    const windowOpen = c.last_inbound_at && now - ms(c.last_inbound_at) < DAY;
    const australia = (l.tags || []).includes('australia');
    const cv = l.profile_received || m.some((x) => x.direction === 'in' && x.media_type === 'document');
    const lines = [
      `[L${i + 1}] ${l.full_name || 'Unknown'} · ${c.phone_e164.startsWith('+91') ? 'Indian mobile' : `number ${c.phone_e164.slice(0, 3)}…`}`,
      `Interest: ${australia ? 'Australian PR' : /ifv|innovator/i.test(l.visa_type || '') ? 'UK Innovator Founder Visa' : 'UK Global Talent Visa'}; source ${l.source || 'unknown'}; tags ${(l.tags || []).join(', ') || 'none'}; added ${ago(l.created_at, now)}.`,
      `CRM stage ${l.stage}; eligibility ${ELIGIBILITY_LABEL(l)}; CV received: ${cv ? 'yes' : 'no'}${c.spotlight ? '; starred' : ''}.`,
      `WhatsApp: last message ${ago(c.last_message_at, now)} (${c.last_direction === 'in' ? 'from them' : 'from us'}); their last reply ${ago(c.last_inbound_at, now)}; 24h window ${windowOpen ? 'OPEN' : 'closed'}.`,
      `STOP: ${stopped.has(c.phone_e164) ? 'YES' : 'no'}. Assistant in this chat: ${st?.status || 'active'}${st?.noChase ? `; stopped chasing because "${short(st.noChase.why, 80)}"` : ''}.`,
      `Call-booking chase: ${fu ? `in it, ${fu.step} of 7 sent, last ${ago(fu.lastAt || fu.since, now)}` : chased[c.id] ? `finished ${ago(chased[c.id], now)}` : 'not in it'}.`,
      `Calls with Shailen: ${mts.length ? mts.map((x) => `${x.status} ${new Date(x.starts_at).toISOString().slice(0, 10)}`).join(', ') : 'none'}.`,
      `AI phone calls: ${ac.length ? ac.map((x) => `${x.outcome || x.status} ${ago(x.created_at, now)}`).join(', ') : 'none'}${((queuedCalls.data || []) as { lead_id: string }[]).some((x) => x.lead_id === l.id) ? '; one queued' : ''}.`,
      `Automations sent: ${autos.join(', ') || 'none'}.`,
      `Chat, oldest to newest (last ${m.length}):`,
      ...m.map((x) => `  [${ago(x.created_at, now)} ${x.direction === 'in' ? 'THEM' : x.template_name ? `US template ${x.template_name}` : x.template_values?.ai ? 'US assistant' : x.sent_by ? 'US team' : 'US auto'}${x.media_type ? ` ${x.media_type}` : ''}${x.status === 'failed' ? ' FAILED' : ''}] ${short(x.body, 220)}`),
    ];
    return lines.join('\n');
  };

  // 4. Ask Claude, a batch at a time, all batches together.
  const batches: Lead[][] = [];
  for (let i = 0; i < picks.length; i += BATCH) batches.push(picks.slice(i, i + BATCH));
  const client = new Anthropic({ maxRetries: 0, timeout: Math.min(THINK_TIMEOUT_MS, Math.max(5_000, opts.deadlineMs - (Date.now() - started) - 3_000)) });
  const today = istDay(now);
  if (store.usage?.day !== today) store.usage = { day: today, calls: 0, input: 0, output: 0, cached: 0 };
  const nowText = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(now));

  await Promise.all(batches.map(async (batch) => {
    const offset = picks.indexOf(batch[0]);
    const text = [`Now: ${nowText} IST. Decide the next step for each of these ${batch.length} leads.${priorities}`, ...batch.map((l, j) => describe(l, offset + j))].join('\n\n');
    try {
      const res = await client.beta.messages.create({
        model: AI_MODEL,
        max_tokens: 4000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'low', format: { type: 'json_schema', schema: PLAN_SCHEMA as unknown as Record<string, unknown> } },
        system: [
          { type: 'text', text: PLANNER_PLAYBOOK },
          { type: 'text', text: `# The template catalogue (approved WhatsApp templates)\n${catalogue}`, cache_control: { type: 'ephemeral', ttl: '1h' } },
        ],
        messages: [{ role: 'user', content: text }],
      });
      store.usage!.calls += 1;
      store.usage!.input += res.usage.input_tokens; store.usage!.output += res.usage.output_tokens;
      store.usage!.cached += res.usage.cache_read_input_tokens ?? 0;
      if (res.stop_reason !== 'end_turn') { run.errors.push(`batch stopped: ${res.stop_reason}`); return; }
      const parsed = JSON.parse(res.content.map((b) => (b.type === 'text' ? b.text : '')).join('')) as { decisions: RawDecision[] };
      const templates = new Set(((tpls.data || []) as { name: string }[]).map((t) => t.name));
      for (const d of parsed.decisions || []) {
        const n = Number(String(d.lead).replace(/\D/g, '')) - 1;
        const l = picks[n];
        if (!l || !batch.includes(l) || !PLAN_ACTIONS.includes(d.action)) continue;
        const c = convByLead.get(l.id)!;
        const template = d.template && templates.has(d.template) ? d.template : '';
        const decision: PlanDecision = {
          leadId: l.id, convId: c.id, name: l.full_name || 'Unknown',
          action: d.action, template, inDays: Math.max(0, Math.min(90, Math.round(Number(d.in_days) || 0))),
          priority: (['high', 'medium', 'low'].includes(d.priority) ? d.priority : 'low') as PlanDecision['priority'],
          stage: STAGES.includes(d.stage as (typeof STAGES)[number]) ? d.stage : 'new',
          reason: short(d.reason, 240) + (d.template && !template ? ` (it named "${short(d.template, 30)}", which is not an approved template)` : ''),
          rulesCover: short(d.rules_cover, 30) || 'none',
          at: run.at,
        };
        fresh.set(l.id, decision);
        store.idx[l.id] = packIdx(hashOf(signature(l, c)), decision);
        run.decided += 1;
      }
    } catch (e) {
      run.errors.push(e instanceof Error ? e.message.slice(0, 160) : 'batch failed');
    }
  }));

  // One small row per decided lead, then the index, then the summary the team reads.
  if (fresh.size) {
    const at = new Date().toISOString();
    const { error } = await admin.from('relay_settings').upsert(
      [...fresh.values()].map((d) => ({ workspace_id: ws, key: planKey(d.leadId), value: JSON.stringify(d), updated_at: at })), { onConflict: 'workspace_id,key' });
    if (error) { run.errors.push(`saving decisions: ${error.message}`); for (const id of fresh.keys()) delete store.idx[id]; fresh.clear(); run.decided = 0; }
  }
  run.ms = Date.now() - started;
  store.runs = [...store.runs, run].slice(-50);
  await savePlanner(admin, ws, store);
  await saveSummary(admin, ws, store, now, fresh).catch((e) => { console.error('[planner] summary', e); });
  return run;
}

type RawDecision = { lead: string; action: PlanAction; template: string; in_days: number; priority: string; stage: string; reason: string; rules_cover: string };

const PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['decisions'],
  properties: {
    decisions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['lead', 'action', 'template', 'in_days', 'priority', 'stage', 'reason', 'rules_cover'],
        properties: {
          lead: { type: 'string' },
          action: { type: 'string', enum: [...PLAN_ACTIONS] },
          template: { type: 'string' },
          in_days: { type: 'integer' },
          priority: { type: 'string', enum: ['high', 'medium', 'low'] },
          stage: { type: 'string', enum: [...STAGES] },
          reason: { type: 'string' },
          rules_cover: { type: 'string' },
        },
      },
    },
  },
} as const;
