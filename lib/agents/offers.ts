// =============================================================================
// EMILY'S OFFERS (Shailen, 23 Dec 2026). About 50 messages a day in all, one every ten minutes.
// -----------------------------------------------------------------------------
//   1. £1,000 off (discount1000_new, the short one), until 31 December 2026:
//        · people whose £1,000 message was refused by Meta: again, once Meta's pause is over
//        · eligible Hot and Spotlight leads whose chases have ended and who never had it
//        · eligible Not responding leads who never had it
//   2. 50-50 payment (half before endorsement, half after): every eligible Cold lead who never
//      had an offer or a call. discount5050_new, the short one, for everybody.
//      The long messages (discount1000_6b, discount5050_ag) are never sent any more (Shailen, 24 Dec 2026).
//   3. Australia 189/190 (aus_open1): only the people whose CV was read one by one and who
//      qualify. Their lead ids are in relay_settings "aus_outreach". When they answer, the
//      chat is an Australia chat (isAustraliaChat, lib/ai/brain.ts) and James assesses them.
//
// ONE OFFER PER PERSON, ever. A message Meta refused does not count as an offer; it is tried
// again after Meta's pause, three times at most. Never to clients (lib/clients.ts), STOP, "no",
// a chat with the team, someone on a chase, with a call coming up or just held, or anyone we
// wrote to in the last 3 days. 10am–7pm IST. Switch: relay_automations "agent_offers".
// =============================================================================
import type { RunContext } from '@/lib/automation/run-context';
import { RULE, DAY, ms, istDay, istHour, blockedReason, claimAndSend, log, type Admin, type AgentsStore, type AgentRule, type NurtureItem } from './common';
import { chunks, firstReachable } from './wakeup';

export const OFFER_CAP = 50;
export const AUS_OUTREACH_KEY = 'aus_outreach';
export const AUS_OPEN_TEMPLATE = 'aus_open1';
const POUND = 'discount1000_new';
const HALF = 'discount5050_new';
const TEMPLATES = [POUND, HALF, AUS_OPEN_TEMPLATE];
/** Any £1,000 message, the old long ones too: who was refused it before. */
const isPound = (template: string) => template.startsWith('discount1000');
/** The last day the £1,000 offer is sent. */
const POUND_LAST_DAY = '2026-12-31';
const AUS_PER_DAY = 10;
const POUND_PER_DAY = 20;
const GAP_MS = 9.5 * 60_000;
const QUIET_MS = 3 * DAY;
const HOT_QUIET_MS = 5 * DAY;
const CALL_REST_MS = 12 * DAY;
const MAX_REFUSED = 3;
const META_REFUSED = '131049';

export type OfferItem = NurtureItem & { kind: 'pound' | 'half' | 'australia' };
export interface OfferStore { day: string; queue: OfferItem[]; sent: number; nextAt?: string; left?: Record<string, number> }

type Lead = { id: string; full_name: string | null; stage: string; eligibility: string | null; eligibility_source: string | null; visa_type: string | null; tags: string[] | null; created_at: string; is_spotlight: boolean | null };
type Conv = { id: string; lead_id: string; phone_e164: string; last_message_at: string | null; last_inbound_at: string | null };
type Got = { conversation_id: string; template_name: string; status: string | null; error_code: string | null };

