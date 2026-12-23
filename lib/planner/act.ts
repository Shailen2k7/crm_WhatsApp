// =============================================================================
// OLIVER ACTS — his due steps are carried out (Shailen, 21 Dec 2026).
// -----------------------------------------------------------------------------
// Runs inside the agents run (every 5 minutes). Oliver (lib/planner/planner.ts)
// gives every open lead one step; when a step is due, the right teammate does it:
//
//   chase          → James: the lead joins the 7-step call-booking chase
//                    (written to relay_settings "oliver_chase"; the Assistant's
//                    own run picks it up, lib/ai/engine.ts enrolFromOliver)
//   send_template  → sent now, one approved template, by Oliver
//   qualify        → left to Harriet when she is on and the person is one of hers
//                    (lib/ai/harriet.ts): she sends qq1 at her own pace. Otherwise a
//                    profile call by Riya for an Indian number. Oliver never sends qq1.
//   ai_call        → Riya: purpose "book" (profile seen) or "profile" (no CV:
//                    she asks about their work and books only if they fit)
//   team, reply_now, nurture, wait, stop → nothing here (the Team page shows
//                    Shailen's items; Emily and James run their own lists)
//
// SWITCH: relay_automations "agent_oliver" (daily_cap = his sends a day).
// OFF = trial mode: nothing is sent or queued; what he WOULD do is listed on
// the Team page. (Riya "book" calls keep going through "team_riya_auto" as
// before 21 Dec, because they were already live.)
//
// Every send passes the same checks as the other agents, read fresh right
// before it goes (STOP, a no, a closed stage, the team holding the chat, James
// already chasing, 20 hours since any automated message, Meta's limits), and
// the template must not have reached them in the last 30 days. 10am–7pm IST.
// =============================================================================
import {
  RULE, DAY, HOUR, ms, short, istDay, istHour, blockedReason, claimAndSend, sentToday,
  type Admin, type AgentsStore, type AgentRule,
} from '@/lib/agents/common';
import type { RunContext } from '@/lib/automation/run-context';
import { agentNote } from '@/lib/team/notes';
import { harrietAsks, QUALIFY_MAX_AGE_MS, type HarrietLead } from '@/lib/ai/harriet';
import { asksForCv, isManualLead } from '@/lib/manual-leads';
import { loadPlanner, loadDecisions, entriesOf, type IdxEntry, type PlanDecision } from './planner';
import { handToRiya, riyaAuto, agentQueuedToday, type RiyaAsk } from '@/lib/team/riya';

export const OLIVER_CHASE_KEY = 'oliver_chase';
const ACTING = new Set(['chase', 'send_template', 'qualify', 'ai_call']);
const PER_RUN = 10;
/**
 * A step still waiting for its turn (Riya's 20 calls a day, the daily limit) stays valid this long: since 24 Dec 2026 an
 * unchanged lead is not read again, and a lead that changed is held back (planner.changed) until Oliver has read it.
 */
const STALE_AFTER_DUE = 30 * DAY;
/** A step that could not go (a 20-hour gap, Meta's limit…) is tried again after this. */
const RETRY_MS = 3 * HOUR;
/** Riya's profile and Australia scripts went live in the CRM at this moment (21 Dec 2026, 18:36 IST). */
const RIYA_SCRIPTS_AT = Date.parse('2026-12-21T13:06:00Z');

export interface OliverAct { at: string; leadId: string; conv: string; name: string; action: string; to: string; text: string; shadow: boolean; ok: boolean }
export interface OliverStore {
  /** leadId → the decision time already carried out (or recorded in trial mode). */
  done: Record<string, string>;
  /** leadId → when that was, so the saved next step is counted from the day it really went. */
  when?: Record<string, string>;
  /** leadId → when a step last could not go, and why. */
  tried: Record<string, { at: string; why: string }>;
  log: OliverAct[];
  run?: { at: string; live: boolean; due: number; acted: number; would: number; skipped: string[] };
}
export interface ChaseAsk { leadId: string; name: string; phone: string; at: string; why: string }

const rankP = (e: IdxEntry) => (e.priority === 'high' ? 0 : e.priority === 'medium' ? 1 : 2);
const toName: Record<string, string> = { chase: 'James', send_template: 'Oliver', qualify: 'Harriet', ai_call: 'Riya' };

