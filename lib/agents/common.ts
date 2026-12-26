// =============================================================================
// SALES AGENTS — shared pieces (phase 2, Shailen, 16 Dec 2026).
// -----------------------------------------------------------------------------
// The Show-up & After-call agent, the Nurture agent and the Coach share: their
// store (relay_settings key "agents"), the safety checks every send must pass,
// the claim-then-send discipline (the relay_automation_sent row IS the lock),
// and the Claude call. Every agent is switched OFF until Shailen turns it on.
// =============================================================================
import Anthropic from '@anthropic-ai/sdk';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AI_MODEL } from '@/lib/ai/brain';
import { NO_CHASE_RE } from '@/lib/ai/engine';
import { addCost, usd, SAVER_MODEL } from '@/lib/ai/cost';
import { loadState } from '@/lib/ai/store';
import { agentNote } from '@/lib/team/notes';
import { ecosystemStatesByConv, heldByEcosystem } from '@/lib/automation/ecosystem';
import { sendTemplateToLead } from '@/lib/send-template';
import type { RunContext } from '@/lib/automation/run-context';

export type Admin = SupabaseClient;
export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const AGENTS_KEY = 'agents';
export const AGENTS_LOCK_KEY = 'agents_lock';
/** No agent sends to someone who got any automated message in the last 20 hours. */
export const CROSS_ENGINE_GAP_MS = 20 * HOUR;
export const CLOSED_STAGES = new Set(['won', 'invoice_sent', 'junk', 'lost']);

export const RULE = { noShow: 'agent_noshow', afterCall: 'agent_aftercall', nurture: 'agent_nurture', screener: 'agent_screener', oliver: 'agent_oliver', australia: 'agent_australia', ausEmail: 'aus_email', metaEmail: 'meta_block_email', offers: 'agent_offers' } as const;
export type AgentRuleKey = (typeof RULE)[keyof typeof RULE];
export const AGENT_RULE_KEYS: AgentRuleKey[] = [RULE.noShow, RULE.afterCall, RULE.nurture, RULE.screener, RULE.oliver, RULE.australia, RULE.ausEmail, RULE.metaEmail, RULE.offers];

export const ms = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : 0);
export const istDay = (now: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(now));
export const istHour = (now: number) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }).format(new Date(now))) % 24;
export const short = (s: string | null | undefined, n: number) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
export const ago = (iso: string | null | undefined, now: number) => {
  if (!iso) return 'never';
  const d = (now - ms(iso)) / DAY;
  return d < 1 / 24 ? 'just now' : d < 1 ? `${Math.round(d * 24)}h ago` : `${Math.round(d)}d ago`;
};

