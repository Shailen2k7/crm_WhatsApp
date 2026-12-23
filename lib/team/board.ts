// =============================================================================
// THE TEAM BOARD — composed from each agent's own records (Shailen, 16 Dec 2026).
// Nothing is stored for this page: the Planner's decisions, the Assistant's
// activity, AI calls, the agents' activity, sent rows and meetings are read and
// arranged, so the board can never disagree with what actually happened.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadConfig, loadIndex } from '@/lib/ai/store';
import { loadSummary, loadDecisions } from '@/lib/planner/planner';
import { loadState, loadStates } from '@/lib/ai/store';
import { loadAgents, loadRules, RULE, DAY, ms, istDay, short } from '@/lib/agents/common';
import { hasProfile } from '@/lib/planner/planner';
import { AGENTS, AGENT_NAME, ASSIGNEE, type AgentId } from './names';
import { agentQueuedToday, riyaAuto } from './riya';
import { loadLearned } from '@/lib/ai/learned';

const AUS_KEYS = ['new_lead_first_aus', 'aus_a2', 'aus_a3', 'aus_a4'];
const ACTION_VERB: Record<string, string> = { ai_call: 'Call', reply_now: 'Reply to', chase: 'Book a call with', qualify: 'Ask the quick questions:', nurture: 'Nurture', send_template: 'Send a template to', team: 'Needs you:' };
/** Oliver's revenue groups, as shown on the Team page. */
const GROUP_LABEL: Record<string, string> = { A_eligible: 'Eligible, no call yet', B_after_call: 'After the call, deciding', C_no_cv: 'Good field, no CV yet', D_missed: 'Missed their call' };
const OUTCOME: Record<string, string> = { booked: 'call booked', callback_requested: 'asked for a callback', not_interested: 'not interested', no_conversation: 'could not talk', no_answer: 'no answer', other: 'spoke, no booking' };
const fmtSlot = (iso: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(iso));
const first = (n: string | null | undefined) => (n || 'Lead').trim().split(/\s+/).slice(0, 2).join(' ');

interface Line { at: string; text: string; leadId?: string | null }
interface Msg { at: string; from: string; to?: string; text: string; leadId?: string | null }

