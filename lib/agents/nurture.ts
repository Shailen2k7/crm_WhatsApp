// =============================================================================
// NURTURE AGENT (phase 2, Shailen, 16 Dec 2026).
// -----------------------------------------------------------------------------
// For eligible and highly eligible GTV leads whose chases are over and who have
// gone quiet: one useful message every 14 days, chosen by Claude for THAT
// person from the approved nurture templates they have never received (success
// stories, myths about the GTV, "your profile is more than your job title",
// "still holding your case", …). It stops for good after 8 messages, and at
// once for a reply, STOP, "not interested", a call, or a won/junk/lost stage.
//
// Between these, a short personal wake-up once a month: lib/agents/wakeup.ts (23 Dec 2026).
// Hot leads are included since 23 Dec 2026: their old nurture is off, so nobody wrote to them.
//
// It takes over the job of the old Hot & Spotlight nurture and the Cold chase
// (both switched off) — never switch those on together with this.
//
// Each day (from 10am IST) it builds the day's list once: finds who is due,
// asks Claude which message fits each (or "skip"), then sends through the day,
// 10am–7pm, within the daily limit, re-checking every person at the last moment.
// =============================================================================
import {
  RULE, DAY, ms, short, ago, istDay, istHour, blockedReason, claimAndSend, askClaude, log, sentToday,
  type Admin, type AgentsStore, type AgentRule, type NurtureItem,
} from './common';
import { firstReachable, WAKE_KEY } from './wakeup';
import type { RunContext } from '@/lib/automation/run-context';

// cc4, cc5, cc6, hs7 and hs8 are left out: 0–2% replies over hundreds of sends (Coach, 16 Dec 2026).
export const NURTURE_POOL = [
  'hs1', 'hs2', 'hs3', 'hs4', 'hs5', 'hs6',
  'cc1', 'cc2', 'cc3', 'cc7', 'cc8',
  'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8',
  'sl1', 'sh1', 'h3', 'h5',
];
const EVERY_MS = 14 * DAY;
const MAX_TOUCHES = 8;
const PER_RUN = 5;
const LEAD_MAX_AGE = 365 * DAY;
const BATCH = 12;

type Lead = { id: string; full_name: string | null; eligibility: string | null; stage: string | null; visa_type: string | null; tags: string[] | null; created_at: string; source: string | null };
type Conv = { id: string; lead_id: string; phone_e164: string; last_message_at: string | null; last_inbound_at: string | null };

export async function runNurture(opts: {
  admin: Admin; durable: Admin; ctx: RunContext; ws: string; now: number; store: AgentsStore;
  rules: Map<string, AgentRule>; followUps: Record<string, unknown>; force?: boolean;
}): Promise<{ sent: number; built?: number; skipped: string[] }> {
  const { admin, durable, ctx, ws, now, store, rules, followUps } = opts;
  const rule = rules.get(RULE.nurture);
  const out = { sent: 0, skipped: [] as string[] } as { sent: number; built?: number; skipped: string[] };
  if (!rule?.enabled && !opts.force) return out;
  const hour = istHour(now);
  if (!opts.force && (hour < 10 || hour >= 19)) return out;

  const today = istDay(now);
  if (store.nurture?.day !== today) {
    if (!opts.force && ctx.elapsedMs() > 6_000) return out;                      // build it on a quieter run
    const queue = await buildQueue(admin, ws, now, store, Math.ceil((rule?.cap ?? 30) * 1.5), followUps, ctx);
    store.nurture = { day: today, queue, sent: 0, built: queue.length, picked: queue.slice() };
    out.built = queue.length;
    return out;                                                                   // sending starts next run
  }
  if (!rule?.enabled) return out;
  const n0 = store.nurture;
  const left = Math.max(0, rule.cap - await sentToday(admin, ws, RULE.nurture, now));
  let n = 0;
  while (n0.queue.length && n < PER_RUN && n < left && ctx.hasTime()) {
    const item = n0.queue.shift() as NurtureItem;
    const why = await blockedReason(admin, ws, item, now, { followUps });
    if (why) { out.skipped.push(`${item.name}: ${why}`); continue; }
    const [{ data: lastAgent }, { data: conv }, { data: upcoming }] = await Promise.all([
      admin.from('relay_automation_sent').select('sent_at').eq('workspace_id', ws).like('automation_key', `${RULE.nurture}:%`)
        .eq('lead_id', item.leadId).eq('ok', true).order('sent_at', { ascending: false }).limit(1),
      admin.from('relay_conversations').select('last_message_at').eq('id', item.conv).maybeSingle(),
      admin.from('meetings').select('id').eq('lead_id', item.leadId).eq('status', 'upcoming').limit(1),
    ]);
    if ((upcoming || []).length) continue;
    if (now - ms((lastAgent as { sent_at: string }[] | null)?.[0]?.sent_at) < EVERY_MS) continue;
    if (now - ms((conv as { last_message_at: string | null } | null)?.last_message_at) < EVERY_MS) continue;
    const r = await claimAndSend(admin, durable, ctx, ws, item, `${RULE.nurture}:${item.template}`, item.template, null);
    n++;
    if (r.sent) {
      out.sent++; n0.sent++;
      log(store, { agent: 'nurture', name: item.name, conv: item.conv, leadId: item.leadId, note: `Sent ${item.template}: ${item.reason}` }, now);
    } else if (r.error) out.skipped.push(`${item.name} ${item.template}: ${r.error}`);
  }
  return out;
}

