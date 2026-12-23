// =============================================================================
// THE AGENTS RUN — every 5 minutes (netlify/functions/agents.mts).
// Coach (once a day, after 8pm IST, alone in its run) · otherwise the
// Call screener (Charlotte), the Show-up & After-call agent, Riya's hand-overs, then the Nurture agent. Oliver's steps go in his own run (only: 'oliver'). Each only sends when its
// switch (relay_automations agent_noshow / agent_aftercall / agent_nurture) is ON.
// =============================================================================
import type { RunContext } from '@/lib/automation/run-context';
import { loadIndex } from '@/lib/ai/store';
import { loadAgents, saveAgents, loadRules, RULE, istDay, istHour, type Admin } from './common';
import { runShowup } from './showup';
import { runNurture } from './nurture';
import { runWakeUp, wakeDue } from './wakeup';
import { runOffers, offersDue } from './offers';
import { runScreener } from './screener';
import { coachDue, runCoach } from './coach';
import { handToRiya, riyaAuto, type RiyaAsk } from '@/lib/team/riya';
import { runAustralia } from '@/lib/aus/journey';
import { runOliver } from '@/lib/planner/act';

export async function runAgents(opts: { admin: Admin; durable: Admin; ctx: RunContext; only?: 'coach' | 'nurture_build' | 'oliver' }) {
  const { admin, durable, ctx } = opts;
  const now = Date.now();
  const deadline = now + 21_500;
  const { data: wsRow } = await admin.from('workspaces').select('id').order('created_at', { ascending: true }).limit(1).maybeSingle();
  const ws = (wsRow as { id: string } | null)?.id;
  if (!ws) return { skipped: 'no workspace' };
  const [store, rules, idx] = await Promise.all([loadAgents(admin, ws), loadRules(admin, ws), loadIndex(admin, ws)]);
  const report: Record<string, unknown> = {};
  try {
    if (opts.only === 'oliver') {
      // OLIVER has a run of his own (22 Dec 2026, netlify/functions/oliver.mts). Last in the
      // shared run, he was left with no time: 179 steps due, none done.
      report.oliver = await runOliver({ admin, durable, ctx, ws, now, store, rules, followUps: idx.followUps || {} });
    } else if (opts.only === 'coach' || (!opts.only && coachDue(store, now))) {
      const r = await runCoach(admin, ws, now, store, deadline);
      report.coach = r ? r.headline : 'numbers gathered; the report is written on the next run';
    } else if (opts.only !== 'nurture_build' && rules.get(RULE.nurture)?.enabled && store.nurture?.day !== istDay(now) && istHour(now) >= 10 && istHour(now) < 19) {
      // The day's nurture list (Claude picks a message per person) gets a run to itself.
      const n = await runNurture({ admin, durable, ctx, ws, now, store, rules, followUps: idx.followUps || {} });
      report.nurture = n;
    } else if (!opts.only && rules.get(RULE.nurture)?.enabled && wakeDue(store, now) && Math.floor(now / 300_000) % 3 === 0) {
      // So does her list of quiet people to wake up: at most one run in three, so if it ever fails the other agents still work.
      try { report.wake = await runWakeUp({ admin, durable, ctx, ws, now, store, rule: rules.get(RULE.nurture), followUps: idx.followUps || {} }); }
      catch (e) { report.wake = { error: e instanceof Error ? e.message : 'failed' }; }
    } else if (!opts.only && rules.get(RULE.offers)?.enabled && offersDue(store, now) && Math.floor(now / 300_000) % 3 === 1) {
      // The day's offers list, on a different run than the wake-up list.
      try { report.offers = await runOffers({ admin, durable, ctx, ws, now, store, rule: rules.get(RULE.offers), followUps: idx.followUps || {} }); }
      catch (e) { report.offers = { error: e instanceof Error ? e.message : 'failed' }; }
    } else {
      const followUps = idx.followUps || {};
      // CHARLOTTE first: a booking made a minute ago should be asked for LinkedIn on this run.
      if (opts.only !== 'nurture_build') {
        try {
          const c = await runScreener({ admin, durable, ctx, ws, now, store, rules });
          store.screenRun = { at: new Date(now).toISOString(), shadow: c.shadow, checked: c.checked, skipped: c.skipped.slice(0, 5) };
          report.screener = c;
        } catch (e) { report.screener = { error: e instanceof Error ? e.message : 'failed' }; }
      }
      if (opts.only !== 'nurture_build' && ctx.hasTime()) {
        const s = await runShowup({ admin, durable, ctx, ws, now, store, rules, followUps });
        report.showup = { sent: s.sent, planned: s.planned.length, skipped: s.skipped.slice(0, 10) };
      }
      // HAND-OVERS TO RIYA from George (missed call / silent after the call), while team_riya_auto is on.
      if (opts.only !== 'nurture_build' && ctx.hasTime() && (await riyaAuto(admin, ws)).enabled) {
        const asks: RiyaAsk[] = (store.asks || []).filter((a) => !a.done && !a.refused).map((a) => ({ from: 'george' as const, purpose: 'book' as const, ...a })).slice(0, 6);
        if (asks.length) {
          const r = await handToRiya(admin, durable, ws, now, asks);
          for (const a of asks) {
            const ok = r.done.find((h) => h.leadId === a.leadId);
            const no = r.refused[a.leadId];
            const g = (store.asks || []).find((x) => x.leadId === a.leadId);
            if (g && ok) g.done = ok.at; else if (g && no) g.refused = no;
          }
          (store.handoffs ??= []).push(...r.done);
          report.riya = { handed: r.done.length, refused: Object.keys(r.refused).length };
        }
      }
      // LUCY · the Australia journey after James's check (lib/aus/journey.ts). Australia leads only.
      if (opts.only !== 'nurture_build' && ctx.hasTime()) {
        try { report.australia = await runAustralia({ admin, durable, ctx, ws, now, store, rules, followUps }); }
        catch (e) { report.australia = { error: e instanceof Error ? e.message : 'failed' }; }
      }
      if (!opts.only && !wakeDue(store, now) && ctx.hasTime()) {
        try { report.wake = await runWakeUp({ admin, durable, ctx, ws, now, store, rule: rules.get(RULE.nurture), followUps }); }
        catch (e) { report.wake = { error: e instanceof Error ? e.message : 'failed' }; }
      }
      if (!opts.only && !offersDue(store, now) && ctx.hasTime()) {
        try { report.offers = await runOffers({ admin, durable, ctx, ws, now, store, rule: rules.get(RULE.offers), followUps }); }
        catch (e) { report.offers = { error: e instanceof Error ? e.message : 'failed' }; }
      }
      if (ctx.hasTime()) {
        if (opts.only === 'nurture_build') store.nurture = undefined;
        const n = await runNurture({ admin, durable, ctx, ws, now, store, rules, followUps, force: opts.only === 'nurture_build' });
        report.nurture = n;
      }
    }
  } finally {
    await saveAgents(durable, ws, store);
  }
  return report;
}
