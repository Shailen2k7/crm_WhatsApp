// =============================================================================
// EMILY'S WAKE-UP (Shailen, 23 Dec 2026): "we sent the cr1 manually a while ago and he
// replied... train our agent to do that with other leads too that are quiet and we
// stopped sending messages to them, even when we sent all HS messages."
// -----------------------------------------------------------------------------
// Eligible and highly eligible GTV leads (Cold, Not responding AND Hot) with no message
// either way for 7 days get one short personal line, whatever they had before:
//   · replied to us once, or had a call → cr1 ("can we connect on this…"), then sl1, sh1
//   · never replied                     → sl1 ("are you still looking to explore…"), then cr1
// At most one wake-up a month each, six in all without an answer, up to WAKE_CAP a day,
// one person a run (every 5 minutes), 10am–7pm IST. Once they answer, James takes over.
// Runs on Emily's own switch (agent_nurture). Clients, closed leads, STOP, "no", a call
// just held or coming up, anyone being chased, and people Meta is holding are left out.
// =============================================================================
import { NO_CHASE_RE } from '@/lib/ai/engine';
import { loadStates } from '@/lib/ai/store';
import { ecosystemStatesByConv, heldByEcosystem } from '@/lib/automation/ecosystem';
import { RULE, DAY, ms, istDay, istHour, blockedReason, claimAndSend, log, type Admin, type AgentsStore, type AgentRule, type NurtureItem } from './common';
import type { RunContext } from '@/lib/automation/run-context';

export const WAKE_KEY = `${RULE.nurture}:wake`;
export const WAKE_CAP = 50;
const WARM = ['cr1', 'sl1', 'sh1'];
const NEW = ['sl1', 'cr1'];
const WAKE_TEMPLATES = [...new Set([...WARM, ...NEW])];
const QUIET_MS = 7 * DAY;
const MONTH_MS = 30 * DAY;
const SAME_AGAIN_MS = 60 * DAY;
const MAX_WAKES = 6;
const CALL_REST_MS = 12 * DAY;             // George's after-call messages come first
const LEAD_MAX_AGE = 365 * DAY;

export async function chunks<T>(ids: string[], size: number, f: (c: string[]) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
  const parts = Array.from({ length: Math.ceil(ids.length / size) }, (_, i) => ids.slice(i * size, i * size + size));
  const out: T[] = [];
  for (let i = 0; i < parts.length; i += 8) {
    for (const r of await Promise.all(parts.slice(i, i + 8).map(f))) {
      if (r.error) throw new Error(r.error.message);
      out.push(...((r.data || []) as T[]));
    }
  }
  return out;
}

/**
 * The chats that may get an automated message at all: not STOP, not a "no", not handed to
 * the team, not held by Meta. Asked BEFORE a day's list is cut to size. Without it the
 * same people who could never be sent to filled Emily's list every day (23 Dec 2026: 37
 * picked, 4 sent) and nobody behind them was reached.
 */
export async function reachable(admin: Admin, ws: string, convs: { id: string; phone_e164: string }[], now: number): Promise<Set<string>> {
  const ids = convs.map((c) => c.id);
  if (!ids.length) return new Set();
  const [supp, said, stateParts, ecoParts] = await Promise.all([
    admin.from('relay_suppressions').select('phone_e164').eq('workspace_id', ws).limit(5000),
    chunks<{ conversation_id: string; body: string | null }>(ids, 60, (c) => admin.from('relay_messages').select('conversation_id, body')
      .in('conversation_id', c).eq('direction', 'in').not('body', 'is', null).order('created_at', { ascending: false }).limit(1000)),
    Promise.all(Array.from({ length: Math.ceil(ids.length / 100) }, (_, i) => loadStates(admin, ws, ids.slice(i * 100, i * 100 + 100)))),
    Promise.all(Array.from({ length: Math.ceil(ids.length / 100) }, (_, i) => ecosystemStatesByConv(admin, ids.slice(i * 100, i * 100 + 100), now))),
  ]);
  if (supp.error) throw new Error(supp.error.message);
  const stopped = new Set(((supp.data || []) as { phone_e164: string }[]).map((r) => r.phone_e164));
  const no = new Set(said.filter((m) => NO_CHASE_RE.test(m.body || '')).map((m) => m.conversation_id));
  const off = new Set<string>();
  for (const p of stateParts) for (const [id, s] of p) if (s.noChase || s.status !== 'active') off.add(id);
  const held = new Set<string>();
  for (const p of ecoParts) for (const id of ids) if (heldByEcosystem(p.get(id), now)) held.add(id);
  return new Set(convs.filter((c) => !stopped.has(c.phone_e164) && !no.has(c.id) && !off.has(c.id) && !held.has(c.id)).map((c) => c.id));
}