// ---- the store ------------------------------------------------------------------
export interface AgentActivity { at: string; agent: 'showup' | 'aftercall' | 'nurture' | 'coach' | 'screener'; name: string; conv: string | null; leadId: string | null; note: string }
export interface NoteRead { kind: 'follow_up' | 'callback' | 'stop'; todo: string; why: string; at: string }
export interface TodoItem { leadId: string; conv: string | null; name: string; what: string; due: string | null; meetingId: string; at: string; by?: 'charlotte' | 'oliver' }
export interface NurtureItem { leadId: string; conv: string; phone: string; name: string; template: string; reason: string }
export interface CoachReport {
  at: string; day: string;
  headline: string; story: string;
  wins: string[];
  leaks: { problem: string; evidence: string; fix: string; owner: string }[];
  templates: string[];
  focus: string[];
  numbers: Record<string, number | string>;
}
export interface AgentsStore {
  notes: Record<string, NoteRead>;               // meetingId → what the call notes say
  todo: TodoItem[];                              // things only Shailen can do (callbacks promised on calls)
  nurture?: { day: string; queue: NurtureItem[]; sent: number; built: number; picked: NurtureItem[] };
  /** Emily's wake-up messages for today (lib/agents/wakeup.ts). */
  wake?: { day: string; queue: NurtureItem[]; sent: number };
  /** Emily's offers for today: £1,000, 50-50 and Australia 189/190 (lib/agents/offers.ts). */
  offers?: import('./offers').OfferStore;
  coach: CoachReport[];
  /** The Coach's gathered brief, waiting for the next run to be written up (see coach.ts). */
  coachPrep?: { at: string; user: string; numbers: Record<string, number | string> };
  /** Reply rates per template (last 30 days), refreshed by the Coach; the Nurture agent uses them. */
  templateStats?: { day: string; t: Record<string, { sent: number; delivered: number; replied: number }> };
  activity: AgentActivity[];
  /** George's requests to Riya (missed call / silent after the call, WhatsApp unanswered). */
  asks?: { leadId: string; conv: string | null; name: string; why: string; at: string; done?: string; refused?: string }[];
  /** Hand-overs between agents that actually happened (the Team channel). */
  handoffs?: { at: string; from: string; to: string; leadId: string; conv: string | null; name: string; why: string }[];
  /** Oliver's AI-call decisions already looked at by the hand-over step: leadId → decision time. */
  seen?: Record<string, string>;
  /** What George has lined up, refreshed every run, for the Team page. */
  lineup?: { at: string; showup: { name: string; what: string; leadId: string }[] };
  usage?: { day: string; calls: number; input: number; output: number; cached: number };
  /** Charlotte's call screening, by meeting id (lib/agents/screener.ts). */
  screen?: Record<string, import('./screener').ScreenEntry>;
  /** Charlotte's last run, for the Team page. */
  screenRun?: { at: string; shadow: boolean; checked: number; skipped: string[] };
  /** Oliver's steps carried out (or, in trial mode, what he would do): lib/planner/act.ts. */
  oliver?: import('@/lib/planner/act').OliverStore;
  /** Lucy's Australia journey after James's check (lib/aus/journey.ts). */
  aus?: import('@/lib/aus/journey').AusStore;
}
const emptyStore = (): AgentsStore => ({ notes: {}, todo: [], coach: [], activity: [] });

export async function loadAgents(admin: Admin, ws: string): Promise<AgentsStore> {
  const { data, error } = await admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', AGENTS_KEY).maybeSingle();
  if (error) throw new Error(`agents: ${error.message}`);
  const raw = (data as { value: string } | null)?.value;
  if (!raw) return emptyStore();
  try { return { ...emptyStore(), ...(JSON.parse(raw) as Partial<AgentsStore>) }; } catch { return emptyStore(); }
}
export async function saveAgents(admin: Admin, ws: string, s: AgentsStore): Promise<void> {
  s.activity = s.activity.slice(-300);
  s.coach = s.coach.slice(-14);
  s.todo = s.todo.slice(-200);
  s.asks = (s.asks || []).slice(-150);
  s.handoffs = (s.handoffs || []).slice(-200);
  const { error } = await admin.from('relay_settings').upsert(
    { workspace_id: ws, key: AGENTS_KEY, value: JSON.stringify(s), updated_at: new Date().toISOString() },
    { onConflict: 'workspace_id,key' },
  );
  if (error) throw new Error(`agents save: ${error.message}`);
  const spend = pendingSpend.get(s);
  if (spend) { pendingSpend.delete(s); await addCost(admin, ws, 'agents', spend, Date.now()); }
  const q = pendingNotes.get(s);
  if (q?.length) { pendingNotes.delete(s); for (const n of q) await agentNote(admin, ws, n.leadId, n.agent, n.text, n.at); }
}

// ---- the rules (one relay_automations row per agent) ------------------------------
export interface AgentRule { key: AgentRuleKey; enabled: boolean; cap: number; activatedAt: string | null }
export async function loadRules(admin: Admin, ws: string): Promise<Map<AgentRuleKey, AgentRule>> {
  const { data, error } = await admin.from('relay_automations').select('key, enabled, daily_cap, activated_at').eq('workspace_id', ws).in('key', AGENT_RULE_KEYS);
  if (error) throw new Error(`agent rules: ${error.message}`);
  return new Map(((data || []) as { key: AgentRuleKey; enabled: boolean; daily_cap: number | null; activated_at: string | null }[])
    .map((r) => [r.key, { key: r.key, enabled: !!r.enabled, cap: Number(r.daily_cap) || 30, activatedAt: r.activated_at }]));
}
/** Messages an agent has sent today (all its keys start with the rule key). */
export async function sentToday(admin: Admin, ws: string, rule: AgentRuleKey, now: number): Promise<number> {
  const midnight = new Date(`${istDay(now)}T00:00:00+05:30`).toISOString();
  const { count } = await admin.from('relay_automation_sent').select('id', { count: 'exact', head: true })
    .eq('workspace_id', ws).like('automation_key', `${rule}%`)
    .not('automation_key', 'like', `${RULE.nurture}:wake%`)                          // the wake-ups have a limit of their own
    .eq('ok', true).gte('sent_at', midnight);
  return count ?? 0;
}