export async function buildBoard(admin: SupabaseClient, ws: string, now: number) {
  const midnightMs = new Date(`${istDay(now)}T00:00:00+05:30`).getTime();
  const midnight = new Date(midnightMs).toISOString();
  const weekAgo = new Date(now - 7 * DAY).toISOString();
  const isToday = (iso: string | null | undefined) => ms(iso) >= midnightMs;

  const [planner, agents, idx, aiCfg, rules, riya, riyaToday, ruleRows, callCfg, callsToday, callsQueued, meetWeek, upcoming, won, sentToday, ausActive, ahead] = await Promise.all([
    loadSummary(admin, ws), loadAgents(admin, ws), loadIndex(admin, ws), loadConfig(admin, ws), loadRules(admin, ws),
    riyaAuto(admin, ws), agentQueuedToday(admin, ws, now),
    admin.from('relay_automations').select('key, enabled').eq('workspace_id', ws).in('key', ['qualifier', ...AUS_KEYS]),
    admin.from('ai_call_settings').select('enabled, daily_cap').eq('workspace_id', ws).maybeSingle(),
    admin.from('ai_calls').select('id, lead_id, name, status, outcome, summary, dialed_at, ended_at, meeting_id, callback_note, created_by, attempt, updated_at')
      .eq('workspace_id', ws).eq('is_test', false).neq('status', 'queued').gte('updated_at', midnight).order('updated_at', { ascending: false }).limit(200),
    admin.from('ai_calls').select('id, lead_id, name, due_at, created_by, attempt').eq('workspace_id', ws).eq('is_test', false).eq('status', 'queued').order('due_at').limit(200),
    admin.from('meetings').select('id, lead_id, client_name, starts_at, status, created_at, source').eq('workspace_id', ws)
      .or(`created_at.gte.${weekAgo},starts_at.gte.${weekAgo}`).limit(1000),
    admin.from('meetings').select('id, lead_id, client_name, starts_at').eq('workspace_id', ws).eq('status', 'upcoming')
      .gte('starts_at', new Date(now).toISOString()).lte('starts_at', new Date(now + 2 * DAY).toISOString()).order('starts_at').limit(30),
    admin.from('leads').select('id, amount_total, amount_paid, currency, won_at').eq('workspace_id', ws).gte('won_at', weekAgo).limit(200),
    admin.from('relay_automation_sent').select('automation_key, lead_id, sent_at, detail').eq('workspace_id', ws).eq('ok', true)
      .in('automation_key', ['qualifier', ...AUS_KEYS]).gte('sent_at', midnight).order('sent_at', { ascending: false }).limit(300),
    admin.from('relay_automation_sent').select('id', { count: 'exact', head: true }).eq('workspace_id', ws).eq('ok', true)
      .eq('automation_key', 'new_lead_first_aus').gte('sent_at', new Date(now - 8 * DAY).toISOString()),
    // The calls in the next 7 days, and whether each one is with someone whose profile we have seen.
    admin.from('meetings').select('lead_id, leads(eligibility, eligibility_source, profile_received, cv_path, last_note_author_id)').eq('workspace_id', ws).eq('status', 'upcoming')
      .gte('starts_at', new Date(now).toISOString()).lte('starts_at', new Date(now + 7 * DAY).toISOString()).limit(300),
  ]);

  const on = new Map(((ruleRows.data || []) as { key: string; enabled: boolean }[]).map((r) => [r.key, r.enabled]));
  type Call = { id: string; lead_id: string | null; name: string | null; status: string; outcome: string | null; summary: string | null; meeting_id: string | null; callback_note: string | null; created_by: string | null; attempt: number; updated_at: string };
  const calls = (callsToday.data || []) as Call[];
  const queued = (callsQueued.data || []) as { id: string; lead_id: string | null; name: string | null; due_at: string; created_by: string | null; attempt: number }[];
  type Meet = { id: string; lead_id: string | null; client_name: string | null; starts_at: string; status: string; created_at: string; source: string | null };
  const meets = (meetWeek.data || []) as Meet[];
  const sent = (sentToday.data || []) as { automation_key: string; lead_id: string | null; sent_at: string; detail: string | null }[];

  // Names for rows that only carry a lead id.
  const needNames = [...new Set(sent.map((s) => s.lead_id).filter(Boolean) as string[])];
  const nameOf = new Map<string, string>();
  for (let i = 0; i < needNames.length; i += 150) {
    const { data } = await admin.from('leads').select('id, full_name').in('id', needNames.slice(i, i + 150));
    for (const l of (data || []) as { id: string; full_name: string | null }[]) nameOf.set(l.id, l.full_name || 'Lead');
  }
  const convLead = new Map<string, string | null>();
  const actToday = idx.activity.filter((a) => isToday(a.at));
  const convIds = [...new Set(actToday.map((a) => a.conversationId))];
  for (let i = 0; i < convIds.length; i += 150) {
    const { data } = await admin.from('relay_conversations').select('id, lead_id').in('id', convIds.slice(i, i + 150));
    for (const c of (data || []) as { id: string; lead_id: string | null }[]) convLead.set(c.id, c.lead_id);
  }

  // ---- the scoreboard --------------------------------------------------------------
  const bookedToday = meets.filter((m) => isToday(m.created_at) && m.status !== 'cancelled').length;
  const bookedWeek = meets.filter((m) => ms(m.created_at) >= now - 7 * DAY && m.status !== 'cancelled').length;
  const heldWeek = meets.filter((m) => m.status === 'completed' && ms(m.starts_at) >= now - 7 * DAY).length;
  const heldToday = meets.filter((m) => m.status === 'completed' && isToday(m.starts_at)).length;
  const noShowWeek = meets.filter((m) => m.status === 'no_show' && ms(m.starts_at) >= now - 7 * DAY).length;
  const wonRows = (won.data || []) as { amount_total: number | null; amount_paid: number | null; currency: string | null }[];
  const byCur = new Map<string, number>();
  for (const w of wonRows) byCur.set(w.currency || 'INR', (byCur.get(w.currency || 'INR') || 0) + (Number(w.amount_total) || Number(w.amount_paid) || 0));
  const money = [...byCur.entries()].filter(([, v]) => v > 0).map(([c, v]) => { try { return new Intl.NumberFormat(c === 'INR' ? 'en-IN' : 'en-GB', { style: 'currency', currency: c, notation: 'compact', maximumFractionDigits: 1 }).format(v); } catch { return `${c} ${Math.round(v)}`; } }).join(' + ');
  type Ahead = { lead_id: string | null; leads: { eligibility: string | null; eligibility_source: string | null; profile_received: boolean | null; cv_path: string | null; last_note_author_id: string | null } | null };
  const aheadRows = (ahead.data || []) as unknown as Ahead[];
  const aheadGood = aheadRows.filter((r) => r.leads && (hasProfile(r.leads) || !!r.leads.last_note_author_id) && r.leads.eligibility !== 'not_eligible').length;
  const score = {
    bookedToday, bookedWeek, heldToday, heldWeek, noShowWeek, aheadWeek: aheadRows.length, aheadGood,
    showUp: heldWeek + noShowWeek ? Math.round((100 * heldWeek) / (heldWeek + noShowWeek)) : null,
    wonWeek: wonRows.length, wonValue: money || null,
  };

  // ---- Oliver's work: every decision is a piece of work for someone ---------------------
  // Oliver's own summary (rewritten every 10 minutes) already holds the counts and the first few items per teammate.
  const actionsOf = (a: AgentId | 'shailen') => Object.keys(ASSIGNEE).filter((k) => ASSIGNEE[k] === a);
  const forAgent = (a: AgentId | 'shailen') => actionsOf(a).flatMap((k) => planner.top[k] || []);
  const dueFor = (a: AgentId | 'shailen') => actionsOf(a).reduce((n, k) => n + (planner.due[k] || 0), 0);
  const lastRun = planner.lastRun;
  const oli = agents.oliver;
  const oliverOn = !!rules.get(RULE.oliver)?.enabled;
  const oliToday = (oli?.log || []).filter((x) => isToday(x.at));
  const groups = planner.groups || {};
  const queuedLeadIds = new Set(queued.map((q) => q.lead_id));
  const calledLeadIds = new Set(calls.map((c) => c.lead_id));

  // ---- the team channel -------------------------------------------------------------------
  const channel: Msg[] = [];
  for (const h of agents.handoffs || []) if (ms(h.at) >= now - 2 * DAY) channel.push({ at: h.at, from: AGENT_NAME[h.from as AgentId] || h.from, to: AGENT_NAME[h.to as AgentId] || h.to, text: `Call ${first(h.name)}. ${short(h.why, 140)}`, leadId: h.leadId });
  // Lucy's Australia journey after James's check (lib/aus/journey.ts).
  for (const x of (agents.aus?.log || []).filter((y) => isToday(y.at))) channel.push({ at: x.at, from: 'Lucy', text: x.text, leadId: x.leadId });
  // Oliver's steps that were carried out (or, in trial mode, would have been).
  for (const x of oliToday) channel.push({ at: x.at, from: 'Oliver', to: x.to === 'Oliver' ? undefined : x.to, text: x.text, leadId: x.leadId });
  for (const d of planner.channel.filter((x) => ASSIGNEE[x.action] && isToday(x.at) && (x.action === 'team' || !oliToday.some((o) => o.leadId === x.leadId)))) {
    const to = ASSIGNEE[d.action]!;
    if (to === 'riya' && (agents.handoffs || []).some((h) => h.leadId === d.leadId && h.at >= d.at)) continue;   // shown as the real hand-over above
    if (to === 'oliver' || ['chase', 'qualify'].includes(d.action)) continue;                             // carried out by Oliver himself, shown above
    channel.push({ at: d.at, from: 'Oliver', to: to === 'shailen' ? 'Shailen' : AGENT_NAME[to], text: `${ACTION_VERB[d.action] || d.action} ${first(d.name)}${d.template ? ` (${d.template})` : ''}. ${short(d.todo || d.reason, 140)}${to === 'riya' && !riya.enabled ? ' (suggestion: hand-overs to Riya are off)' : ''}`, leadId: d.leadId });
  }
  for (const c of calls.filter((x) => x.status !== 'cancelled')) {
    const what = c.status === 'not_connected' ? 'no answer' : OUTCOME[c.outcome || ''] || c.outcome || c.status;
    const toJames = c.status === 'ended' && !c.meeting_id && ['other', 'no_conversation', 'callback_requested'].includes(c.outcome || '');
    channel.push({ at: c.updated_at, from: 'Riya', to: c.meeting_id ? 'George' : toJames ? 'James' : undefined,
      text: c.meeting_id ? `Booked ${first(c.name)} on the phone. Make sure they join.` : toJames ? `Spoke to ${first(c.name)} (${what}). Please continue on WhatsApp.` : `Called ${first(c.name)}: ${what}.`, leadId: c.lead_id });
  }
  for (const a of actToday) {
    if (a.kind === 'wait' || a.kind === 'media' || a.kind === 'text') continue;
    const leadId = convLead.get(a.conversationId) || null;
    if (a.kind === 'qualify') channel.push({ at: a.at, from: 'Harriet', text: `Asked ${first(a.name)} the 3 quick questions.`, leadId });
    else if (a.kind === 'booked' || a.kind === 'rescheduled') channel.push({ at: a.at, from: 'James', to: 'George', text: `${first(a.name)}: ${short(a.note, 120)} Make sure they join.`, leadId });
    else if (a.kind === 'handoff' || a.kind === 'alerted') channel.push({ at: a.at, from: 'James', to: 'Shailen', text: `${first(a.name)}: ${short(a.note, 150)}`, leadId });
    else channel.push({ at: a.at, from: 'James', text: `${first(a.name)}: ${short(a.note, 150)}`, leadId });
  }
  const agentFrom: Record<string, string> = { showup: 'George', aftercall: 'George', nurture: 'Emily', coach: 'Arthur', screener: 'Charlotte' };
  for (const a of agents.activity.filter((x) => isToday(x.at) && x.agent !== 'coach')) channel.push({ at: a.at, from: agentFrom[a.agent] || a.agent, text: `${first(a.name)}: ${short(a.note, 150)}`, leadId: a.leadId });
  const coach = agents.coach[agents.coach.length - 1] || null;
  if (coach && ms(coach.at) >= now - 30 * 3_600_000) {
    channel.push({ at: coach.at, from: 'Arthur', to: 'Team', text: coach.headline });
    coach.focus.forEach((f, i) => channel.push({ at: new Date(ms(coach.at) - (i + 1)).toISOString(), from: 'Arthur', to: i === 0 ? 'Oliver' : 'Team', text: `Priority ${i + 1}: ${f}` }));
  }
  for (const t of agents.todo.filter((x) => isToday(x.at))) channel.push({ at: t.at, from: t.by === 'charlotte' ? 'Charlotte' : t.by === 'oliver' ? 'Oliver' : 'George', to: 'Shailen', text: t.what, leadId: t.leadId });
  for (const s of sent.filter((x) => AUS_KEYS.includes(x.automation_key))) channel.push({ at: s.sent_at, from: 'Lucy', text: `Sent ${s.detail || s.automation_key} to ${first(nameOf.get(s.lead_id || '') || 'an Australia lead')}.`, leadId: s.lead_id });
  for (const m of meets.filter((x) => isToday(x.created_at) && x.source === 'booking_page')) channel.push({ at: m.created_at, from: 'Booking page', to: 'George', text: `${first(m.client_name)} booked ${fmtSlot(m.starts_at)}.`, leadId: m.lead_id });
  channel.sort((a, b) => b.at.localeCompare(a.at));

  // ---- each agent: status, today, lined up ------------------------------------------------------
  const done = (name: string) => channel.filter((m) => m.from === name && isToday(m.at)).slice(0, 8).map((m) => ({ at: m.at, text: m.to ? `→ ${m.to}: ${m.text}` : m.text, leadId: m.leadId }));
  const suggest = (a: AgentId | 'shailen', n = 6): Line[] => forAgent(a).slice(0, n).map((d) => ({ at: d.at, text: `${first(d.name)} — ${short(d.reason, 90)}`, leadId: d.leadId }));
  const jamesToday = actToday.filter((a) => a.kind !== 'qualify' && a.kind !== 'wait');
  const followUps = Object.entries(idx.followUps || {});
  // The Assistant's list can still hold chats a teammate already gave back or closed (a run that was mid-flight
  // saves its copy): the chat's own record decides, exactly as on the Assistant page.
  const holdStates = await loadStates(admin, ws, Object.keys(idx.holds || {}));
  const holds = Object.entries(idx.holds || {}).filter(([conv]) => holdStates.get(conv)?.status === 'hold');
  const callOn = !!(callCfg.data as { enabled: boolean } | null)?.enabled;
  const riyaSuggest = Math.max(0, dueFor('riya') - forAgent('riya').filter((d) => queuedLeadIds.has(d.leadId) || calledLeadIds.has(d.leadId)).length);
  const george = rules.get(RULE.noShow)?.enabled || rules.get(RULE.afterCall)?.enabled;
  const georgeToday = agents.activity.filter((a) => isToday(a.at) && (a.agent === 'showup' || a.agent === 'aftercall')).length;
  const emilyToday = agents.activity.filter((a) => isToday(a.at) && a.agent === 'nurture').length;
  const harrietToday = sent.filter((s) => s.automation_key === 'qualifier').length;
  const lucyToday = sent.filter((s) => AUS_KEYS.includes(s.automation_key)).length;
  const lucyOn = AUS_KEYS.some((k) => on.get(k));
  const ausRun = agents.aus?.run;
  const screenOn = !!rules.get(RULE.screener)?.enabled;
  const screens = Object.values(agents.screen || {}).filter((e) => ms(e.startsAt) >= now - 3_600_000).sort((a, b) => ms(a.startsAt) - ms(b.startsAt));
  const screenWhat = (e: NonNullable<typeof agents.screen>[string]) => e.cancelled ? `cancelled: ${e.decided?.reason || ''}`
    : e.decided ? `${e.decided.shadow ? 'would ' : ''}${e.decided.decision === 'keep' ? 'keep' : e.decided.decision === 'cancel' ? 'cancel' : 'ask you'}: ${e.decided.reason}`
    : e.reminded || e.shadowRemind ? `${e.shadowRemind && !e.reminded ? 'would remind' : 'reminded'}, waiting for LinkedIn`
    : e.asked || e.shadowAsk ? `${e.shadowAsk && !e.asked ? 'would ask' : 'asked'} for LinkedIn, waiting`
    : e.note || 'profile on file, checks 2 hours before';
  const up = (upcoming.data || []) as { id: string; lead_id: string | null; client_name: string | null; starts_at: string }[];

  const cards: Record<AgentId, { on: boolean; now: string; stat: string; done: Line[]; next: Line[]; note?: string }> = {
    oliver: {
      on: oliverOn && !!lastRun && now - ms(lastRun.at) < 45 * 60_000,
      now: !oliverOn ? `Trial mode · would act on ${oliToday.length} today` : lastRun && lastRun.due > lastRun.decided ? `Acting · ${lastRun.due - lastRun.decided} leads waiting for a fresh look` : `Acting · ${oliToday.filter((x) => !x.shadow && x.ok).length} steps handed out today`,
      stat: `A ${groups.A_eligible || 0} · B ${groups.B_after_call || 0} · C ${groups.C_no_cv || 0} · D ${groups.D_missed || 0} · ${planner.dueTotal} steps due`,
      done: oliToday.slice().reverse().slice(0, 8).map((x) => ({ at: x.at, text: `${x.to !== 'Oliver' ? `→ ${x.to}: ` : ''}${short(x.text, 120)}`, leadId: x.leadId })),
      next: [
        ...Object.entries(GROUP_LABEL).map(([k, label]) => ({ at: '', text: `${k[0]} · ${label}: ${groups[k] || 0}` })),
        { at: '', text: lastRun ? `${Math.max(0, lastRun.due - lastRun.decided)} leads to read (only chats that changed)${lastRun.note ? ` · ${lastRun.note}` : ''}` : 'First run 10 minutes after the upload' },
        ...(coach ? coach.focus.slice(0, 2).map((f) => ({ at: coach.at, text: `Arthur's priority: ${short(f, 110)}` })) : []),
      ],
      note: `${oliverOn ? 'Switch on: his steps are carried out' : 'Switch off: trial mode, nothing is sent'} · Riya hand-overs ${riya.enabled ? `on, ${riyaToday} of ${riya.cap} today` : 'off'}`,
    },
    riya: {
      on: callOn,
      now: !callOn ? 'Calling is off' : queued.length ? `${queued.length} calls waiting` : 'Queue is empty',
      stat: `${calls.filter((c) => c.status !== 'cancelled').length} calls today · ${calls.filter((c) => c.meeting_id).length} booked`,
      done: done('Riya'),
      next: [...queued.slice(0, 6).map((q) => ({ at: q.due_at, text: `${first(q.name)}${q.attempt > 1 ? ' (2nd try)' : ''}${q.created_by ? '' : ' · sent by the team'}`, leadId: q.lead_id })),
        ...(riyaSuggest ? [{ at: '', text: `Oliver suggests ${riyaSuggest} more calls${riya.enabled ? ' (up to 20 a day are handed over)' : ' (hand-overs are off)'}` }] : [])],
    },
    james: {
      on: aiCfg.enabled,
      now: aiCfg.enabled ? `${followUps.length} people in the call-booking chase` : 'Off',
      stat: `${jamesToday.length} actions today · ${jamesToday.filter((a) => a.kind === 'booked').length} booked`,
      done: done('James'),
      next: [...followUps.sort((a, b) => ms(a[1].lastAt || a[1].since) - ms(b[1].lastAt || b[1].since)).slice(0, 5).map(([, f]) => ({ at: f.lastAt || f.since, text: `${first(f.name)} — follow-up ${f.step + 1} of 7 next`, leadId: f.leadId })),
        ...(dueFor('james') ? [{ at: '', text: `Oliver flags ${dueFor('james')} chats that need a reply` }] : [])],
    },
    george: {
      on: !!george,
      now: !george ? 'Off' : `${up.length} calls in the next 2 days`,
      stat: `${georgeToday} messages today · ${agents.todo.length} to-dos for you`,
      done: done('George'),
      next: [...up.slice(0, 4).map((m) => ({ at: m.starts_at, text: `${first(m.client_name)} — call ${fmtSlot(m.starts_at)}`, leadId: m.lead_id })),
        ...(agents.lineup?.showup || []).slice(0, 5).map((j) => ({ at: agents.lineup!.at, text: `${first(j.name)} — ${j.what}`, leadId: j.leadId }))],
    },
    harriet: {
      on: !!on.get('qualifier'),
      now: on.get('qualifier') ? `${idx.qualify?.queue.length || 0} people on today's list` : 'Off · needs the qq1 template',
      stat: `${harrietToday} asked today`,
      done: done('Harriet'),
      next: [...(idx.qualify?.queue || []).slice(0, 6).map((q) => ({ at: '', text: first(q.name), leadId: q.leadId })),
        ...(dueFor('harriet') ? [{ at: '', text: `Oliver suggests ${dueFor('harriet')} people for the quick questions` }] : [])],
    },
    emily: {
      on: !!rules.get(RULE.nurture)?.enabled,
      now: rules.get(RULE.nurture)?.enabled ? (agents.nurture?.day === istDay(now) ? `${agents.nurture.queue.length + (agents.wake?.day === istDay(now) ? Math.min(agents.wake.queue.length, 50 - agents.wake.sent) : 0)} still to send today` : 'Makes today\'s list from 10am') : 'Off',
      stat: `${emilyToday} sent today`,
      done: done('Emily'),
      next: [...(agents.wake?.day === istDay(now) ? agents.wake.queue.slice(0, 4) : []), ...(agents.nurture?.day === istDay(now) ? agents.nurture.queue : [])].slice(0, 6).map((q) => ({ at: '', text: `${first(q.name)} — ${q.template}: ${short(q.reason, 70)}`, leadId: q.leadId })),
    },
    arthur: {
      on: true,
      now: coach && coach.day === istDay(now) ? 'Today\'s report is in' : 'Report after 8pm',
      stat: coach ? `Last report ${coach.day}` : 'No report yet',
      done: coach ? [{ at: coach.at, text: coach.headline }, ...coach.wins.slice(0, 2).map((w) => ({ at: coach.at, text: `Worked: ${short(w, 110)}` }))] : [],
      next: coach ? coach.focus.slice(0, 3).map((f) => ({ at: coach.at, text: short(f, 130) })) : [{ at: '', text: 'First report tonight after 8pm' }],
    },
    charlotte: {
      on: screenOn && !agents.screenRun?.shadow,
      now: !screenOn ? 'Off · trial mode, shows what it would do' : agents.screenRun?.shadow ? `On, waiting: ${agents.screenRun.skipped[0] || 'templates sc1, sc2, sc3'}` : `${screens.filter((e) => !e.decided && !e.cancelled).length} booked calls being checked`,
      stat: `${screens.filter((e) => e.cancelled && isToday(e.cancelled)).length} cancelled today · ${screens.filter((e) => e.decided?.decision === 'keep').length} kept`,
      done: done('Charlotte'),
      next: screens.filter((e) => !e.cancelled).slice(0, 6).map((e) => ({ at: e.startsAt, text: `${first(e.name)} (${e.campaign}), call ${fmtSlot(e.startsAt)} — ${short(screenWhat(e), 110)}`, leadId: e.leadId })),
    },
    lucy: {
      on: lucyOn,
      now: `${lucyOn ? `${ausActive.count || 0} in the CV follow-ups` : 'CV follow-ups off'} · journey ${ausRun?.live ? 'on' : 'trial mode'}`,
      stat: `${lucyToday + (agents.aus?.log || []).filter((x) => isToday(x.at) && !x.would).length} sent today · ${ausRun ? `${ausRun.fit} fit · ${ausRun.gap} not yet · ${ausRun.booked} booked` : 'no Australia checks yet'}`,
      done: done('Lucy'),
      next: [
        ...(ausRun ? [{ at: ausRun.at, text: `${ausRun.chasing} on the Australia call-booking chase · ${ausRun.nurturing} in Australia nurture · ${ausRun.due} steps due` }] : []),
        ...(ausRun?.skipped || []).slice(0, 2).map((t) => ({ at: ausRun!.at, text: `Waiting: ${short(t, 110)}` })),
        lucyOn ? { at: '', text: 'New Australia leads get a1 within minutes, then a2, a3, a4 on days 1, 3 and 7' } : { at: '', text: 'Switch on AUS T1 and A2–A4 in Settings → Automation' },
      ],
    },
  };
  for (const id of ['james', 'george', 'emily'] as AgentId[]) {
    if (id !== 'james' && dueFor(id)) cards[id].next.push(...suggest(id, 3), { at: '', text: `Oliver suggests ${dueFor(id)} in all for ${AGENT_NAME[id]}` });
  }

  // ---- tasks and what needs Shailen ----------------------------------------------------------
  const doneToday = channel.filter((m) => isToday(m.at) && m.from !== 'Oliver' && m.from !== 'Arthur').length;
  const doing = queued.length + (agents.lineup?.showup.length || 0) + (agents.nurture?.day === istDay(now) ? agents.nurture.queue.length : 0) + (idx.qualify?.day === istDay(now) ? idx.qualify.queue.length : 0);
  const needs: { name: string; what: string; leadId: string | null; from: string; at: string; meetingId?: string; conv?: string; canReply?: boolean }[] = [
    ...agents.todo.slice().reverse().map((t) => ({ name: t.name, what: t.what, leadId: t.leadId, from: t.by === 'charlotte' ? 'Charlotte' : t.by === 'oliver' ? 'Oliver' : 'George', at: t.at, meetingId: t.meetingId })),
    ...holds.map(([conv, h]) => ({ name: h.name, what: short(h.reason, 160), leadId: convLead.get(conv) || null, from: 'James', at: h.at, conv })),
    ...forAgent('shailen').filter((d) => d.priority === 'high').slice(0, 15).map((d) => ({ name: d.name, what: short(d.todo ? `${d.todo} — ${d.reason}` : d.reason, 180), leadId: d.leadId, from: 'Oliver', at: d.at })),
  ];
  // James's items: the lead (for "open chat") and whether WhatsApp still allows a typed reply (24-hour window).
  const holdConvs = holds.map(([c]) => c);
  if (holdConvs.length) {
    const { data } = await admin.from('relay_conversations').select('id, lead_id, last_inbound_at').in('id', holdConvs.slice(0, 150));
    const m = new Map(((data || []) as { id: string; lead_id: string | null; last_inbound_at: string | null }[]).map((c) => [c.id, c]));
    for (const n of needs) if (n.conv) { const c = m.get(n.conv); if (!n.leadId) n.leadId = c?.lead_id || null; n.canReply = !!c?.last_inbound_at && now - ms(c.last_inbound_at) < 23 * 3_600_000; }
  }
  const learned = await loadLearned(admin, ws);

  return {
    at: new Date(now).toISOString(),
    score,
    agents: AGENTS.map((a) => ({ ...a, ...cards[a.id] })),
    channel: channel.slice(0, 70),
    tasks: { todo: planner.dueTotal, doing, done: doneToday },
    needs: needs.slice(0, 40),
    learned: learned.slice().reverse(),
    riyaAuto: { ...riya, today: riyaToday },
  };
}

