// =============================================================================
// OLIVER, THE REVENUE MANAGER — the planner (Shailen, 16 Dec 2026; rebuilt 21 Dec 2026).
// Since 21 Dec he reads everything about a lead (form answers, CV, LinkedIn, the
// team's comments, call notes, Riya's call summaries, Meta limits), puts it in a
// revenue group and gives ONE step to the teammate who does it. The steps are
// carried out by lib/planner/act.ts (in the agents run) when his switch
// (relay_automations agent_oliver) is on; when it is off he only shows them.
// -----------------------------------------------------------------------------
// Every 10 minutes it looks at the open leads whose situation CHANGED (Shailen, 23 Dec
// 2026: "why are we reading the chats that are not even changed?"): they wrote, the team
// wrote a comment, a call was booked, moved or held, Riya spoke to them, or their stage,
// eligibility, CV or Australia check changed. Our own automatic messages do not count.
// Every decision is saved together with what comes after it ("then"), so an unchanged
// lead moves to its next step from memory, with no Claude call. A lead whose saved plan
// is used up is read once more. Claude (Sonnet) is asked 9am–8pm IST and only while
// there is money left for the day (lib/ai/cost.ts). For each lead it reads, it builds a short factual picture of each one, and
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
import { addCost, spentToday, usd, DAILY_TARGET_USD, OLIVER_DAILY_USD, SAVER_MODEL, SAVER_QUICK } from '@/lib/ai/cost';
import { PLANNER_PLAYBOOK } from './playbook';
import { loadAgents } from '@/lib/agents/common';
import { agentNote } from '@/lib/team/notes';
import { ecosystemStatesByConv, heldByEcosystem } from '@/lib/automation/ecosystem';

export const PLANNER_SETTINGS_KEY = 'planner';
export const PLANNER_LOCK_KEY = 'planner_lock';
const DAY = 86_400_000;
const POOL_AGE_MS = 150 * DAY;
/** A chat that is still going is read once, when it has been quiet for this long. */
const SETTLE_MS = 60 * 60_000;
/** A plan that is used up (last step done, nothing planned after it) is read once more after this. */
const REST_MS = 7 * DAY;
/** What reading one lead costs, with some room; decides how many still fit in today's money. */
const LEAD_USD = 0.008;
/** Saved follow-on steps started per run (no Claude call). */
const PROMOTE_PER_RUN = 60;
const PER_RUN = 24;
/** Three leads per call: about 8 seconds, which fits a Netlify run. */
const BATCH = 3;
const THINK_TIMEOUT_MS = 14_000;
const OPEN_STAGES = ['cold', 'not_responding', 'hot'];

export const PLAN_ACTIONS = ['wait', 'send_template', 'qualify', 'ai_call', 'reply_now', 'team', 'nurture', 'stop', 'chase'] as const;
export const GROUPS = ['A_eligible', 'B_after_call', 'C_no_cv', 'D_missed', 'E_new_or_active', 'F_not_now', 'G_not_fit', 'H_closed'] as const;
export type Group = (typeof GROUPS)[number];
export type PlanAction = (typeof PLAN_ACTIONS)[number];
const STAGES = ['new', 'needs_profile', 'eligible_not_booked', 'call_booked', 'after_call', 'not_now', 'not_eligible', 'client', 'dead'] as const;

export interface PlanDecision {
  leadId: string; convId: string; name: string;
  action: PlanAction; template: string; inDays: number;
  priority: 'high' | 'medium' | 'low'; stage: string; reason: string; rulesCover: string;
  at: string;
  /** Since 21 Dec 2026: the revenue group, Riya's purpose for an AI call, and the to-do for Shailen. */
  group?: Group | ''; purpose?: 'book' | 'profile' | 'aus' | ''; todo?: string;
  /** The lead's Indian mobile, Australia tag and CV state when decided, so the team can act without re-reading. */
  indian?: boolean; australia?: boolean; cv?: boolean;
  /** What to do next if nothing has changed by then: after a wait, or when the step got no answer. */
  then?: ThenStep;
}
export interface ThenStep { action: PlanAction; template: string; purpose: 'book' | 'profile' | 'aus' | ''; inDays: number }
export interface PlannerRun { at: string; ms: number; pool: number; due: number; decided: number; errors: string[]; /** Steps taken from saved plans, and why the reading paused. */ fromMemory?: number; note?: string }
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
  usage?: { day: string; calls: number; input: number; output: number; cached: number; usd?: number };
  /** Leads that changed but have not been read again yet: their old step is not carried out (act.ts). */
  changed?: string[];
  /** When Claude was last asked (the saved instructions stay cached for an hour). */
  askedAt?: string;
}
export interface IdxEntry { leadId: string; hash: string; at: string; atMs: number; action: PlanAction; priority: 'high' | 'medium' | 'low'; inDays: number; ruled: boolean; group: string; /** Days until the saved next step, or null when there is none. */ thenDays: number | null }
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

const packIdx = (hash: string, d: Pick<PlanDecision, 'at' | 'action' | 'priority' | 'inDays' | 'rulesCover' | 'group' | 'then'>) =>
  `${hash}|${Math.round(ms(d.at) / 60_000)}|${d.action}|${d.priority[0]}|${d.inDays}|${d.rulesCover && d.rulesCover !== 'none' ? 1 : 0}|${d.group || ''}${d.then ? `|${d.then.inDays}` : ''}`;