async function pages<T>(read: (from: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < 10_000; from += 1000) {
    const { data, error } = await read(from);
    if (error) throw new Error(error.message);
    const rows = (data || []) as T[];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

export interface OfferPools { pound: OfferItem[]; half: OfferItem[]; australia: OfferItem[]; waiting: Record<string, number> }

/** Everyone who may get an offer now, best first, before Meta's holds and "no" are checked. */
export async function offerPools(admin: Admin, ws: string, now: number, followUps: Record<string, unknown>): Promise<OfferPools> {
  const cols = 'id, full_name, stage, eligibility, eligibility_source, visa_type, tags, created_at, is_spotlight';
  const [open, ausRow, tpl] = await Promise.all([
    pages<Lead>((from) => admin.from('leads').select(cols).eq('workspace_id', ws).eq('is_sample', false).is('retired_at', null)
      .in('stage', ['cold', 'not_responding', 'hot']).in('eligibility', ['eligible', 'highly_eligible']).order('id').range(from, from + 999)),
    admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', AUS_OUTREACH_KEY).maybeSingle(),
    admin.from('relay_templates').select('name').eq('workspace_id', ws).in('name', TEMPLATES),
  ]);
  if (ausRow.error || tpl.error) throw new Error((ausRow.error || tpl.error)!.message);
  const ready = new Set(((tpl.data || []) as { name: string }[]).map((t) => t.name));
  let ausItems: { leadId: string; job: string }[] = [];
  try { ausItems = (JSON.parse((ausRow.data as { value: string } | null)?.value || '{}') as { items?: typeof ausItems }).items || []; } catch { ausItems = []; }
  const ausJob = new Map(ausItems.map((x) => [x.leadId, x.job]));
  const ausLeads = ausJob.size ? await chunks<Lead>([...ausJob.keys()], 100, (c) => admin.from('leads').select(cols).in('id', c).is('retired_at', null)) : [];

  const gtv = open.filter((l) => !ausJob.has(l.id) && !(l.tags || []).includes('australia') && !/ifv|innovator/i.test(l.visa_type || ''));
  const byId = new Map([...gtv, ...ausLeads].map((l) => [l.id, l]));
  const ids = [...byId.keys()];
  const [convs, calls] = await Promise.all([
    chunks<Conv>(ids, 150, (c) => admin.from('relay_conversations').select('id, lead_id, phone_e164, last_message_at, last_inbound_at').eq('workspace_id', ws).in('lead_id', c)),
    chunks<{ lead_id: string; status: string; starts_at: string }>(ids, 100, (c) => admin.from('meetings').select('lead_id, status, starts_at').in('lead_id', c).limit(1000)),
  ]);
  const newest = new Map<string, Conv>();
  for (const c of convs) { const p = newest.get(c.lead_id); if (!p || ms(c.last_message_at) > ms(p.last_message_at)) newest.set(c.lead_id, c); }
  // Every offer message any chat ever got, whoever sent it.
  const got = await pages<Got & { id: string }>((from) => admin.from('relay_messages').select('id, conversation_id, template_name, status, error_code')
    .eq('direction', 'out').or(`template_name.like.discount*,template_name.eq.${AUS_OPEN_TEMPLATE}`).order('id').range(from, from + 999));
  const gotBy = new Map<string, Got[]>();
  for (const g of got) { if (!gotBy.has(g.conversation_id)) gotBy.set(g.conversation_id, []); gotBy.get(g.conversation_id)!.push(g); }

  const poundOn = istDay(now) <= POUND_LAST_DAY && ready.has(POUND);
  const waiting: Record<string, number> = {};
  const wait = (k: string) => { waiting[k] = (waiting[k] || 0) + 1; };
  const pound: (OfferItem & { rank: number[] })[] = [];
  const half: (OfferItem & { rank: number[] })[] = [];
  const australia: (OfferItem & { rank: number[] })[] = [];
  for (const c of newest.values()) {
    const l = byId.get(c.lead_id)!;
    const mine = calls.filter((m) => m.lead_id === l.id);
    const offers = gotBy.get(c.id) || [];
    const failed = offers.filter((g) => g.status === 'failed');
    const reached = offers.filter((g) => g.status !== 'failed');
    if (failed.some((g) => g.error_code !== META_REFUSED) || failed.length >= MAX_REFUSED) continue;      // not on WhatsApp, or Meta's final no
    if (mine.some((m) => m.status === 'upcoming' || (m.status !== 'cancelled' && now - ms(m.starts_at) < CALL_REST_MS))) continue;
    const quiet = now - ms(c.last_message_at);
    const item = (kind: OfferItem['kind'], template: string, reason: string, rank: number[]) =>
      ({ kind, leadId: l.id, conv: c.id, phone: c.phone_e164, name: l.full_name || 'there', template, reason, rank: [...rank, -Math.max(ms(c.last_inbound_at), ms(l.created_at))] });

    const job = ausJob.get(l.id);
    if (job) {
      if (['won', 'invoice_sent', 'lost'].includes(l.stage) || reached.some((g) => g.template_name === AUS_OPEN_TEMPLATE)) continue;
      if (!ready.has(AUS_OPEN_TEMPLATE)) wait('australia: aus_open1 is not approved yet');
      else if (quiet < QUIET_MS || followUps[c.id]) wait('australia: messaged in the last 3 days');
      else australia.push(item('australia', AUS_OPEN_TEMPLATE, `qualified ${job}: Australia 189/190`, [0]));
      continue;
    }
    if (reached.length) continue;                                                      // one offer per person, ever
    if (quiet < QUIET_MS || followUps[c.id]) { wait('on a chase or messaged in the last 3 days'); continue; }
    const he = l.eligibility === 'highly_eligible' ? 0 : 1;
    const again = failed.some((g) => isPound(g.template_name));
    const hot = l.stage === 'hot';
    if (again || hot || l.stage === 'not_responding') {
      if (poundOn) {
        if (hot && !again && quiet < HOT_QUIET_MS) { wait('hot, messaged in the last 5 days'); continue; }
        pound.push(item('pound', POUND, again ? 'Meta refused the £1,000 offer before' : hot ? 'hot, chases ended, never had the £1,000 offer' : 'not responding, never had the £1,000 offer', [again ? 0 : hot ? 1 : 2, he]));
        continue;
      }
      if (l.stage !== 'cold') continue;
    }
    if (mine.some((m) => m.status === 'completed')) continue;                          // the 50-50 offer is for people who never had a call
    const checked = ['ai', 'manual'].includes(l.eligibility_source || '');
    if (!ready.has(HALF)) { wait(`50-50: ${HALF} is not approved yet`); continue; }
    half.push(item('half', HALF, `cold and ${he ? 'eligible' : 'highly eligible'}, never had an offer`, [checked ? 0 : 1, he, c.last_inbound_at ? 0 : 1]));
  }
  const order = (xs: (OfferItem & { rank: number[] })[]): OfferItem[] => xs
    .sort((a, b) => { for (let i = 0; i < a.rank.length; i++) if (a.rank[i] !== b.rank[i]) return a.rank[i] - b.rank[i]; return 0; })
    .map(({ rank: _rank, ...x }) => x);
  return { pound: order(pound), half: order(half), australia: order(australia), waiting };
}

/** Today's list: up to 10 Australia, up to 20 £1,000, the rest 50-50, mixed over the day. A few spare for people who reply meanwhile. */
export async function offerList(admin: Admin, ws: string, now: number, followUps: Record<string, unknown>): Promise<{ queue: OfferItem[]; left: Record<string, number> }> {
  const p = await offerPools(admin, ws, now, followUps);
  const conv = (x: OfferItem) => ({ id: x.conv, phone_e164: x.phone });
  const spare = 10;
  const [australia, pound] = await Promise.all([
    firstReachable(admin, ws, p.australia, conv, AUS_PER_DAY, now), firstReachable(admin, ws, p.pound, conv, POUND_PER_DAY, now),
  ]);
  const half = await firstReachable(admin, ws, p.half, conv, OFFER_CAP + spare - australia.length - pound.length, now);
  const lists = [australia, pound, half].filter((x) => x.length);
  const n = lists.reduce((a, b) => a + b.length, 0);
  // Evenly mixed: each list is spread over the whole day.
  const queue = lists.flatMap((xs) => xs.map((x, i) => ({ x, at: (i + 0.5) / xs.length }))).sort((a, b) => a.at - b.at).map((q) => q.x).slice(0, n);
  return { queue, left: { australia: p.australia.length, pound: p.pound.length, half: p.half.length, ...p.waiting } };
}

const inHours = (now: number) => istHour(now) >= 10 && istHour(now) < 19;
export const offersDue = (store: AgentsStore, now: number) => store.offers?.day !== istDay(now) && inHours(now);

/** Makes the day's list (a run of its own), then sends one every ten minutes. */
export async function runOffers(opts: {
  admin: Admin; durable: Admin; ctx: RunContext; ws: string; now: number; store: AgentsStore; rule?: AgentRule; followUps: Record<string, unknown>;
}): Promise<{ sent: number; built?: number; left?: Record<string, number>; skipped: string[] }> {
  const { admin, durable, ctx, ws, now, store, rule, followUps } = opts;
  const out: { sent: number; built?: number; left?: Record<string, number>; skipped: string[] } = { sent: 0, skipped: [] };
  if (!rule?.enabled || !inHours(now)) return out;
  if (offersDue(store, now)) {
    const { queue, left } = await offerList(admin, ws, now, followUps);
    store.offers = { day: istDay(now), queue, sent: 0, left };
    out.built = queue.length; out.left = left;
    return out;
  }
  const o = store.offers;
  if (!o || o.sent >= OFFER_CAP || (o.nextAt && now < ms(o.nextAt))) return out;
  for (let tries = 0; o.queue.length && tries < 5 && ctx.hasTime(); tries++) {
    const item = o.queue.shift() as OfferItem;
    if (isPound(item.template) && istDay(now) > POUND_LAST_DAY) continue;
    const [why, { data: conv, error }, { data: upcoming, error: e2 }, { data: had, error: e3 }] = await Promise.all([
      blockedReason(admin, ws, item, now, { followUps, allowJunk: item.kind === 'australia' }),
      admin.from('relay_conversations').select('last_message_at').eq('id', item.conv).maybeSingle(),
      admin.from('meetings').select('id').eq('lead_id', item.leadId).eq('status', 'upcoming').limit(1),
      admin.from('relay_messages').select('template_name, status').eq('conversation_id', item.conv).eq('direction', 'out')
        .or(`template_name.like.discount*,template_name.eq.${AUS_OPEN_TEMPLATE}`).limit(50),
    ]);
    if (why || error || e2 || e3) { out.skipped.push(`${item.name}: ${why || 'could not check'}`); continue; }
    if ((upcoming || []).length || now - ms((conv as { last_message_at: string | null } | null)?.last_message_at) < QUIET_MS) { out.skipped.push(`${item.name}: no longer quiet`); continue; }
    const before = (had || []) as { template_name: string; status: string | null }[];
    const reached = before.filter((m) => m.status !== 'failed');
    if (item.kind === 'australia' ? reached.some((m) => m.template_name === AUS_OPEN_TEMPLATE) : reached.length) { out.skipped.push(`${item.name}: already had an offer`); continue; }
    // One claim per person, template and try: a refused message may go again, a delivered one never.
    const r = await claimAndSend(admin, durable, ctx, ws, item, `${RULE.offers}:${item.template}:${before.length}`, item.template, null);
    if (r.sent) {
      out.sent = 1; o.sent += 1; o.nextAt = new Date(now + GAP_MS).toISOString();
      log(store, { agent: 'nurture', name: item.name, conv: item.conv, leadId: item.leadId, note: `Sent ${item.template}: ${item.reason}` }, now);
    } else if (r.error) out.skipped.push(`${item.name} ${item.template}: ${r.error}`);
    if (r.sent || r.error === 'run budget') break;
  }
  return out;
}