/** Who has this lead right now — for the badge in the chat header. */
export async function ownerOf(admin: SupabaseClient, ws: string, conv: string, now: number) {
  const { data: c } = await admin.from('relay_conversations').select('lead_id').eq('id', conv).eq('workspace_id', ws).maybeSingle();
  const leadId = (c as { lead_id: string | null } | null)?.lead_id;
  if (!leadId) return { owner: null, text: null };
  const [state, plans, mt, call, auto] = await Promise.all([
    loadState(admin, ws, conv), loadDecisions(admin, ws, [leadId]),
    admin.from('meetings').select('starts_at').eq('lead_id', leadId).eq('status', 'upcoming').gte('starts_at', new Date(now - 3_600_000).toISOString()).order('starts_at').limit(1),
    admin.from('ai_calls').select('id').eq('lead_id', leadId).eq('status', 'queued').eq('is_test', false).limit(1),
    admin.from('relay_automation_sent').select('automation_key, sent_at').eq('workspace_id', ws).eq('lead_id', leadId).eq('ok', true)
      .gte('sent_at', new Date(now - 14 * DAY).toISOString()).order('sent_at', { ascending: false }).limit(20),
  ]);
  const rows = (auto.data || []) as { automation_key: string; sent_at: string }[];
  const has = (p: string) => rows.some((r) => r.automation_key.startsWith(p));
  const m = ((mt.data || []) as { starts_at: string }[])[0];
  if (state.status === 'hold') return { owner: 'Shailen', text: 'needs you' };
  if (m) return { owner: 'George', text: `call ${fmtSlot(m.starts_at)}` };
  if ((call.data || []).length) return { owner: 'Riya', text: 'phone call queued' };
  if (auto.data && rows.some((r) => /^(cbr|talent)/.test(r.automation_key))) return { owner: 'James', text: 'booking a call' };
  if (has(RULE.noShow)) return { owner: 'George', text: 'rebooking a missed call' };
  if (has(RULE.afterCall)) return { owner: 'George', text: 'after-call follow-up' };
  if (has('aus_a') || has('new_lead_first_aus')) return { owner: 'Lucy', text: 'Australia follow-ups' };
  if (has('qualifier')) return { owner: 'Harriet', text: 'waiting for their profile' };
  if (has(RULE.offers)) return { owner: 'Emily', text: 'New Year or Australia offer' };
  if (has(RULE.nurture)) return { owner: 'Emily', text: 'nurture' };
  const d = plans.get(leadId);
  if (d) {
    const to = ASSIGNEE[d.action];
    const label: Record<string, string> = { chase: 'call-booking chase next', ai_call: 'suggests a phone call', reply_now: 'reply needed', qualify: 'suggests the quick questions', nurture: 'nurture', send_template: `suggests ${d.template || 'a template'}`, team: 'needs you', wait: `wait ${d.inDays} day${d.inDays === 1 ? '' : 's'}`, stop: 'no more messages' };
    return { owner: to === 'shailen' ? 'Shailen' : 'Oliver', text: label[d.action] || d.action, reason: d.todo || d.reason };
  }
  return { owner: null, text: null };
}

