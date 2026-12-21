// =============================================================================
// AUSTRALIA JOURNEY · Lucy, after James has assessed the lead (21 Dec 2026)
// -----------------------------------------------------------------------------
// Starts from James's tag on the CRM lead (lib/aus/james.ts):
//   aus_189190 / aus_190 → auseligible189190 (189 brochure; 190-only leads get the 190 brochure),
//   aus_858              → auseligible858 (with the NIV brochure PDF),
//   then cbr1aus, cbr2aus, cbr3aus after 2, 3 and 4 quiet days, until they book.
//   Still silent 3 days after cbr3aus, on an Indian mobile → Riya calls them
//   with her Australia script (only while her hand-overs are on).
//   aus_gap, or a finished chase with no call → ausn1, ausn2, ausn3, one every
//   14 quiet days (sent only once those templates are approved and synced).
// Every send: 10am–7pm IST, under the daily limit, the usual safety checks
// (STOP, said no, closed stage, the team stepping in, 20 hours since the last
// automated message, Meta's limits), and the relay_automation_sent lock, so no
// template ever goes twice to the same person. A reply restarts every clock.
// Switch: agent_australia. Off = trial mode: the Team page shows what Lucy
// would send, and nothing is sent. GTV and IFV leads are never touched here.
// =============================================================================
import type { RunContext } from '@/lib/automation/run-context';
import { loadStates } from '@/lib/ai/store';
import {
  DAY, RULE, CLOSED_STAGES, blockedReason, claimAndSend, istDay, istHour, ms, sentToday,
  type Admin, type AgentRule, type AgentRuleKey, type AgentsStore,
} from '@/lib/agents/common';
import { agentNote } from '@/lib/team/notes';
import { handToRiya, riyaAuto, type RiyaAsk } from '@/lib/team/riya';
import { AUS_FIT_TAGS, AUS_ROUTE_TAGS, AUS_ROUTE_LABEL, type AusRoute } from './facts';

const FIRST: Record<string, string> = { aus_189190: 'auseligible189190', aus_190: 'auseligible189190', aus_858: 'auseligible858' };
// The PDF on the first message. auseligible189190 carries the 189 brochure by
// default (template-headers/auseligible189190); a 190-only lead gets the 190
// brochure instead. The brochure email sends 189 + 190 to a 189/190 fit.
const FIRST_HEADER: Record<string, string> = { aus_190: 'template-headers/auseligible189190-190/Migrizo-Australia-Subclass-190-2-Page-Brochure.pdf' };
const CHASE_REST = ['cbr1aus', 'cbr2aus', 'cbr3aus'];
const CHASE_GAPS = [10 * 60_000, 2 * DAY, 3 * DAY, 4 * DAY];   // before step 0 (after James's verdict), 1, 2, 3
const FIRST_MAX_AGE = 14 * DAY;                                  // "assessed as eligible" only while it is fresh
export const AUS_NURTURE = ['ausn1', 'ausn2', 'ausn3'];
const NURTURE_EVERY = 14 * DAY;
const RIYA_AFTER = 3 * DAY;
const PER_RUN = 6;
export const AUS_TEMPLATES = ['auseligible189190', 'auseligible858', ...CHASE_REST, ...AUS_NURTURE];
const key = (tpl: string) => `${RULE.australia}:${tpl}`;

export interface AusLog { at: string; name: string; leadId: string; conv: string | null; text: string; would?: boolean }
export interface AusStore {
  log: AusLog[];
  /** leadId|template → day already logged as "would send" in trial mode. */
  would?: Record<string, string>;
  run?: { at: string; live: boolean; fit: number; gap: number; booked: number; chasing: number; nurturing: number; due: number; sent: number; skipped: string[] };
}

type Lead = { id: string; full_name: string | null; stage: string | null; retired_at: string | null; tags: string[] | null; phone: string | null };
type Conv = { id: string; lead_id: string; phone_e164: string; last_message_at: string | null; last_inbound_at: string | null };
interface Job { lead: Lead; conv: Conv; template: string; kind: 'chase' | 'nurture'; why: string; order: number }