/** The first `want` of a ranked list who may be messaged, looking only as far down the list as needed. */
export async function firstReachable<T>(admin: Admin, ws: string, ranked: T[], conv: (x: T) => { id: string; phone_e164: string }, want: number, now: number): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ranked.length && out.length < want; i += 120) {
    const part = ranked.slice(i, i + 120);
    const ok = await reachable(admin, ws, part.map(conv), now);
    out.push(...part.filter((x) => ok.has(conv(x).id)));
  }
  return out.slice(0, want);
}

type Lead = { id: string; full_name: string | null; eligibility: string | null; visa_type: string | null; tags: string[] | null; created_at: string };
type Conv = { id: string; lead_id: string; phone_e164: string; last_message_at: string | null; last_inbound_at: string | null };

/** The next `want` people due a wake-up, best first: people who once talked to us, then highly eligible, then the most recent. */
export async function wakeList(admin: Admin, ws: string, now: number, followUps: Record<string, unknown>, want: number): Promise<NurtureItem[]> {
  const leads: Lead[] = [];
  for (let from = 0; from < 6000; from += 1000) {
    const { data, error } = await admin.from('leads').select('id, full_name, eligibility, visa_type, tags, created_at')
      .eq('workspace_id', ws).eq('is_sample', false).is('retired_at', null)
      .in('eligibility', ['eligible', 'highly_eligible']).in('stage', ['cold', 'not_responding', 'hot'])
      .gte('created_at', new Date(now - LEAD_MAX_AGE).toISOString()).order('id').range(from, from + 999);
    if (error) throw new Error(`wake-up leads: ${error.message}`);
    leads.push(...((data || []) as Lead[]));
    if ((data || []).length < 1000) break;
  }
  const byId = new Map(leads.filter((l) => !(l.tags || []).includes('australia') && !/ifv|innovator/i.test(l.visa_type || '')).map((l) => [l.id, l]));
  const convs = await chunks<Conv>([...byId.keys()], 150, (c) => admin.from('relay_conversations')
    .select('id, lead_id, phone_e164, last_message_at, last_inbound_at').eq('workspace_id', ws).in('lead_id', c));
  const newest = new Map<string, Conv>();
  for (const c of convs) { const p = newest.get(c.lead_id); if (!p || ms(c.last_message_at) > ms(p.last_message_at)) newest.set(c.lead_id, c); }
  const quiet = [...newest.values()].filter((c) => c.last_message_at && now - ms(c.last_message_at) >= QUIET_MS && !followUps[c.id]);
  if (!quiet.length) return [];

  const ids = quiet.map((c) => c.id);
  const leadIds = quiet.map((c) => c.lead_id);
  const [had, wakes, calls, tpl] = await Promise.all([
    chunks<{ conversation_id: string; template_name: string; created_at: string }>(ids, 100, (c) => admin.from('relay_messages').select('conversation_id, template_name, created_at')
      .in('conversation_id', c).eq('direction', 'out').in('template_name', WAKE_TEMPLATES).neq('status', 'failed').gte('created_at', new Date(now - SAME_AGAIN_MS).toISOString()).limit(1000)),
    chunks<{ lead_id: string; sent_at: string }>(leadIds, 100, (c) => admin.from('relay_automation_sent').select('lead_id, sent_at').eq('workspace_id', ws)
      .like('automation_key', `${WAKE_KEY}%`).eq('ok', true).in('lead_id', c).limit(1000)),
    chunks<{ lead_id: string; status: string; starts_at: string }>(leadIds, 100, (c) => admin.from('meetings').select('lead_id, status, starts_at').in('lead_id', c).limit(1000)),
    admin.from('relay_templates').select('name').eq('workspace_id', ws).in('name', WAKE_TEMPLATES),
  ]);
  const ready = new Set(((tpl.data || []) as { name: string }[]).map((t) => t.name));

  const out: (NurtureItem & { rank: number[] })[] = [];
  for (const c of quiet) {
    const l = byId.get(c.lead_id)!;
    const mine = calls.filter((m) => m.lead_id === l.id);
    if (mine.some((m) => m.status === 'upcoming' || (m.status !== 'cancelled' && now - ms(m.starts_at) < CALL_REST_MS))) continue;
    const got = had.filter((m) => m.conversation_id === c.id);
    if (got.some((m) => now - ms(m.created_at) < MONTH_MS)) continue;               // sent by hand counts too
    if (wakes.filter((w) => w.lead_id === l.id && ms(w.sent_at) > ms(c.last_inbound_at)).length >= MAX_WAKES) continue;
    const met = mine.some((m) => m.status === 'completed');
    const warm = !!c.last_inbound_at || met;
    const template = (warm ? WARM : NEW).find((t) => ready.has(t) && !got.some((m) => m.template_name === t));
    if (!template) continue;
    const days = Math.round((now - ms(c.last_message_at)) / DAY);
    out.push({
      leadId: l.id, conv: c.id, phone: c.phone_e164, name: l.full_name || 'there', template,
      reason: `wake-up, quiet for ${days} days${met ? ' after a call' : c.last_inbound_at ? ', talked to us before' : ', never replied'}`,
      rank: [met ? 0 : warm ? 1 : 2, l.eligibility === 'highly_eligible' ? 0 : 1, -Math.max(ms(c.last_inbound_at), ms(l.created_at))],
    });
  }
  out.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2]);
  const free = await firstReachable(admin, ws, out, (x) => ({ id: x.conv, phone_e164: x.phone }), want, now);
  return free.map(({ rank: _rank, ...x }) => x);
}