export function readIdx(leadId: string, line: string): IdxEntry | null {
  const [hash, min, action, p, days, ruled, group, then] = line.split('|');
  if (!hash || !PLAN_ACTIONS.includes(action as PlanAction)) return null;
  const atMs = Number(min) * 60_000;
  return { leadId, hash, at: new Date(atMs).toISOString(), atMs, action: action as PlanAction, priority: PRI[p as 'h' | 'm' | 'l'] || 'low', inDays: Number(days) || 0, ruled: ruled === '1', group: group || '', thenDays: then ? Number(then) || 0 : then === '0' ? 0 : null };
}
export const entriesOf = (store: PlannerStore): IdxEntry[] => Object.entries(store.idx).map(([id, line]) => readIdx(id, line)).filter(Boolean) as IdxEntry[];

export async function loadPlanner(admin: SupabaseClient, ws: string): Promise<PlannerStore> {
  const { data, error } = await admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', PLANNER_SETTINGS_KEY).maybeSingle();
  if (error) throw new Error(`planner: ${error.message}`);
  const raw = (data as { value: string } | null)?.value;
  if (!raw) return emptyStore();
  try { const v = JSON.parse(raw) as Partial<PlannerStore>; return { ...emptyStore(), idx: v.idx || {}, runs: v.runs || [], usage: v.usage, changed: v.changed || [], askedAt: v.askedAt }; } catch { return emptyStore(); }
}
async function savePlanner(admin: SupabaseClient, ws: string, s: PlannerStore): Promise<void> {
  const { error } = await admin.from('relay_settings').upsert(
    { workspace_id: ws, key: PLANNER_SETTINGS_KEY, value: JSON.stringify({ idx: s.idx, runs: s.runs, usage: s.usage, changed: s.changed, askedAt: s.askedAt }), updated_at: new Date().toISOString() },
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
export interface PlanLine { at: string; leadId: string; conv: string; name: string; action: PlanAction; priority: string; template: string; reason: string; todo?: string; group?: string; purpose?: string }
export interface PlanSummary {
  at: string; lastRun: PlannerRun | null; total: number; plannedToday: number; dueTotal: number;
  counts: Record<string, number>;              // every decision, by action
  groups?: Record<string, number>;             // every decision, by revenue group (since 21 Dec 2026)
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
const TOP_N: Record<string, number> = { ai_call: 30, team: 15, chase: 12, send_template: 12 };
async function saveSummary(admin: SupabaseClient, ws: string, store: PlannerStore, now: number, fresh: Map<string, PlanDecision>): Promise<void> {
  const all = entriesOf(store);
  const midnight = new Date(`${istDay(now)}T00:00:00+05:30`).getTime();
  const rank = (a: IdxEntry, b: IdxEntry) => (a.priority === 'high' ? 0 : a.priority === 'medium' ? 1 : 2) - (b.priority === 'high' ? 0 : b.priority === 'medium' ? 1 : 2) || b.atMs - a.atMs;
  const counts: Record<string, number> = {}; const due: Record<string, number> = {}; const topIds: Record<string, IdxEntry[]> = {};
  const groups: Record<string, number> = {};
  for (const e of all) {
    counts[e.action] = (counts[e.action] || 0) + 1;
    if (e.group) groups[e.group] = (groups[e.group] || 0) + 1;
    if (e.action !== 'wait' && e.action !== 'stop' && e.atMs + e.inDays * DAY <= now) { due[e.action] = (due[e.action] || 0) + 1; (topIds[e.action] ??= []).push(e); }
  }
  for (const k of Object.keys(topIds)) topIds[k] = topIds[k].sort(rank).slice(0, TOP_N[k] || 8);
  const todays = all.filter((e) => e.atMs >= midnight).sort((a, b) => b.atMs - a.atMs);
  const channel = todays.filter((e) => e.priority === 'high' && e.action !== 'wait' && e.action !== 'stop').slice(0, 25);
  const need = [...new Set([...Object.values(topIds).flat(), ...todays.slice(0, 8), ...channel].map((e) => e.leadId))].filter((id) => !fresh.has(id));
  const got = need.length ? await loadDecisions(admin, ws, need) : new Map<string, PlanDecision>();
  const line = (e: IdxEntry): PlanLine | null => {
    const d = fresh.get(e.leadId) || got.get(e.leadId);
    return d ? { at: d.at, leadId: d.leadId, conv: d.convId, name: d.name, action: d.action, priority: d.priority, template: d.template, reason: d.reason, todo: d.todo || undefined, group: d.group || undefined, purpose: d.purpose || undefined } : null;
  };
  const lines = (list: IdxEntry[]) => list.map(line).filter(Boolean) as PlanLine[];
  const summary: PlanSummary = {
    at: new Date(now).toISOString(), lastRun: store.runs[store.runs.length - 1] || null, total: all.length, plannedToday: todays.length,
    dueTotal: Object.values(due).reduce((a, b) => a + b, 0), counts, groups, due,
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
  industry: string | null; intake: Record<string, unknown> | null; profile_text: string | null; cv_path: string | null;
  last_note_at: string | null; is_spotlight: boolean | null; email: string | null; created_by: string | null;
};
type Conv = { id: string; lead_id: string; phone_e164: string; last_inbound_at: string | null; last_message_at: string | null; last_direction: string | null; spotlight: boolean | null };
type Msg = { conversation_id: string; direction: 'in' | 'out'; body: string | null; template_name: string | null; created_at: string; sent_by: string | null; media_type: string | null; template_values: { ai?: boolean } | null; status: string | null };

/**
 * The lead's situation, without anything we did ourselves: stage, verdict, CV, Australia check, star,
 * the calls with Shailen and Riya's conversations. New-style hashes start with "~".
 * What they wrote and what the team commented is compared by time (see "changedAt").
 */
const situation = (l: Lead, calls: string) => `~${hashOf([l.stage, l.eligibility, l.profile_received ? 1 : 0, l.cv_path ? 1 : 0, l.is_spotlight ? 1 : 0,
  (l.tags || []).filter((t) => t.startsWith('aus')).sort().join(','), calls].join('|'))}`;
/** Their profile was really seen: a CV, or a verdict from the CV or the team. */
export const hasProfile = (l: { profile_received?: boolean | null; cv_path?: string | null; eligibility_source?: string | null }) =>
  !!l.profile_received || !!l.cv_path || ['ai', 'manual'].includes(l.eligibility_source || '');
const LINKEDIN_RE = /linkedin\.com\/(in|pub)\//i;
const indianMobile = (phone: string) => { const d = phone.replace(/\D/g, ''); return (d.length === 12 && d.startsWith('91') && /^[6-9]/.test(d.slice(2))) || (d.length === 10 && /^[6-9]/.test(d)); };
const formLine = (intake: Record<string, unknown> | null) => {
  if (!intake || typeof intake !== 'object') return '';
  const keep = ['expertise', 'experience', 'current_role', 'evidence', 'gtv_score', 'gtv_band', 'move_timeline', 'investment_readiness', 'occupation', 'qualification', 'degree', 'visa', 'field', 'job_title', 'years_of_experience'];
  return Object.entries(intake).filter(([k, v]) => keep.includes(k) && v != null && String(v).trim()).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${short(String(v), 60)}`).join('; ');
};

const fmtIst = (iso: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(iso));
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
  // 1. The pool: open leads from the last five months, and their newest chat.
  const leads: Lead[] = [];
  for (let from = 0; from < 10_000; from += 1000) {
    const { data, error } = await admin.from('leads')
      .select('id, full_name, phone, visa_type, stage, eligibility, eligibility_source, profile_received, tags, source, created_at, updated_at, industry, intake, profile_text, cv_path, last_note_at, is_spotlight, email, created_by')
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

  // Every call with Shailen and every conversation with Riya, as one short line per lead; and the team's own comments.
  type Row = { id: string; lead_id: string; at: string; text: string };
  const pages = async (read: (from: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<Record<string, string | null>[]> => {
    const out: Record<string, string | null>[] = [];
    for (let from = 0; from < 20_000; from += 1000) {
      const { data, error } = await read(from);
      if (error) throw new Error(error.message);
      const rows = (data || []) as Record<string, string | null>[];
      out.push(...rows);
      if (rows.length < 1000) break;
    }
    return out;
  };
  const [mtAll, callAll, noteAll, handAll, agents] = await Promise.all([
    pages((from) => admin.from('meetings').select('id, lead_id, status, starts_at, notes, updated_at').eq('workspace_id', ws).not('lead_id', 'is', null).order('id').range(from, from + 999)),
    pages((from) => admin.from('ai_calls').select('id, lead_id, outcome, updated_at').eq('workspace_id', ws).eq('status', 'ended').eq('is_test', false).not('lead_id', 'is', null).order('id').range(from, from + 999)),
    pages((from) => admin.from('notes').select('id, lead_id, created_at').not('author_id', 'is', null).gte('created_at', new Date(now - 30 * DAY).toISOString()).order('id').range(from, from + 999)),
    // Messages the team typed themselves (not templates, not the Assistant's): someone is working on this chat.
    pages((from) => admin.from('relay_messages').select('id, conversation_id, created_at').eq('direction', 'out').eq('is_internal', false).not('sent_by', 'is', null)
      .is('template_name', null).is('template_values->>ai', null).gte('created_at', new Date(now - 4 * DAY).toISOString()).order('id').range(from, from + 999)),
    loadAgents(admin, ws).catch(() => null),
  ]);
  const callRows = new Map<string, Row[]>();
  for (const r of mtAll) { const k = r.lead_id!; if (!callRows.has(k)) callRows.set(k, []); callRows.get(k)!.push({ id: r.id!, lead_id: k, at: r.updated_at || '', text: `${r.id}:${r.status}:${r.starts_at}:${hashOf(r.notes || '')}` }); }
  for (const r of callAll) { const k = r.lead_id!; if (!callRows.has(k)) callRows.set(k, []); callRows.get(k)!.push({ id: r.id!, lead_id: k, at: r.updated_at || '', text: `${r.id}:${r.outcome}` }); }
  const lastNote = new Map<string, number>();
  for (const r of noteAll) lastNote.set(r.lead_id!, Math.max(lastNote.get(r.lead_id!) || 0, ms(r.created_at)));
  const byHand = new Map<string, number>();
  for (const r of handAll) byHand.set(r.conversation_id!, Math.max(byHand.get(r.conversation_id!) || 0, ms(r.created_at)));
  const sig = (l: Lead) => situation(l, (callRows.get(l.id) || []).map((r) => r.text).sort().join(','));

  // Leads that left the pool (won, junk, retired…) drop off the page.
  const inPool = new Set(pool.map((l) => l.id));
  const gone = Object.keys(store.idx).filter((id) => !inPool.has(id));
  for (const id of gone) delete store.idx[id];
  for (let i = 0; i < gone.length; i += 100) await admin.from('relay_settings').delete().eq('workspace_id', ws).in('key', gone.slice(i, i + 100).map(planKey));
  const fresh = new Map<string, PlanDecision>();
  const fromMemory = new Map<string, PlanDecision>();

  // 2. Who needs a fresh look. Nobody whose situation is the same.
  type Why = 'changed' | 'new' | 'used up';
  const why = new Map<string, Why>();
  const changed: string[] = [];
  const promote: IdxEntry[] = [];
  const doneAt = (e: IdxEntry): number | null => {
    if (agents?.oliver?.done?.[e.leadId] !== e.at) return null;
    return ms(agents.oliver.when?.[e.leadId]) || e.atMs + e.inDays * DAY;
  };
  for (const l of pool) {
    const c = convByLead.get(l.id)!;
    const wrote = Math.max(ms(c.last_inbound_at), byHand.get(c.id) || 0);
    const settled = now - Math.max(wrote, ms(l.created_at)) >= SETTLE_MS;
    const e = store.idx[l.id] ? readIdx(l.id, store.idx[l.id]) : null;
    if (!e) { if (settled) why.set(l.id, 'new'); continue; }
    const seen = e.atMs - 60_000;
    // Lines written before 24 Dec 2026 hold an old-style mark: compared by time only, then given the new one.
    const old = !e.hash.startsWith('~');
    const moved = old ? (callRows.get(l.id) || []).some((r) => ms(r.at) > seen) : e.hash !== sig(l);
    if (wrote > seen || (lastNote.get(l.id) || 0) > seen || moved) {
      changed.push(l.id);
      if (settled) why.set(l.id, 'changed');
      continue;
    }
    if (old) { store.idx[l.id] = [sig(l), ...store.idx[l.id].split('|').slice(1)].join('|'); }
    // Unchanged: the saved plan carries on by itself.
    const dueAt = e.atMs + e.inDays * DAY;
    if (e.action === 'stop' || e.action === 'nurture') continue;                    // Emily has a list of her own
    if (e.action === 'wait') {
      if (now < dueAt) continue;
      if (e.thenDays !== null) promote.push(e); else why.set(l.id, 'used up');
      continue;
    }
    if (e.action === 'team' || e.action === 'reply_now') { if (now - dueAt >= REST_MS) why.set(l.id, 'used up'); continue; }
    const acted = doneAt(e);
    if (acted === null) continue;                                                   // still waiting for its turn
    if (e.thenDays !== null) { if (now - acted >= Math.max(1, e.thenDays) * DAY) promote.push(e); }
    else if (now - acted >= REST_MS) why.set(l.id, 'used up');
  }
  store.changed = changed;

  // 2a. Saved next steps whose time has come: from memory, no Claude call.
  run.fromMemory = 0;
  if (promote.length) {
    const part = promote.sort((a, b) => a.atMs - b.atMs).slice(0, PROMOTE_PER_RUN);
    const full = await loadDecisions(admin, ws, part.map((e) => e.leadId));
    const next: PlanDecision[] = [];
    for (const e of part) {
      const d = full.get(e.leadId);
      if (!d?.then || Math.round(ms(d.at) / 60_000) !== Math.round(e.atMs / 60_000)) { why.set(e.leadId, 'used up'); continue; }
      const { then, ...rest } = d;
      next.push({ ...rest, action: then.action, template: then.template, purpose: then.purpose, inDays: 0, at: run.at, rulesCover: 'none', todo: '',
        reason: short(`${d.action === 'wait' ? 'The wait is over' : 'No answer to the last step'}, nothing new: his saved next step. ${d.reason}`, 240) });
    }
    if (next.length) {
      const { error } = await admin.from('relay_settings').upsert(
        next.map((d) => ({ workspace_id: ws, key: planKey(d.leadId), value: JSON.stringify(d), updated_at: run.at })), { onConflict: 'workspace_id,key' });
      if (error) run.errors.push(`saved steps: ${error.message}`);
      else for (const d of next) { fresh.set(d.leadId, d); store.idx[d.leadId] = packIdx(store.idx[d.leadId].split('|')[0], d); run.fromMemory += 1; }
    }
  }

  // 2b. Who Claude reads now: what changed first, then new leads, then used-up plans; within each a fresh
  // team comment, then hot, highly eligible, eligible. Only as many as today's money allows.
  const kind: Record<Why, number> = { changed: 0, new: 1, 'used up': 2 };
  const rank = (l: Lead) => ((lastNote.get(l.id) || 0) > now - DAY ? -1 : l.stage === 'hot' ? 0 : l.eligibility === 'highly_eligible' ? 1 : l.eligibility === 'eligible' ? 2 : 3);
  const due = pool.filter((l) => why.has(l.id)).sort((a, b) => kind[why.get(a.id)!] - kind[why.get(b.id)!] || rank(a) - rank(b)
    || ms(convByLead.get(b.id)!.last_message_at) - ms(convByLead.get(a.id)!.last_message_at));
  run.due = due.length;
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }).format(new Date(now))) % 24;
  let room = 0;
  if (hour < 9 || hour >= 20) run.note = 'Oliver reads between 9am and 8pm IST';
  else {
    const spent = await spentToday(admin, ws, now);
    const left = Math.min(OLIVER_DAILY_USD - spent.oliver, DAILY_TARGET_USD - spent.total);
    room = Math.max(0, Math.floor(left / LEAD_USD));
    if (due.length && !room) run.note = `today's Claude budget is used ($${spent.total.toFixed(2)}); the rest tomorrow`;
  }
  const picks = due.slice(0, Math.min(PER_RUN, room));
  if (!picks.length) { run.ms = Date.now() - started; store.runs = [...store.runs, run].slice(-50); await savePlanner(admin, ws, store); await saveSummary(admin, ws, store, now, fresh); return run; }

  // The team lead's priorities: the Coach's (Arthur's) latest report tells the Planner (Oliver) what matters now.
  const coach = agents?.coach.slice(-1)[0];
  const priorities = coach?.focus?.length ? `\nThe team lead's priorities (from the Coach's report of ${coach.day}), to weigh when you choose and rank steps:\n${coach.focus.map((f) => `- ${f}`).join('\n')}` : '';

  // 3. The facts for each pick: everything the team knows.
  const pickConvs = picks.map((l) => convByLead.get(l.id)!);
  const leadIds = picks.map((l) => l.id);
  const [msgs, sent, meetings, calls, states, supp, idxRow, tpls, notes, got, eco] = await Promise.all([
    Promise.all(pickConvs.map((c) => admin.from('relay_messages')
      .select('conversation_id, direction, body, template_name, created_at, sent_by, media_type, template_values, status')
      .eq('conversation_id', c.id).eq('is_internal', false).order('created_at', { ascending: false }).limit(16)
      .then((r) => ((r.data || []) as Msg[]).reverse()))),
    admin.from('relay_automation_sent').select('lead_id, automation_key, ok, sent_at').in('lead_id', leadIds).eq('ok', true),
    admin.from('meetings').select('lead_id, status, starts_at, notes, completed_at, source, created_at').eq('workspace_id', ws).in('lead_id', leadIds),
    admin.from('ai_calls').select('lead_id, status, outcome, created_at, duration_s, summary, callback_note').in('lead_id', leadIds).neq('status', 'queued').eq('is_test', false),
    admin.from('relay_settings').select('key, value').eq('workspace_id', ws).in('key', pickConvs.map((c) => `ai:${c.id}`)),
    admin.from('relay_suppressions').select('phone_e164').eq('workspace_id', ws).in('phone_e164', pickConvs.map((c) => c.phone_e164)),
    admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', 'ai_index').maybeSingle(),
    admin.from('relay_templates').select('name, body, variable_count').eq('workspace_id', ws).order('name'),
    admin.from('notes').select('lead_id, body, author_id, created_at').in('lead_id', leadIds).order('created_at', { ascending: false }).limit(400),
    admin.from('relay_messages').select('conversation_id, template_name, created_at').in('conversation_id', pickConvs.map((c) => c.id)).eq('direction', 'out')
      .not('template_name', 'is', null).neq('status', 'failed').gte('created_at', new Date(now - 60 * DAY).toISOString()).limit(1000),
    ecosystemStatesByConv(admin, pickConvs.map((c) => c.id), now).catch(() => new Map()),
  ]);
  const queuedCalls = await admin.from('ai_calls').select('lead_id').in('lead_id', leadIds).eq('status', 'queued');
  const stopped = new Set(((supp.data || []) as { phone_e164: string }[]).map((r) => r.phone_e164));
  const stateOf = new Map<string, { status?: string; noChase?: { why: string }; verdict?: string }>();
  for (const r of (states.data || []) as { key: string; value: string }[]) { try { stateOf.set(r.key.slice(3), JSON.parse(r.value)); } catch { /* skip */ } }
  let followUps: Record<string, { step: number; lastAt?: string; since: string }> = {};
  let chased: Record<string, string> = {};
  try { const v = JSON.parse((idxRow.data as { value: string } | null)?.value || '{}'); followUps = v.followUps || {}; chased = v.chased || {}; } catch { /* empty */ }
  // Only templates the team can send as they are (a name at most): the ones that need more values are sent by their own agents.
  const tplRows = ((tpls.data || []) as { name: string; body: string | null; variable_count: number | null }[]).filter((t) => (t.variable_count ?? 1) <= 1);
  const catalogue = tplRows.map((t) => `- ${t.name}: ${short(t.body, 110)}`).join('\n');
  const SHAILEN = '04437409-d2e5-4587-b09d-5d0710062448';

  const describe = (l: Lead, i: number): string => {
    const c = convByLead.get(l.id)!;
    const m = msgs[i];
    const st = stateOf.get(c.id);
    const fu = followUps[c.id];
    type Mt = { lead_id: string; status: string; starts_at: string; notes: string | null; completed_at: string | null; source: string | null; created_at: string };
    const mts = ((meetings.data || []) as Mt[]).filter((x) => x.lead_id === l.id).sort((a, b) => ms(a.starts_at) - ms(b.starts_at));
    type Call = { lead_id: string; status: string; outcome: string | null; created_at: string; duration_s: number | null; summary: string | null; callback_note: string | null };
    const ac = ((calls.data || []) as Call[]).filter((x) => x.lead_id === l.id).sort((a, b) => ms(a.created_at) - ms(b.created_at));
    const autos = ((sent.data || []) as { lead_id: string; automation_key: string; sent_at: string }[]).filter((x) => x.lead_id === l.id)
      .sort((a, b) => ms(a.sent_at) - ms(b.sent_at)).map((x) => `${x.automation_key} ${ago(x.sent_at, now)}`);
    const tplGot = ((got.data || []) as { conversation_id: string; template_name: string; created_at: string }[]).filter((x) => x.conversation_id === c.id)
      .sort((a, b) => ms(a.created_at) - ms(b.created_at));
    const lastAuto = tplGot.length ? tplGot[tplGot.length - 1].created_at : null;
    const ns = ((notes.data || []) as { lead_id: string; body: string; author_id: string | null; created_at: string }[]).filter((x) => x.lead_id === l.id).slice(0, 6).reverse();
    const windowOpen = c.last_inbound_at && now - ms(c.last_inbound_at) < DAY;
    const australia = (l.tags || []).includes('australia');
    const cvDoc = m.some((x) => x.direction === 'in' && x.media_type === 'document');
    const linkedin = LINKEDIN_RE.test(l.profile_text || '') || m.some((x) => x.direction === 'in' && LINKEDIN_RE.test(x.body || ''));
    const profileSeen = hasProfile(l) || cvDoc;
    const form = formLine(l.intake);
    const held = heldByEcosystem(eco.get(c.id), now);
    const lines = [
      `[L${i + 1}] ${l.full_name || 'Unknown'} · ${indianMobile(c.phone_e164) ? 'Indian mobile' : `number ${c.phone_e164.slice(0, 3)}…`}${l.email ? '' : ' · no email on file'}`,
      `Interest: ${australia ? `Australian PR (Australia check: ${(l.tags || []).find((t) => t.startsWith('aus_')) || 'not assessed yet'})` : /ifv|innovator/i.test(l.visa_type || '') ? 'UK Innovator Founder Visa' : 'UK Global Talent Visa'}; field on the form: ${l.industry || 'not given'}; source ${l.source || 'unknown'}; tags ${(l.tags || []).join(', ') || 'none'}; added ${ago(l.created_at, now)}.`,
      l.created_by ? 'ADDED BY HAND by the team, who already know them: never ask for a CV or profile.' : '',
      form ? `Form answers: ${form}.` : 'Form answers: none.',
      `CRM stage ${l.stage}; eligibility ${ELIGIBILITY_LABEL(l)}; CV received: ${profileSeen ? 'yes' : 'no'}; LinkedIn shared: ${linkedin ? 'yes' : 'no'}${l.is_spotlight || c.spotlight ? '; starred by the team' : ''}.`,
      l.profile_text ? `Profile notes: ${short(l.profile_text, 260)}` : '',
      `WhatsApp: last message ${ago(c.last_message_at, now)} (${c.last_direction === 'in' ? 'from them' : 'from us'}); their last reply ${ago(c.last_inbound_at, now)}; 24h window ${windowOpen ? 'OPEN' : 'closed'}; last template ${ago(lastAuto, now)}${held ? '; Meta is limiting marketing messages to them right now' : ''}.`,
      `STOP: ${stopped.has(c.phone_e164) ? 'YES' : 'no'}. James in this chat: ${st?.status || 'active'}${st?.noChase ? `; stopped chasing because "${short(st.noChase.why, 80)}"` : ''}.`,
      `James's call-booking chase: ${fu ? `on it, ${fu.step} of 7 sent, last ${ago(fu.lastAt || fu.since, now)}` : chased[c.id] ? `finished ${ago(chased[c.id], now)}` : 'never'}.`,
      `Calls with Shailen: ${mts.length ? mts.map((x) => `${x.status}${x.status === 'upcoming' && ms(x.starts_at) < now ? ' (time has passed)' : ''} ${fmtIst(x.starts_at)}${x.source ? ` via ${x.source}` : ''}${x.notes ? ` — notes: "${short(x.notes, 160)}"` : ''}`).join('; ') : 'none'}.`,
      `Riya's phone calls: ${ac.length ? ac.map((x) => `${x.outcome || x.status} ${ago(x.created_at, now)}${x.summary ? ` — "${short(x.summary, 170)}"` : ''}${x.callback_note ? ` (note: ${short(x.callback_note, 90)})` : ''}`).join('; ') : 'none'}${((queuedCalls.data || []) as { lead_id: string }[]).some((x) => x.lead_id === l.id) ? '; one queued now' : ''}.`,
      `Team comments: ${ns.length ? ns.map((x) => `[${ago(x.created_at, now)} ${x.author_id === SHAILEN ? 'Shailen' : x.author_id ? 'team' : 'system'}] ${short(x.body, 200)}`).join(' | ') : 'none'}.`,
      `Templates received (60 days): ${tplGot.map((x) => `${x.template_name} ${ago(x.created_at, now)}`).join(', ') || 'none'}. Automations: ${autos.slice(-8).join(', ') || 'none'}.`,
      `Chat, oldest to newest (last ${m.length}):`,
      ...m.map((x) => `  [${ago(x.created_at, now)} ${x.direction === 'in' ? 'THEM' : x.template_name ? `US template ${x.template_name}` : x.template_values?.ai ? 'US James' : x.sent_by ? 'US team' : 'US auto'}${x.media_type ? ` ${x.media_type}` : ''}${x.status === 'failed' ? ' FAILED' : ''}] ${short(x.body, 200)}`),
    ];
    facts.set(l.id, { indian: indianMobile(c.phone_e164), australia, cv: profileSeen || linkedin });
    return lines.filter(Boolean).join('\n');
  };
  const facts = new Map<string, { indian: boolean; australia: boolean; cv: boolean }>();

  // 4. Ask Claude, a batch at a time, all batches together.
  const batches: Lead[][] = [];
  for (let i = 0; i < picks.length; i += BATCH) batches.push(picks.slice(i, i + BATCH));
  const client = new Anthropic({ maxRetries: 0, timeout: Math.min(THINK_TIMEOUT_MS, Math.max(5_000, opts.deadlineMs - (Date.now() - started) - 3_000)) });
  const today = istDay(now);
  if (store.usage?.day !== today) store.usage = { day: today, calls: 0, input: 0, output: 0, cached: 0 };
  const nowText = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(now));

  let cost = 0;
  const read = async (batch: Lead[]) => {
    const offset = picks.indexOf(batch[0]);
    const text = [`Now: ${nowText} IST. Decide the next step for each of these ${batch.length} leads.${priorities}`, ...batch.map((l, j) => describe(l, offset + j))].join('\n\n');
    try {
      const res = await client.beta.messages.create({
        model: SAVER_MODEL,
        max_tokens: 5000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'low', format: { type: 'json_schema', schema: PLAN_SCHEMA as unknown as Record<string, unknown> } },
        system: [
          { type: 'text', text: PLANNER_PLAYBOOK },
          { type: 'text', text: `# The template catalogue (approved WhatsApp templates)\n${catalogue}\n\n${SAVER_QUICK}`, cache_control: { type: 'ephemeral', ttl: '1h' } },
        ],
        messages: [{ role: 'user', content: text }],
      }, { timeout: Math.min(THINK_TIMEOUT_MS, Math.max(5_000, opts.deadlineMs - (Date.now() - started) - 1_500)) });
      store.usage!.calls += 1;
      store.usage!.input += res.usage.input_tokens; store.usage!.output += res.usage.output_tokens;
      store.usage!.cached += res.usage.cache_read_input_tokens ?? 0;
      cost += usd(res.model, { input: res.usage.input_tokens, output: res.usage.output_tokens, cached: res.usage.cache_read_input_tokens, written: res.usage.cache_creation_input_tokens });
      store.askedAt = new Date(now).toISOString();
      if (res.stop_reason !== 'end_turn') { run.errors.push(`batch stopped: ${res.stop_reason}`); return; }
      const parsed = JSON.parse(res.content.map((b) => (b.type === 'text' ? b.text : '')).join('')) as { decisions: RawDecision[] };
      const templates = new Set(tplRows.map((t) => t.name).concat(((tpls.data || []) as { name: string }[]).some((t) => t.name === 'qq1') ? ['qq1'] : []));
      for (const d of parsed.decisions || []) {
        const n = Number(String(d.lead).replace(/\D/g, '')) - 1;
        const l = picks[n];
        if (!l || !batch.includes(l) || !PLAN_ACTIONS.includes(d.action)) continue;
        const c = convByLead.get(l.id)!;
        const template = d.template && templates.has(d.template) ? d.template : '';
        const f = facts.get(l.id);
        const decision: PlanDecision = {
          leadId: l.id, convId: c.id, name: l.full_name || 'Unknown',
          action: d.action, template, inDays: Math.max(0, Math.min(90, Math.round(Number(d.in_days) || 0))),
          priority: (['high', 'medium', 'low'].includes(d.priority) ? d.priority : 'low') as PlanDecision['priority'],
          stage: STAGES.includes(d.stage as (typeof STAGES)[number]) ? d.stage : 'new',
          reason: short(d.reason, 240) + (d.template && !template ? ` (it named "${short(d.template, 30)}", which is not an approved template)` : ''),
          rulesCover: short(d.rules_cover, 30) || 'none',
          at: run.at,
          group: (GROUPS as readonly string[]).includes(d.group) ? (d.group as Group) : '',
          purpose: d.action === 'ai_call' ? (f?.australia ? 'aus' : d.purpose === 'profile' || d.purpose === 'book' ? d.purpose : f?.cv ? 'book' : 'profile') : '',
          todo: short(d.todo, 140),
          indian: f?.indian, australia: f?.australia, cv: f?.cv,
        };
        const then = thenOf(d, templates, f);
        if (then) decision.then = then;
        fresh.set(l.id, decision);
        store.idx[l.id] = packIdx(sig(l), decision);
        run.decided += 1;
      }
    } catch (e) {
      run.errors.push(e instanceof Error ? e.message.slice(0, 160) : 'batch failed');
    }
  };
  // The instructions are cached for an hour. After a longer gap the first call writes the cache and the
  // others wait for it, instead of all of them paying for it.
  const cold = now - ms(store.askedAt) > 50 * 60_000;
  if (cold) await read(batches[0]);
  const rest = cold ? batches.slice(1) : batches;
  if (Date.now() - started < opts.deadlineMs - THINK_TIMEOUT_MS || !cold) await Promise.all(rest.map(read));
  await addCost(admin, ws, 'oliver', cost, now);
  store.usage!.usd = (store.usage!.usd || 0) + cost;

  // One small row per decided lead, then the index, then the summary the team reads.
  for (const [id, d] of fresh) if (!picks.some((l) => l.id === id)) { fromMemory.set(id, d); fresh.delete(id); }   // saved already in step 2a
  if (fresh.size) {
    const at = new Date().toISOString();
    // What Oliver thought before, so the CRM only gets a note when his view changes.
    const before = await loadDecisions(admin, ws, [...fresh.keys()]).catch(() => new Map<string, PlanDecision>());
    const { error } = await admin.from('relay_settings').upsert(
      [...fresh.values()].map((d) => ({ workspace_id: ws, key: planKey(d.leadId), value: JSON.stringify(d), updated_at: at })), { onConflict: 'workspace_id,key' });
    if (error) { run.errors.push(`saving decisions: ${error.message}`); for (const id of fresh.keys()) delete store.idx[id]; fresh.clear(); run.decided = 0; }
    else await noteChanges(admin, ws, fresh, before, now);
  }
  store.changed = changed.filter((id) => !fresh.has(id));
  run.ms = Date.now() - started;
  store.runs = [...store.runs, run].slice(-50);
  await savePlanner(admin, ws, store);
  for (const [id, d] of fromMemory) if (!fresh.has(id)) fresh.set(id, d);
  await saveSummary(admin, ws, store, now, fresh).catch((e) => { console.error('[planner] summary', e); });
  return run;
}

type RawDecision = { lead: string; group: string; action: PlanAction; purpose: string; template: string; in_days: number; priority: string; stage: string; todo: string; reason: string; rules_cover: string; then_action: string; then_template: string; then_purpose: string; then_in_days: number };

const THEN_ACTIONS = ['none', 'send_template', 'qualify', 'ai_call', 'chase', 'nurture', 'stop'] as const;
/** The saved follow-on step, when Oliver gave a usable one. */
function thenOf(d: RawDecision, templates: Set<string>, f: { indian: boolean; australia: boolean; cv: boolean } | undefined): ThenStep | null {
  if (!THEN_ACTIONS.includes(d.then_action as (typeof THEN_ACTIONS)[number]) || d.then_action === 'none' || ['stop', 'nurture', 'team', 'reply_now'].includes(d.action)) return null;
  const action = d.then_action as PlanAction;
  if (action === 'send_template' && !templates.has(d.then_template)) return null;
  if (action === 'send_template' && d.action === 'send_template' && d.then_template === d.template) return null;
  if (action === 'ai_call' && (!f?.indian || d.action === 'ai_call')) return null;
  if (action === 'chase' && (f?.australia || d.action === 'chase')) return null;
  if (f?.australia && ['send_template', 'qualify', 'nurture'].includes(action)) return null;
  return {
    action, template: action === 'send_template' ? d.then_template : '',
    purpose: action !== 'ai_call' ? '' : f?.australia ? 'aus' : d.then_purpose === 'profile' || d.then_purpose === 'book' ? d.then_purpose : f?.cv ? 'book' : 'profile',
    inDays: d.action === 'wait' ? 0 : Math.max(1, Math.min(60, Math.round(Number(d.then_in_days) || 0) || 3)),
  };
}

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
        required: ['lead', 'group', 'action', 'purpose', 'template', 'in_days', 'priority', 'stage', 'todo', 'reason', 'rules_cover', 'then_action', 'then_template', 'then_purpose', 'then_in_days'],
        properties: {
          lead: { type: 'string' },
          group: { type: 'string', enum: [...GROUPS] },
          action: { type: 'string', enum: [...PLAN_ACTIONS] },
          purpose: { type: 'string', enum: ['book', 'profile', 'aus', ''] },
          todo: { type: 'string' },
          template: { type: 'string' },
          in_days: { type: 'integer' },
          priority: { type: 'string', enum: ['high', 'medium', 'low'] },
          stage: { type: 'string', enum: [...STAGES] },
          reason: { type: 'string' },
          rules_cover: { type: 'string' },
          then_action: { type: 'string', enum: [...THEN_ACTIONS] },
          then_template: { type: 'string' },
          then_purpose: { type: 'string', enum: ['book', 'profile', 'aus', ''] },
          then_in_days: { type: 'integer' },
        },
      },
    },
  },
} as const;