// ---- the safety checks, read fresh right before a send ----------------------------
export interface Person { leadId: string; conv: string; phone: string; name: string }
/**
 * Returns why this person must NOT get an automated message now, or null when
 * it is safe. Every agent asks this immediately before it claims and sends.
 */
export async function blockedReason(admin: Admin, ws: string, p: Person, now: number, opts: { followUps: Record<string, unknown>; auto?: 'ignoreInvite' | 'ignore'; /** Only for the people Shailen chose for the Australia message: their lead sits in Junk. */ allowJunk?: boolean }): Promise<string | null> {
  const [leadRes, suppRes, stateRow, autoRes, saidRes, eco] = await Promise.all([
    admin.from('leads').select('stage, retired_at').eq('id', p.leadId).maybeSingle(),
    admin.from('relay_suppressions').select('id').eq('workspace_id', ws).eq('phone_e164', p.phone).limit(1),
    loadState(admin, ws, p.conv),
    admin.from('relay_messages').select('id, body').eq('conversation_id', p.conv).eq('direction', 'out').is('sent_by', null)
      .neq('status', 'failed').gte('created_at', new Date(now - CROSS_ENGINE_GAP_MS).toISOString()).limit(20),
    admin.from('relay_messages').select('body').eq('conversation_id', p.conv).eq('direction', 'in').not('body', 'is', null)
      .order('created_at', { ascending: false }).limit(40),
    ecosystemStatesByConv(admin, [p.conv], now),
  ]);
  const lead = leadRes.data as { stage: string | null; retired_at: string | null } | null;
  if (!lead || lead.retired_at) return 'lead not in the CRM';
  if (lead.stage && CLOSED_STAGES.has(lead.stage) && !(opts.allowJunk && lead.stage === 'junk')) return `stage ${lead.stage}`;
  if ((suppRes.data || []).length) return 'said STOP';
  if (stateRow.noChase) return 'said no / not now';
  if (stateRow.status !== 'active') return 'the Assistant handed this chat to the team';
  if (opts.followUps[p.conv]) return 'the Assistant is already chasing them for a call';
  if (((saidRes.data || []) as { body: string }[]).some((m) => NO_CHASE_RE.test(m.body || ''))) return 'said no / not now';
  // The WhatsApp Channel invite is not a follow-up: it must not hold the Australia chase back (Shailen, 23 Dec 2026).
  const autos = ((autoRes.data || []) as { body: string | null }[]).filter((m) => !(opts.auto === 'ignoreInvite' && /official WhatsApp Channel/i.test(m.body || '')));
  if (opts.auto !== 'ignore' && autos.length) return 'got an automated message in the last 20 hours';
  // Meta's limit is on templates; an answer inside the open 24-hour chat ('ignore') is not held by it.
  if (opts.auto !== 'ignore' && heldByEcosystem(eco.get(p.conv), now)) return 'Meta is limiting messages to them for now';
  return null;
}

/**
 * Claim, send, record. The insert IS the lock: the unique index on
 * (workspace, automation_key, phone) means a second run can never send the
 * same step twice. Returns true when WhatsApp accepted it (or may have).
 */