export async function runAustralia(o: {
  admin: Admin; durable: Admin; ctx: RunContext; ws: string; now: number; store: AgentsStore;
  rules: Map<AgentRuleKey, AgentRule>; followUps: Record<string, unknown>;
}): Promise<AusStore['run']> {
  const { admin, durable, ctx, ws, now, store, rules, followUps } = o;
  const st: AusStore = (store.aus ??= { log: [] });
  const rule = rules.get(RULE.australia);
  const live = !!rule?.enabled;
  const at = new Date(now).toISOString();
  const summary: NonNullable<AusStore['run']> = { at, live, fit: 0, gap: 0, booked: 0, chasing: 0, nurturing: 0, due: 0, sent: 0, skipped: [] };

  // 1. Everyone James has assessed as fit or "not yet".
  const leads: Lead[] = [];
  for (let from = 0; from < 3000; from += 1000) {
    const { data, error } = await admin.from('leads').select('id, full_name, stage, retired_at, tags, phone')
      .eq('workspace_id', ws).is('retired_at', null).overlaps('tags', [...AUS_FIT_TAGS, AUS_ROUTE_TAGS.gap]).range(from, from + 999);
    if (error) throw new Error(`australia leads: ${error.message}`);
    leads.push(...((data || []) as Lead[]));
    if ((data || []).length < 1000) break;
  }
  const open = leads.filter((l) => !CLOSED_STAGES.has(l.stage || ''));
  if (!open.length) { st.run = summary; return summary; }
  const ids = open.map((l) => l.id);
  const chunks = <T,>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

  const convs: Conv[] = []; const sent: { lead_id: string; automation_key: string; sent_at: string; ok: boolean }[] = [];
  const mtgs: { lead_id: string; status: string; created_at: string }[] = [];
  await Promise.all(chunks(ids, 150).map(async (c) => {
    const [cv, se, mt] = await Promise.all([
      admin.from('relay_conversations').select('id, lead_id, phone_e164, last_message_at, last_inbound_at').eq('workspace_id', ws).in('lead_id', c),
      admin.from('relay_automation_sent').select('lead_id, automation_key, sent_at, ok').eq('workspace_id', ws).like('automation_key', `${RULE.australia}:%`).in('lead_id', c),
      admin.from('meetings').select('lead_id, status, created_at').in('lead_id', c).in('status', ['upcoming', 'completed']),
    ]);
    convs.push(...((cv.data || []) as Conv[])); sent.push(...((se.data || []) as typeof sent)); mtgs.push(...((mt.data || []) as typeof mtgs));
  }));
  const convByLead = new Map<string, Conv>();
  for (const c of convs) { const p = convByLead.get(c.lead_id); if (!p || ms(c.last_message_at) > ms(p.last_message_at)) convByLead.set(c.lead_id, c); }
  // Templates the team sent by hand count as sent too.
  const convIds = [...convByLead.values()].map((c) => c.id);
  const manual: { conversation_id: string; template_name: string; created_at: string }[] = [];
  await Promise.all(chunks(convIds, 150).map(async (c) => {
    const { data } = await admin.from('relay_messages').select('conversation_id, template_name, created_at').in('conversation_id', c)
      .eq('direction', 'out').in('template_name', AUS_TEMPLATES).neq('status', 'failed').limit(2000);
    manual.push(...((data || []) as typeof manual));
  }));
  const states = await loadStates(admin, ws, convIds);
  const { data: tplRows } = await admin.from('relay_templates').select('name').eq('workspace_id', ws).in('name', AUS_TEMPLATES);
  const ready = new Set(((tplRows || []) as { name: string }[]).map((t) => t.name));

  // 2. One next step per person.
  const jobs: Job[] = [];
  const asks: RiyaAsk[] = [];
  for (const l of open) {
    const conv = convByLead.get(l.id);
    if (!conv) continue;
    const tag = (l.tags || []).find((t) => FIRST[t] || t === AUS_ROUTE_TAGS.gap) || '';
    const fit = !!FIRST[tag];
    if (fit) summary.fit++; else summary.gap++;
    if (mtgs.some((m) => m.lead_id === l.id)) { summary.booked++; continue; }   // booked or had the call: George and James have them
    const state = states.get(conv.id);
    if (state?.noChase || state?.status === 'off') continue;
    const had = new Map<string, number>();
    for (const s of sent) if (s.lead_id === l.id && s.ok) had.set(s.automation_key.split(':')[1], ms(s.sent_at));
    for (const m of manual) if (m.conversation_id === conv.id) had.set(m.template_name, Math.max(had.get(m.template_name) || 0, ms(m.created_at)));
    const tried = new Set(sent.filter((s) => s.lead_id === l.id).map((s) => s.automation_key.split(':')[1]));
    const quiet = (since: number) => now - Math.max(since, ms(conv.last_message_at));
    const routeAt = ms(state?.ausRouteAt) || ms(conv.last_inbound_at);
    const name = l.full_name || 'there';

    let chaseDone = !fit;
    let lastChase = 0;
    if (fit) {
      const seq = [FIRST[tag], ...CHASE_REST];
      const i = seq.findIndex((t) => !had.has(t));
      lastChase = Math.max(0, ...seq.map((t) => had.get(t) || 0));
      if (i === -1) chaseDone = true;
      else if (tried.has(seq[i])) continue;                                    // tried and failed: leave it to the team
      else {
        summary.chasing++;
        if (i === 0 && now - routeAt > FIRST_MAX_AGE) { chaseDone = true; }
        else {
          const since = i === 0 ? routeAt : lastChase;
          if (quiet(since) >= CHASE_GAPS[i]) jobs.push({ lead: l, conv, template: seq[i], kind: 'chase', order: i, why: i === 0 ? `${AUS_ROUTE_LABEL[routeOf(tag)]}: the eligible message with the brochure` : `call-booking follow-up ${i} of 3, quiet since the last one` });
          continue;
        }
      }
      // The chase is over and they stayed silent: Riya phones once (Indian mobiles, her Australia script).
      if (chaseDone && lastChase && quiet(lastChase) >= RIYA_AFTER && ms(conv.last_inbound_at) < lastChase && /^\+91[6-9]\d{9}$/.test(conv.phone_e164)) {
        asks.push({ from: 'lucy', leadId: l.id, conv: conv.id, name, why: `${AUS_ROUTE_LABEL[routeOf(tag)]}, silent through the Australia follow-ups. Please call to book with Shailen.`, at, purpose: 'aus' });
      }
    }
    // Nurture: people below 50% for now, and fit people whose chase ended without a call.
    if (chaseDone) {
      const next = AUS_NURTURE.find((t) => !had.has(t) && !tried.has(t));
      const lastAny = Math.max(lastChase, ...AUS_NURTURE.map((t) => had.get(t) || 0), routeAt);
      if (!next) continue;
      summary.nurturing++;
      if (quiet(lastAny) >= NURTURE_EVERY) jobs.push({ lead: l, conv, template: next, kind: 'nurture', order: 9, why: fit ? 'the chase ended with no call: staying in touch' : 'below 50% for now: staying in touch' });
    }
  }
  summary.due = jobs.length;

  // 3. Riya (her own switch, daily limit and checks; Australia calls only while this switch is on).
  if (asks.length && live && (await riyaAuto(admin, ws)).enabled && ctx.hasTime()) {
    const already = new Set((store.handoffs || []).filter((h) => h.to === 'riya').map((h) => h.leadId));
    const fresh = asks.filter((a) => !already.has(a.leadId)).slice(0, 3);
    if (fresh.length) {
      const r = await handToRiya(admin, durable, ws, now, fresh, 3);
      (store.handoffs ??= []).push(...r.done);
      for (const h of r.done) {
        st.log.push({ at, name: h.name, leadId: h.leadId, conv: h.conv, text: `Asked Riya to call ${first(h.name)} (Australia script): silent through the follow-ups.` });
        await agentNote(durable, ws, h.leadId, 'Lucy', 'No reply to the Australia follow-ups: asked Riya to call them (Australia script).', now);
      }
    }
  }

  // 4. Send (or, in trial mode, say what would go).
  jobs.sort((a, b) => a.order - b.order);
  const today = istDay(now);
  st.would ??= {};
  for (const [k, d] of Object.entries(st.would)) if (d !== today) delete st.would[k];
  const hours = istHour(now) >= 10 && istHour(now) < 19;
  let left = live ? Math.max(0, (rule?.cap ?? 30) - await sentToday(admin, ws, RULE.australia, now)) : 0;
  let n = 0;
  for (const j of jobs) {
    if (n >= PER_RUN || !ctx.hasTime()) break;
    const name = j.lead.full_name || 'there';
    const what = `${j.template} to ${first(name)} (${j.why})`;
    if (!ready.has(j.template)) { summary.skipped.push(`${first(name)}: ${j.template} is not approved and synced yet`); continue; }
    if (!live) {
      const wk = `${j.lead.id}|${j.template}`;
      if (!st.would[wk]) { st.would[wk] = today; st.log.push({ at, name, leadId: j.lead.id, conv: j.conv.id, text: `Would send ${what}.`, would: true }); }
      continue;
    }
    if (!hours || left <= 0) break;
    const person = { leadId: j.lead.id, conv: j.conv.id, phone: j.conv.phone_e164, name };
    const why = await blockedReason(admin, ws, person, now, { followUps });
    if (why) { summary.skipped.push(`${first(name)}: ${why}`); continue; }
    const routeTag = (j.lead.tags || []).find((t) => FIRST[t]) || '';
    const headerPath = j.template === FIRST[routeTag] ? FIRST_HEADER[routeTag] : undefined;
    const r = await claimAndSend(admin, durable, ctx, ws, { ...person, visaType: 'Australian PR' }, key(j.template), j.template, null, headerPath ? { headerPath } : {});
    n++;
    if (r.sent) {
      summary.sent++; left--; st.log.push({ at, name, leadId: j.lead.id, conv: j.conv.id, text: `Sent ${what}.` });
      await agentNote(durable, ws, j.lead.id, 'Lucy', `WhatsApp ${j.template} sent: ${j.why}.`, now);
    }
    else if (r.error) summary.skipped.push(`${first(name)} ${j.template}: ${r.error}`);
  }
  st.log = st.log.slice(-250);
  summary.skipped = summary.skipped.slice(0, 10);
  st.run = summary;
  return summary;
}

const first = (n: string) => (n || 'there').trim().split(/\s+/)[0];
const routeOf = (tag: string): AusRoute => (tag === AUS_ROUTE_TAGS['858'] ? '858' : tag === AUS_ROUTE_TAGS['190'] ? '190' : '189_190');