// ---- Oliver's view on the lead in the CRM (21 Dec 2026) ---------------------------
// Only while Oliver is switched on, and only when his group or next step for
// the lead changes: "21 Dec · Oliver: Good field but no CV or LinkedIn yet. …
// Next: Harriet asks for their profile."
const GROUP_NOTE: Record<string, string> = {
  A_eligible: 'Eligible, no call booked yet.', B_after_call: 'Had the call with Shailen, deciding.',
  C_no_cv: 'Good field but no CV or LinkedIn yet.', D_missed: 'Missed their call.',
  E_new_or_active: 'New or in an active chat.', F_not_now: 'Not now.', G_not_fit: 'Not a fit.', H_closed: 'Closed.',
};
function nextNote(d: PlanDecision): string {
  const days = d.inDays > 0 ? ` in ${d.inDays} day${d.inDays === 1 ? '' : 's'}` : '';
  switch (d.action) {
    case 'chase': return `James chases them on WhatsApp to book the call${days}.`;
    case 'ai_call': return `Riya calls them${d.purpose === 'profile' ? ' for their profile' : d.purpose === 'aus' ? ' (Australia script)' : ' to book the call'}${days}.`;
    case 'qualify': return `Harriet asks for their profile${days}.`;
    case 'nurture': return 'Emily keeps in touch every 14 days.';
    case 'send_template': return `send ${d.template || 'a message'}${days}.`;
    case 'reply_now': return 'James replies now.';
    case 'team': return `Shailen: ${d.todo || 'needs a personal touch'}.`;
    case 'wait': return `wait${days || ' for now'}.`;
    case 'stop': return 'no more messages.';
    default: return `${d.action}${days}.`;
  }
}
async function noteChanges(admin: SupabaseClient, ws: string, fresh: Map<string, PlanDecision>, before: Map<string, PlanDecision>, now: number): Promise<void> {
  try {
    const { data } = await admin.from('relay_automations').select('enabled').eq('workspace_id', ws).eq('key', 'agent_oliver').maybeSingle();
    if (!(data as { enabled: boolean } | null)?.enabled) return;                   // trial: the Team page shows it, the CRM does not
    for (const d of fresh.values()) {
      const p = before.get(d.leadId);
      if (p && p.group === d.group && p.action === d.action && p.template === d.template) continue;
      const group = (d.group && GROUP_NOTE[d.group]) || '';
      const cv = d.cv === false && d.group !== 'C_no_cv' ? ' No CV or LinkedIn yet.' : '';
      const reason = d.reason.length > 170 ? `${d.reason.slice(0, 169)}…` : d.reason;
      await agentNote(admin, ws, d.leadId, 'Oliver', `${group}${cv} ${reason} Next: ${nextNote(d)}`.trim(), now);
    }
  } catch { /* notes never stop the planner */ }
}