export async function claimAndSend(
  admin: Admin, durable: Admin, ctx: RunContext, ws: string,
  p: Person & { visaType?: string | null }, key: string, template: string, meetingId: string | null,
  opts: { headerPath?: string } = {},
): Promise<{ sent: boolean; error?: string }> {
  if (!ctx.takeSend()) return { sent: false, error: 'run budget' };
  const { data: claim, error: claimErr } = await durable.from('relay_automation_sent')
    .insert({ workspace_id: ws, automation_key: key, lead_id: p.leadId, phone_e164: p.phone, method: 'template', detail: template, ok: false, error: 'in flight', attempts: 1, meeting_id: meetingId })
    .select('id').single();
  if (claimErr || !claim) { ctx.giveBackSend(); return { sent: false, error: 'already claimed' }; }
  const r = await sendTemplateToLead(admin, {
    workspaceId: ws, conversationId: p.conv, phoneE164: p.phone, templateName: template, language: 'en',
    lead: { full_name: p.name, visa_type: p.visaType ?? null },
    ...(opts.headerPath ? { headerPath: opts.headerPath } : {}),
  }, ctx);
  await durable.from('relay_automation_sent').update({
    ok: r.ok, error: r.ok ? null : r.timedOut ? 'delivery unknown (timeout)' : (r.error || 'send failed').slice(0, 300),
  }).eq('id', (claim as { id: string }).id);
  return { sent: r.ok || !!r.timedOut, error: r.ok ? undefined : r.error || undefined };
}

// ---- Claude ---------------------------------------------------------------------------
/** One structured Claude call (Sonnet, 26 Dec 2026: half the price; `strong` keeps Opus for the few decisions that cancel a call; server-side fallback, strict JSON schema, cached system prompt). */
export async function askClaude<T>(store: AgentsStore, now: number, opts: {
  system: string; user: string; schema: Record<string, unknown>; maxTokens: number; timeoutMs: number; effort?: 'low' | 'medium' | 'high'; strong?: boolean;
}): Promise<T> {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set');
  const client = new Anthropic({ maxRetries: 0, timeout: opts.timeoutMs });
  const res = await client.beta.messages.create({
    model: opts.strong ? AI_MODEL : SAVER_MODEL,
    max_tokens: opts.maxTokens,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: opts.effort ?? 'low', format: { type: 'json_schema', schema: opts.schema } },
    system: [{ type: 'text', text: opts.system, cache_control: { type: 'ephemeral', ttl: '1h' } }],
    messages: [{ role: 'user', content: opts.user }],
  });
  const day = istDay(now);
  if (store.usage?.day !== day) store.usage = { day, calls: 0, input: 0, output: 0, cached: 0 };
  store.usage.calls += 1;
  store.usage.input += res.usage.input_tokens;
  store.usage.output += res.usage.output_tokens;
  store.usage.cached += res.usage.cache_read_input_tokens ?? 0;
  pendingSpend.set(store, (pendingSpend.get(store) || 0) + usd(res.model, { input: res.usage.input_tokens, output: res.usage.output_tokens, cached: res.usage.cache_read_input_tokens, written: res.usage.cache_creation_input_tokens }));
  if (res.stop_reason !== 'end_turn') throw new Error(`Claude stopped: ${res.stop_reason}`);
  return JSON.parse(res.content.map((b) => (b.type === 'text' ? b.text : '')).join('')) as T;
}

export function log(store: AgentsStore, a: Omit<AgentActivity, 'at'>, now: number) {
  store.activity.push({ ...a, at: new Date(now).toISOString() });
  // The same line goes on the lead in the CRM when the store is saved (21 Dec 2026).
  const who = NOTE_AGENT[a.agent];
  if (who && a.leadId) { const q = pendingNotes.get(store) ?? []; q.push({ leadId: a.leadId, agent: who, text: a.note, at: now }); pendingNotes.set(store, q); }
}
/** Which teammate signs the CRM note for each kind of activity (the coach writes none). */
const NOTE_AGENT: Partial<Record<AgentActivity['agent'], string>> = { showup: 'George', aftercall: 'George', nurture: 'Emily', screener: 'Charlotte' };
/** Dollars spent on Claude in this run, booked when the store is saved. */
const pendingSpend = new WeakMap<AgentsStore, number>();
/** Notes waiting for saveAgents; kept off the stored JSON on purpose. */
const pendingNotes = new WeakMap<AgentsStore, { leadId: string; agent: string; text: string; at: number }[]>();
