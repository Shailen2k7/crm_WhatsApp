// =============================================================================
// THE AGENTS RUN — every 5 minutes (netlify/functions/agents.mts).
// Coach (once a day, after 8pm IST, alone in its run) · otherwise the
// Call screener (Charlotte), the Show-up & After-call agent, then the Nurture agent. Each only sends when its
// switch (relay_automations agent_noshow / agent_aftercall / agent_nurture) is ON.
// =============================================================================
import type { RunContext } from '@/lib/automation/run-context';
import { loadIndex } from '@/lib/ai/store';
import { loadAgents, saveAgents, loadRules, RULE, istDay, istHour, type Admin } from './common';
import { runShowup } from './showup';
import { runNurture } from './nurture';
import { runScreener } from './screener';
import { coachDue, runCoach } from './coach';
import { loadSummary } from '@/lib/planner/planner';
import { handToRiya, riyaAuto, type RiyaAsk } from '@/lib/team/riya';

export async function runAgents(opts: { admin: Admin; durable: Admin; ctx: RunContext; only?: 'coach' | 'nurture_build' }) {
  const { admin, durable, ctx } = opts;
  const now = Date.now();
  const deadline = now + 21_500;
  const { data: wsRow } = await admin.from('workspaces').select('id').order('created_at', { ascending: true }).limit(1).maybeSingle();
  const ws = (wsRow as { id: string } | null)?.id;
  if (!ws) return { skipped: 'no workspace' };
  const [store, rules, idx] = await Promise.all([loadAgents(admin, ws), loadRules(admin, ws), loadIndex(admin, ws)]);
  const report: Record<string, unknown> = {};
  try {
    if (opts.only === 'coach' || (!opts.only && coachDue(store, now))) {
      const r = await runCoach(admin, ws, now, store, deadline);
      report.coach = r ? r.headline : 'numbers gathered; the report is written on the next run';
    } else if (opts.only !== 'nurture_build' && rules.get(RULE.nurture)?.enabled && store.nurture?.day !== istDay(now) && istHour(now) >= 10 && istHour(now) < 19) {
      // The day's nurture list (Claude picks a message per person) gets a run to itself.
      const n = await runNurture({ admin, durable, ctx, ws, now, store, rules, followUps: idx.followUps || {} });
      report.nurture = n;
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
      // HAND-OVERS TO RIYA: Oliver's "AI call now" decisions and George's requests,
      // only while the team_riya_auto switch is on, a few per run, 20 a day.
      if (opts.only !== 'nurture_build' && ctx.hasTime() && (await riyaAuto(admin, ws)).enabled) {
        const calls = (await loadSummary(admin, ws)).top.ai_call || [];      // Oliver's "call now" decisions, best first
        const seen = (store.seen ??= {});
        const fromOliver: RiyaAsk[] = calls
          .filter((d) => d.priority !== 'low' && now - new Date(d.at).getTime() < 2 * 86_400_000 && seen[d.leadId] !== d.at)
          .map((d) => ({ from: 'oliver' as const, leadId: d.leadId, conv: d.conv, name: d.name, why: d.reason, at: d.at }));
        const fromGeorge: RiyaAsk[] = (store.asks || []).filter((a) => !a.done && !a.refused).map((a) => ({ from: 'george' as const, ...a }));
        const asks = [...fromGeorge, ...fromOliver].slice(0, 8);
        const r = await handToRiya(admin, durable, ws, now, asks);
        for (const a of asks) {
          const ok = r.done.find((h) => h.leadId === a.leadId);
          const no = r.refused[a.leadId];
          if (!ok && !no) continue;                                            // not reached this run (daily limit): try again later
          if (a.from === 'oliver') seen[a.leadId] = a.at;
          else { const g = (store.asks || []).find((x) => x.leadId === a.leadId); if (g) { if (ok) g.done = ok.at; else g.refused = no; } }
        }
        (store.handoffs ??= []).push(...r.done);
        const still = new Set(calls.map((d) => d.leadId));
        for (const k of Object.keys(seen)) if (!still.has(k)) delete seen[k];
        report.riya = { handed: r.done.length, refused: Object.keys(r.refused).length };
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
