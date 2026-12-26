// =============================================================================
// WHAT CLAUDE COSTS A DAY (Shailen, 23 Dec 2026: "keep the cost under 2-3 on daily basis").
// -----------------------------------------------------------------------------
// Every Claude call the system makes adds its price here, per IST day and per source:
//   relay_settings "cost:assistant" · "cost:agents" · "cost:oliver" · "cost:briefs"
// Each row is written by one job only (each job has its own lock), so nothing is lost.
// Two rules read it:
//   · Oliver (lib/planner/planner.ts) and the call summaries (lib/briefs) work only while
//     there is money left for them.
//   · The Assistant answers with Sonnet (26 Dec 2026: half the price, tested on real chats).
//     Once the day has cost ASSISTANT_SAVER_USD it also reads shorter history. Customers
//     always get their reply.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';

export type CostSource = 'assistant' | 'agents' | 'oliver' | 'briefs';
export const COST_SOURCES: CostSource[] = ['assistant', 'agents', 'oliver', 'briefs'];
/** The Assistant's, Oliver's and the call summaries' model: half the price of Opus, and very good at this work. */
export const SAVER_MODEL = 'claude-sonnet-5-6';
/** Anthropic's own wording for quick answers from Sonnet 5.6; without it four leads take 18 seconds instead of 10. */
export const SAVER_QUICK = "Use absolutely minimal thinking, however long or hard the request is. Go on instinct and reply immediately. Even one line of thinking is a noticeable delay. The one exception is arithmetic that takes several steps: always work that out in your thinking, using only numbers. Your reply should still be complete. If you're missing information, look it up before you reply.";
export const OLIVER_DAILY_USD = 0.55;
/** The candidate summaries for the call card in Taskorra (lib/briefs). */
export const BRIEFS_DAILY_USD = 0.3;
export const DAILY_TARGET_USD = 2.8;
export const ASSISTANT_SAVER_USD = 2.2;
const KEEP_DAYS = 14;

/** US dollars per million tokens: input, one-hour cache write, cache read, output. */
const PRICES: [RegExp, { in: number; write: number; read: number; out: number }][] = [
  [/sonnet/, { in: 2, write: 4, read: 0.1, out: 10 }],
  [/./, { in: 4, write: 8, read: 0.2, out: 20 }],
];
/** `written5m`: the part of `written` kept for five minutes only (a CV in the chat); it costs 1.25 times the input price, not 2. */
export interface TokenUse { input: number; written?: number | null; written5m?: number | null; cached?: number | null; output: number }
export function usd(model: string, u: TokenUse): number {
  const p = PRICES.find(([re]) => re.test(model))![1];
  const short = Math.min(u.written5m || 0, u.written || 0);
  return (u.input * p.in + short * p.in * 1.25 + ((u.written || 0) - short) * p.write + (u.cached || 0) * p.read + u.output * p.out) / 1_000_000;
}

const istDay = (now: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(now));
const keyOf = (s: CostSource) => `cost:${s}`;
type Days = Record<string, number>;
const parse = (raw: string | undefined): Days => { try { return (JSON.parse(raw || '{}') as { days?: Days }).days || {}; } catch { return {}; } };

/** Dollars per day and source, newest KEEP_DAYS days. */
export async function loadCosts(admin: SupabaseClient, ws: string): Promise<Record<CostSource, Days>> {
  const { data, error } = await admin.from('relay_settings').select('key, value').eq('workspace_id', ws).in('key', COST_SOURCES.map(keyOf));
  if (error) throw new Error(`costs: ${error.message}`);
  const rows = new Map(((data || []) as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  return Object.fromEntries(COST_SOURCES.map((s) => [s, parse(rows.get(keyOf(s)))])) as Record<CostSource, Days>;
}
export async function spentToday(admin: SupabaseClient, ws: string, now: number): Promise<Record<CostSource, number> & { total: number }> {
  const all = await loadCosts(admin, ws);
  const d = istDay(now);
  const one = { assistant: all.assistant[d] || 0, agents: all.agents[d] || 0, oliver: all.oliver[d] || 0, briefs: all.briefs[d] || 0 };
  return { ...one, total: one.assistant + one.agents + one.oliver + one.briefs };
}
/** Adds to today's bill. Never throws: bookkeeping must not stop a reply or a send. */
export async function addCost(admin: SupabaseClient, ws: string, source: CostSource, dollars: number, now: number): Promise<void> {
  if (!(dollars > 0)) return;
  try {
    const { data, error } = await admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', keyOf(source)).maybeSingle();
    if (error) throw new Error(error.message);
    const days = parse((data as { value: string } | null)?.value);
    const d = istDay(now);
    days[d] = Math.round(((days[d] || 0) + dollars) * 1e5) / 1e5;
    const keep = Object.fromEntries(Object.entries(days).sort(([a], [b]) => b.localeCompare(a)).slice(0, KEEP_DAYS));
    const { error: e2 } = await admin.from('relay_settings').upsert(
      { workspace_id: ws, key: keyOf(source), value: JSON.stringify({ days: keep }), updated_at: new Date().toISOString() }, { onConflict: 'workspace_id,key' });
    if (e2) throw new Error(e2.message);
  } catch (e) { console.error(`[cost] ${source}`, e instanceof Error ? e.message : e); }
}