export const wakeDue = (store: AgentsStore, now: number) => store.wake?.day !== istDay(now) && istHour(now) >= 10 && istHour(now) < 19;

/** Makes the day's list (a run of its own), then sends one a run. */
export async function runWakeUp(opts: {
  admin: Admin; durable: Admin; ctx: RunContext; ws: string; now: number; store: AgentsStore; rule?: AgentRule; followUps: Record<string, unknown>;
}): Promise<{ sent: number; built?: number; skipped: string[] }> {
  const { admin, durable, ctx, ws, now, store, rule, followUps } = opts;
  const out: { sent: number; built?: number; skipped: string[] } = { sent: 0, skipped: [] };
  const hour = istHour(now);
  if (!rule?.enabled || hour < 10 || hour >= 19) return out;
  if (wakeDue(store, now)) {
    // Some spare, for people who reply or are messaged by the team during the day.
    const queue = await wakeList(admin, ws, now, followUps, WAKE_CAP + 20);
    store.wake = { day: istDay(now), queue, sent: 0 };
    out.built = queue.length;
    return out;
  }
  const w = store.wake;
  if (!w || w.sent >= WAKE_CAP) return out;
  for (let tries = 0; w.queue.length && tries < 5 && ctx.hasTime(); tries++) {
    const item = w.queue.shift() as NurtureItem;
    const [why, { data: conv, error }, { data: upcoming, error: e2 }] = await Promise.all([
      blockedReason(admin, ws, item, now, { followUps }),
      admin.from('relay_conversations').select('last_message_at').eq('id', item.conv).maybeSingle(),
      admin.from('meetings').select('id').eq('lead_id', item.leadId).eq('status', 'upcoming').limit(1),
    ]);
    if (why || error || e2) { out.skipped.push(`${item.name}: ${why || 'could not check'}`); continue; }
    if ((upcoming || []).length || now - ms((conv as { last_message_at: string | null } | null)?.last_message_at) < QUIET_MS) { out.skipped.push(`${item.name}: no longer quiet`); continue; }
    const r = await claimAndSend(admin, durable, ctx, ws, item, `${WAKE_KEY}:${w.day}`, item.template, null);
    if (r.sent) {
      out.sent = 1; w.sent += 1;
      log(store, { agent: 'nurture', name: item.name, conv: item.conv, leadId: item.leadId, note: `Sent ${item.template}: ${item.reason}` }, now);
    } else if (r.error) out.skipped.push(`${item.name} ${item.template}: ${r.error}`);
    if (r.sent || r.error === 'run budget') break;                                   // one a run, never a burst
  }
  return out;
}