/** Today's list: who is due, and the message Claude picks for each. */
async function buildQueue(admin: Admin, ws: string, now: number, store: AgentsStore, want: number, followUps: Record<string, unknown>, ctx: RunContext): Promise<NurtureItem[]> {
  const leads: Lead[] = [];
  for (let from = 0; from < 6000; from += 1000) {
    const { data, error } = await admin.from('leads')
      .select('id, full_name, eligibility, stage, visa_type, tags, created_at, source')
      .eq('workspace_id', ws).eq('is_sample', false).is('retired_at', null)
      .in('eligibility', ['eligible', 'highly_eligible']).in('stage', ['cold', 'not_responding', 'hot'])
      .gte('created_at', new Date(now - LEAD_MAX_AGE).toISOString()).range(from, from + 999);
    if (error) throw new Error(`nurture leads: ${error.message}`);
    leads.push(...((data || []) as Lead[]));
    if ((data || []).length < 1000) break;
  }
  const gtv = leads.filter((l) => !(l.tags || []).includes('australia') && !/ifv|innovator/i.test(l.visa_type || ''));
  if (!gtv.length) return [];
  const convs: Conv[] = [];
  const ids = gtv.map((l) => l.id);
  await Promise.all(Array.from({ length: Math.ceil(ids.length / 150) }, (_, i) => ids.slice(i * 150, i * 150 + 150)).map(async (c) => {
    const { data } = await admin.from('relay_conversations').select('id, lead_id, phone_e164, last_message_at, last_inbound_at').eq('workspace_id', ws).in('lead_id', c);
    convs.push(...((data || []) as Conv[]));
  }));
  const convByLead = new Map<string, Conv>();
  for (const c of convs) { const p = convByLead.get(c.lead_id); if (!p || ms(c.last_message_at) > ms(p.last_message_at)) convByLead.set(c.lead_id, c); }
  // Quiet for 14 days in every direction, and not in anyone else's hands.
  const quiet = gtv.filter((l) => { const c = convByLead.get(l.id); return c && now - ms(c.last_message_at) >= EVERY_MS && !followUps[c.id]; });
  if (!quiet.length) return [];

  // What each has already had from the pool, and from this agent.
  const quietIds = quiet.map((l) => l.id);
  const agentRows: { lead_id: string; sent_at: string }[] = [];
  await Promise.all(Array.from({ length: Math.ceil(quietIds.length / 150) }, (_, i) => quietIds.slice(i * 150, i * 150 + 150)).map(async (c) => {
    const { data } = await admin.from('relay_automation_sent').select('lead_id, sent_at').eq('workspace_id', ws).like('automation_key', `${RULE.nurture}:%`).not('automation_key', 'like', `${WAKE_KEY}%`).eq('ok', true).in('lead_id', c);
    agentRows.push(...((data || []) as { lead_id: string; sent_at: string }[]));
  }));
  const touches = new Map<string, number>();
  for (const r of agentRows) touches.set(r.lead_id, (touches.get(r.lead_id) || 0) + 1);
  const ranked = quiet.filter((l) => (touches.get(l.id) || 0) < MAX_TOUCHES)
    .sort((a, b) => (a.eligibility === 'highly_eligible' ? 0 : 1) - (b.eligibility === 'highly_eligible' ? 0 : 1) || ms(b.created_at) - ms(a.created_at));
  // Only people who can be sent to today, so nobody Meta is holding (or who said no) takes a place on the list.
  const due = await firstReachable(admin, ws, ranked, (l) => convByLead.get(l.id)!, want, now);
  if (!due.length) return [];

  // The chats of the due people: last messages and every pool template they ever got.
  const dueConvs = due.map((l) => convByLead.get(l.id)!);
  const [recent, received, tpls, mtgs] = await Promise.all([
    Promise.all(dueConvs.map((c) => admin.from('relay_messages').select('direction, body, template_name, created_at')
      .eq('conversation_id', c.id).eq('is_internal', false).order('created_at', { ascending: false }).limit(8)
      .then((r) => ((r.data || []) as { direction: string; body: string | null; template_name: string | null; created_at: string }[]).reverse()))),
    admin.from('relay_messages').select('conversation_id, template_name').in('conversation_id', dueConvs.map((c) => c.id))
      .in('template_name', NURTURE_POOL).neq('status', 'failed').limit(5000),
    admin.from('relay_templates').select('name, body').eq('workspace_id', ws).in('name', NURTURE_POOL),
    admin.from('meetings').select('lead_id, status, starts_at').in('lead_id', due.map((l) => l.id)),
  ]);
  const had = new Map<string, Set<string>>();
  for (const r of (received.data || []) as { conversation_id: string; template_name: string }[]) {
    if (!had.has(r.conversation_id)) had.set(r.conversation_id, new Set());
    had.get(r.conversation_id)!.add(r.template_name);
  }
  // The Coach's reply rates: a template that has had its chance and failed is left out; the rest are shown with their rate.
  const stats = store.templateStats?.t || {};
  const rate = (n: string) => { const x = stats[n]; return x && x.delivered >= 20 ? x.replied / x.delivered : null; };
  const pool = ((tpls.data || []) as { name: string; body: string | null }[]).filter((t) => { const r = rate(t.name); return r === null || (stats[t.name].delivered < 80 || r >= 0.03); });
  const poolNames = new Set(pool.map((t) => t.name));
  const catalogue = pool.map((t) => { const r = rate(t.name); return `- ${t.name} (${r === null ? 'new, untested' : `${Math.round(r * 100)}% reply`}): ${short(t.body, 160)}`; }).join('\n');
  const mt = (mtgs.data || []) as { lead_id: string; status: string; starts_at: string }[];

  const describe = (l: Lead, i: number) => {
    const c = dueConvs[i];
    const got = [...(had.get(c.id) || [])];
    const calls = mt.filter((x) => x.lead_id === l.id).map((x) => `${x.status} ${ago(x.starts_at, now)}`);
    return [
      `[N${i + 1}] ${l.full_name || 'Unknown'} · ${l.eligibility === 'highly_eligible' ? 'highly eligible' : 'eligible'} for GTV · added ${ago(l.created_at, now)} · source ${l.source || 'unknown'}`,
      `Calls: ${calls.join(', ') || 'none'} · their last reply ${ago(c.last_inbound_at, now)} · nurture messages so far ${touches.get(l.id) || 0}`,
      `Already received (never repeat): ${got.join(', ') || 'none'}`,
      ...recent[i].map((m) => `  [${ago(m.created_at, now)} ${m.direction === 'in' ? 'THEM' : m.template_name ? `US ${m.template_name}` : 'US'}] ${short(m.body, 160)}`),
    ].join('\n');
  };

  const picks: NurtureItem[] = [];
  const batches: number[][] = [];
  for (let i = 0; i < due.length; i += BATCH) batches.push(due.slice(i, i + BATCH).map((_, j) => i + j));
  await Promise.all(batches.map(async (b) => {
    if (!ctx.hasTime()) return;
    try {
      const r = await askClaude<{ picks: { lead: string; template: string; reason: string }[] }>(store, now, {
        system: `${NURTURE_PROMPT}\n\n# The approved nurture templates\n${catalogue}`,
        user: b.map((i) => describe(due[i], i)).join('\n\n'),
        schema: PICK_SCHEMA, maxTokens: 2500, timeoutMs: 14_000,
      });
      for (const p of r.picks || []) {
        const i = Number(String(p.lead).replace(/\D/g, '')) - 1;
        const l = due[i];
        if (!l || !b.includes(i) || p.template === 'skip' || !poolNames.has(p.template) || had.get(dueConvs[i].id)?.has(p.template)) continue;
        picks.push({ leadId: l.id, conv: dueConvs[i].id, phone: dueConvs[i].phone_e164, name: l.full_name || 'there', template: p.template, reason: short(p.reason, 160) });
      }
    } catch { /* this batch waits for tomorrow */ }
  }));
  return picks;
}