export async function runOliver(opts: {
  admin: Admin; durable: Admin; ctx: RunContext; ws: string; now: number; store: AgentsStore;
  rules: Map<string, AgentRule>; followUps: Record<string, unknown>;
}) {
  const { admin, durable, ctx, ws, now, store, rules, followUps } = opts;
  const o: OliverStore = (store.oliver ??= { done: {}, tried: {}, log: [] });
  const rule = rules.get(RULE.oliver);
  const live = !!rule?.enabled;
  const hour = istHour(now);
  const report = { live, due: 0, acted: 0, would: 0, skipped: [] as string[] };
  const finish = () => { o.run = { at: new Date(now).toISOString(), ...report, skipped: report.skipped.slice(0, 8) }; return report; };
  if (hour < 10 || hour >= 19) { report.skipped.push('outside 10am–7pm IST'); return finish(); }

  // 1. Oliver's due steps, best first.
  const [planner, callRow, riyaNow, riyaUsed] = await Promise.all([
    loadPlanner(admin, ws),
    admin.from('ai_call_settings').select('agent_synced_at').eq('workspace_id', ws).maybeSingle(),
    riyaAuto(admin, ws), agentQueuedToday(admin, ws, now),
  ]);
  // Riya's profile and Australia scripts reach her only when "Update agent" is pressed in
  // the CRM. Until then she would pitch a call to someone whose profile nobody has seen.
  const scriptLive = ms((callRow.data as { agent_synced_at: string | null } | null)?.agent_synced_at) >= RIYA_SCRIPTS_AT;
  const riyaFull = riyaNow.enabled && riyaUsed >= riyaNow.cap;                     // her day is full: the other steps go first
  if (live && !scriptLive) report.skipped.push('Riya\'s profile calls wait: press "Update agent" on the CRM AI Calls page');
  const changed = new Set(planner.changed || []);
  const due = entriesOf(planner)
    .filter((e) => !changed.has(e.leadId))
    .filter((e) => ACTING.has(e.action) && o.done[e.leadId] !== e.at)
    .filter((e) => !(live && e.action === 'ai_call' && (riyaFull || (!scriptLive && e.group === 'C_no_cv'))))
    .filter((e) => { const at = e.atMs + e.inDays * DAY; return at <= now && now - at < STALE_AFTER_DUE; })
    .filter((e) => !o.tried[e.leadId] || now - ms(o.tried[e.leadId].at) > RETRY_MS)
    .sort((a, b) => rankP(a) - rankP(b) || a.atMs - b.atMs);
  report.due = due.length;
  if (!due.length) return finish();
  const picks = due.slice(0, PER_RUN);
  const decisions = await loadDecisions(admin, ws, picks.map((e) => e.leadId));

  const cap = rule?.cap || 40;
  let sendsLeft = live ? cap - await sentToday(admin, ws, RULE.oliver, now) : 0;
  const [tplRes, riya, chaseRow, harrietRow] = await Promise.all([
    admin.from('relay_templates').select('name, variable_count').eq('workspace_id', ws),
    riyaAuto(admin, ws),
    admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', OLIVER_CHASE_KEY).maybeSingle(),
    admin.from('relay_automations').select('enabled').eq('workspace_id', ws).eq('key', 'qualifier').maybeSingle(),
  ]);
  const approved = new Map(((tplRes.data || []) as { name: string; variable_count: number | null }[]).map((t) => [t.name, t.variable_count ?? 1]));
  const harrietOn = approved.has('qq1') && !!(harrietRow.data as { enabled: boolean } | null)?.enabled;
  let chase: Record<string, ChaseAsk> = {};
  try { chase = (JSON.parse((chaseRow.data as { value: string } | null)?.value || '{}') as { items?: Record<string, ChaseAsk> }).items || {}; } catch { chase = {}; }
  let chaseChanged = false;
  let asks: (RiyaAsk & { d: PlanDecision })[] = [];
  const at = new Date(now).toISOString();
  const record = (d: PlanDecision, action: string, text: string, ok: boolean, shadow = !live) => {
    o.done[d.leadId] = d.at; (o.when ??= {})[d.leadId] = at; delete o.tried[d.leadId];
    o.log.push({ at, leadId: d.leadId, conv: d.convId, name: d.name, action, to: toName[action] || action, text, shadow, ok });
    if (shadow) report.would += 1; else if (ok) report.acted += 1;
    if (!shadow && ok) notes.push(agentNote(durable, ws, d.leadId, action === 'qualify' ? 'Harriet' : 'Oliver', text));
  };
  const notes: Promise<void>[] = [];
  const later = (d: PlanDecision, why: string) => { o.tried[d.leadId] = { at, why }; report.skipped.push(`${d.name}: ${why}`); };
  const drop = (d: PlanDecision, why: string) => { o.done[d.leadId] = d.at; (o.when ??= {})[d.leadId] = at; report.skipped.push(`${d.name}: ${why}`); };

  for (const e of picks) {
    if (!ctx.hasTime()) break;
    const full = decisions.get(e.leadId);
    // The index keeps the decision time to the minute: the same decision when the minutes match.
    if (!full || Math.round(ms(full.at) / 60_000) !== Math.round(e.atMs / 60_000)) continue;
    const d: PlanDecision = { ...full, at: e.at };
    // Australia leads: Lucy sends their messages; Oliver only hands them to Riya (21 Dec 2026).
    if (d.australia && !['ai_call', 'team', 'wait', 'stop', 'reply_now'].includes(d.action)) { drop(d, 'Australia lead: Lucy sends their messages'); continue; }
    const { data: conv } = await admin.from('relay_conversations').select('id, phone_e164, lead_id, last_message_at').eq('id', d.convId).maybeSingle();
    const c = conv as { id: string; phone_e164: string; lead_id: string | null; last_message_at: string | null } | null;
    if (!c) { drop(d, 'chat not found'); continue; }
    const person = { leadId: d.leadId, conv: c.id, phone: c.phone_e164, name: d.name };

    // Added by hand: never asked for a CV or their profile, by message or by phone (Shailen, 22 Dec 2026).
    if (d.action === 'qualify' || (d.action === 'send_template' && asksForCv(d.template)) || (d.action === 'ai_call' && d.purpose === 'profile')) {
      const { data: by, error: byErr } = await admin.from('leads').select('created_by').eq('id', d.leadId).maybeSingle();
      if (byErr) { later(d, 'could not check how they were added'); continue; }
      if (isManualLead(by as { created_by: string | null } | null)) { drop(d, 'added by hand: no CV request'); continue; }
    }

    // ---- James's call-booking chase -------------------------------------------------
    if (d.action === 'chase') {
      const { data: lead } = await admin.from('leads').select('eligibility, tags, stage').eq('id', d.leadId).maybeSingle();
      const l = lead as { eligibility: string | null; tags: string[] | null; stage: string | null } | null;
      if (!l || !['eligible', 'highly_eligible'].includes(l.eligibility || '')) { drop(d, 'the chase is only for eligible people'); continue; }
      if ((l.tags || []).includes('australia')) { drop(d, 'Australia lead: Lucy runs their follow-ups'); continue; }
      if (followUps[c.id]) { drop(d, 'already on James\'s chase'); continue; }
      const why = await blockedReason(admin, ws, person, now, { followUps });
      if (why && !/20 hours|Meta/.test(why)) { drop(d, why); continue; }
      if (!live) { record(d, 'chase', `Would put ${first(d.name)} on James's call-booking chase. ${short(d.reason, 120)}`, true); continue; }
      chase[c.id] = { leadId: d.leadId, name: d.name, phone: c.phone_e164, at, why: short(d.reason, 160) };
      chaseChanged = true;
      record(d, 'chase', `Put ${first(d.name)} on the call-booking chase. ${short(d.reason, 120)}`, true);
      continue;
    }

    // ---- a template now (or qq1 for the quick questions) ----------------------------------
    if (d.action === 'send_template' || d.action === 'qualify') {
      const template = d.template;
      if (d.action === 'qualify' || template === 'qq1') {
        // The quick questions are Harriet's: one sender, one daily limit (Shailen, 23 Dec 2026).
        if (harrietOn) {
          const { data: hl, error: hErr } = await admin.from('leads').select('eligibility, visa_type, tags, stage, created_at, profile_received').eq('id', d.leadId).maybeSingle();
          if (hErr) { later(d, 'could not check Harriet\'s list'); continue; }
          const h = hl as (HarrietLead & { created_at: string; profile_received: string | null }) | null;
          if (h && !h.profile_received && now - ms(h.created_at) < QUALIFY_MAX_AGE_MS && harrietAsks(h)) { drop(d, 'Harriet asks them the quick questions'); continue; }
        }
        // Not one of hers, or she is off: Riya asks the same questions on the phone (Indian mobiles only).
        if ((d.indian ?? /^\+91[6-9]\d{9}$/.test(c.phone_e164)) && !d.australia) { asks.push({ from: 'oliver', leadId: d.leadId, conv: c.id, name: d.name, why: `${short(d.reason, 140)} (profile call)`, at: d.at, purpose: 'profile', d }); continue; }
        drop(d, 'not on Harriet\'s list, and Riya calls Indian mobiles only'); continue;
      }
      if (!template || !approved.has(template)) { drop(d, `template ${template || '(none)'} is not approved`); continue; }
      if ((approved.get(template) ?? 1) > 1) { drop(d, `${template} needs more than a name`); continue; }
      const [why, recent] = await Promise.all([
        blockedReason(admin, ws, person, now, { followUps }),
        admin.from('relay_messages').select('id').eq('conversation_id', c.id).eq('template_name', template).neq('status', 'failed')
          .gte('created_at', new Date(now - 30 * DAY).toISOString()).limit(1),
      ]);
      if ((recent.data || []).length) { drop(d, `already had ${template} in the last 30 days`); continue; }
      // Anything in the last 20 hours counts, also a template the team sent by hand (no new read is made for those).
      if (!why && live && now - ms(c.last_message_at) < 20 * HOUR) { later(d, 'a message in the last 20 hours'); continue; }
      if (why) { if (/20 hours|Meta/.test(why)) later(d, why); else drop(d, why); continue; }
      if (!live) { record(d, d.action, `Would send ${template} to ${first(d.name)}. ${short(d.reason, 120)}`, true); continue; }
      if (sendsLeft <= 0) { later(d, `daily limit of ${cap} reached`); continue; }
      const { data: leadRow } = await admin.from('leads').select('visa_type').eq('id', d.leadId).maybeSingle();
      const r = await claimAndSend(admin, durable, ctx, ws, { ...person, visaType: (leadRow as { visa_type: string | null } | null)?.visa_type ?? null },
        `${RULE.oliver}_${template}_${istDay(now)}`, template, null);
      if (r.error === 'run budget') { later(d, 'no time left in this run'); break; }
      if (r.error === 'already claimed') { drop(d, `${template} already went today`); continue; }
      sendsLeft -= 1;
      record(d, d.action, r.sent ? `Sent ${template} to ${first(d.name)}. ${short(d.reason, 120)}` : `${template} to ${first(d.name)} failed: ${short(r.error, 80)}`, r.sent);
      continue;
    }

    // ---- Riya --------------------------------------------------------------------
    if (d.action === 'ai_call') {
      // Decisions made before 21 Dec carry no purpose or phone facts: they were "book" calls.
      const indian = d.indian ?? /^\+91[6-9]\d{9}$/.test(c.phone_e164);
      if (!indian) { drop(d, 'Riya calls Indian mobiles only'); continue; }
      asks.push({ from: 'oliver', leadId: d.leadId, conv: c.id, name: d.name, why: short(d.reason, 160), at: d.at, purpose: d.australia ? 'aus' : d.purpose === 'profile' ? 'profile' : 'book', d });
    }
  }

  // Riya's calls: "book" calls go whenever hand-overs to Riya are on (as before 21 Dec);
  // "profile" calls only when Oliver's own switch is on too.
  if (live && !scriptLive) {
    for (const a of asks.filter((x) => x.purpose !== 'book')) later(a.d, 'Riya\'s script needs "Update agent" first');
    asks = asks.filter((x) => x.purpose === 'book');
  }
  if (asks.length) {
    const go = asks.filter((a) => riya.enabled && (a.purpose === 'book' || live));   // profile and Australia calls only when Oliver is live
    for (const a of asks.filter((x) => !go.includes(x))) {
      record(a.d, 'ai_call', `Would ask Riya to call ${first(a.name)} (${a.purpose === 'book' ? 'book the call' : a.purpose === 'aus' ? 'Australia script' : 'profile questions'}). ${short(a.why, 110)}`, true, true);
    }
    if (go.length) {
      const r = await handToRiya(admin, durable, ws, now, go, 6);
      for (const a of go) {
        const ok = r.done.find((h) => h.leadId === a.leadId);
        const no = r.refused[a.leadId];
        if (ok) record(a.d, 'ai_call', `Asked Riya to call ${first(a.name)} (${a.purpose === 'book' ? 'book the call' : a.purpose === 'aus' ? 'Australia script' : 'profile questions'}). ${short(a.why, 110)}`, true, false);
        else if (no) drop(a.d, `Riya: ${no}`);
        else later(a.d, 'Riya\'s daily limit for hand-overs');
      }
      (store.handoffs ??= []).push(...r.done);
    }
  }

  if (chaseChanged) {
    for (const [k, v] of Object.entries(chase)) if (now - ms(v.at) > 10 * DAY) delete chase[k];
    await durable.from('relay_settings').upsert({ workspace_id: ws, key: OLIVER_CHASE_KEY, value: JSON.stringify({ items: chase }), updated_at: at }, { onConflict: 'workspace_id,key' });
  }
  // Keep the store small.
  const keepIds = new Set(Object.keys(planner.idx));
  for (const k of Object.keys(o.done)) if (!keepIds.has(k)) delete o.done[k];
  for (const k of Object.keys(o.when || {})) if (!keepIds.has(k)) delete o.when![k];
  for (const [k, v] of Object.entries(o.tried)) if (now - ms(v.at) > 2 * DAY) delete o.tried[k];
  o.log = o.log.slice(-250);
  await Promise.all(notes);
  return finish();
}

const first = (n: string | null | undefined) => (n || 'Lead').trim().split(/\s+/)[0];