const NURTURE_PROMPT = `You choose one WhatsApp nurture message for each lead of Migrizo, a UK Global Talent Visa consultancy. These people were found eligible or highly eligible for the GTV but have gone quiet: no reply for at least 14 days and their follow-up chases are over. The goal is to stay useful and trusted so they come back and book a call when ready, without annoying them.

For each lead pick the ONE template from the catalogue that best fits where they are, or "skip":
- Never a template they already received.
- Early touches: value and hope (what the GTV offers, success stories, "your profile is more than your job title"). Later touches: myths, process clarity, "you do not have to figure it out alone". sl1 ("are you still looking to explore…") and sh1 ("we are still holding your case") are check-ins for people who once engaged (replied, booked or held a call). h3 (start with just the profile assessment) suits people who hesitated on fee or commitment. h5 (any doubts or questions) suits people who had a call.
- Prefer templates with a higher reply rate; give untested personal check-ins a fair share too.
- "skip" when the chat shows they said no, not now, too expensive, already working with someone else, asked us to stop, are angry, or are clearly not a fit; or when every suitable template was already received.
"reason" is under 15 words: why this message for this person.`;

const PICK_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['picks'],
  properties: {
    picks: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['lead', 'template', 'reason'],
        properties: { lead: { type: 'string' }, template: { type: 'string' }, reason: { type: 'string' } },
      },
    },
  },
};
