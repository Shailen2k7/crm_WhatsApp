// =============================================================================
// THE COACH (phase 2, Shailen, 16 Dec 2026).
// -----------------------------------------------------------------------------
// Once a day after 8pm IST (or on "Run now") it measures the funnel for the
// last 7 days against the 7 before, which templates get replies, where people
// drop out of conversations, and how the agents did — then Claude writes a
// short report: what worked, the biggest leaks with evidence, and the fixes,
// each with an owner (an agent, a rule, or the team). It sends nothing to
// anyone; the report is on the Planner page. The last 14 are kept.
// =============================================================================
import {
  DAY, ms, short, ago, istDay, istHour, askClaude, log,
  type Admin, type AgentsStore, type CoachReport,
} from './common';
import { loadSummary } from '@/lib/planner/planner';
import { loadIndex } from '@/lib/ai/store';

/**
 * TWO SHORT STEPS, never one long one: gathering the numbers takes ~3 s here but
 * ~10 s from Netlify, and writing the report takes Claude ~15 s — together they
 * would not fit one run. So one run gathers and saves the brief, the next run
 * (5 minutes later) has Claude write the report from it.
 */
export function coachDue(store: AgentsStore, now: number): boolean {
  if (store.coachPrep) return true;                                   // a brief is waiting to be written up
  if (istHour(now) < 20) return false;
  return store.coach[store.coach.length - 1]?.day !== istDay(now);
}

type Count = { count: number | null };
export async function runCoach(admin: Admin, ws: string, now: number, store: AgentsStore, deadline = Date.now() + 22_000): Promise<CoachReport | null> {
  // Step 2: a brief gathered earlier (today) is waiting — write the report from it.
  if (store.coachPrep && now - ms(store.coachPrep.at) < 6 * 3_600_000) return writeReport(store, now, deadline);
  store.coachPrep = undefined;

  const iso = (d: number) => new Date(now - d * DAY).toISOString();
  const cnt = async (p: PromiseLike<Count>) => (await p).count ?? 0;
  const leadsIn = (from: number, to: number) => cnt(admin.from('leads').select('id', { count: 'exact', head: true }).eq('workspace_id', ws).eq('is_sample', false).gte('created_at', iso(from)).lt('created_at', iso(to)));
  const meetIn = (from: number, to: number, status?: string, field = 'starts_at') => {
    let q = admin.from('meetings').select('id', { count: 'exact', head: true }).eq('workspace_id', ws).gte(field, iso(from)).lt(field, iso(to));
    if (status) q = q.eq('status', status);
    return cnt(q);
  };
  const [
    leads7, leadsP, booked7, bookedP, done7, doneP, noshow7, noshowP, cancel7, won7, wonP, cvs7, cvsP,
  ] = await Promise.all([
    leadsIn(7, 0), leadsIn(14, 7),
    meetIn(7, 0, undefined, 'created_at'), meetIn(14, 7, undefined, 'created_at'),
    meetIn(7, 0, 'completed'), meetIn(14, 7, 'completed'),
    meetIn(7, 0, 'no_show'), meetIn(14, 7, 'no_show'),
    meetIn(7, 0, 'cancelled'),
    cnt(admin.from('leads').select('id', { count: 'exact', head: true }).eq('workspace_id', ws).in('stage', ['won', 'invoice_sent']).gte('updated_at', iso(7))),
    cnt(admin.from('leads').select('id', { count: 'exact', head: true }).eq('workspace_id', ws).in('stage', ['won', 'invoice_sent']).gte('updated_at', iso(14)).lt('updated_at', iso(7))),
    cnt(admin.from('relay_messages').select('id', { count: 'exact', head: true }).eq('direction', 'in').eq('media_type', 'document').gte('created_at', iso(7))),
    cnt(admin.from('relay_messages').select('id', { count: 'exact', head: true }).eq('direction', 'in').eq('media_type', 'document').gte('created_at', iso(14)).lt('created_at', iso(7))),
  ]);

  // Template performance, last 30 days: sends, delivered/read, replied within 3 days.
  const sends: { conversation_id: string; template_name: string; created_at: string; status: string | null }[] = [];
  const { count: sendCount } = await admin.from('relay_messages').select('id', { count: 'exact', head: true })
    .eq('direction', 'out').not('template_name', 'is', null).gte('created_at', iso(30));
  const pages = Math.min(20, Math.ceil((sendCount ?? 0) / 1000));
  const got = await Promise.all(Array.from({ length: pages }, (_, p) => admin.from('relay_messages').select('conversation_id, template_name, created_at, status')
    .eq('direction', 'out').not('template_name', 'is', null).gte('created_at', iso(30)).order('created_at').range(p * 1000, p * 1000 + 999)));
  for (const g of got) sends.push(...((g.data || []) as typeof sends));
  const convIds = [...new Set(sends.map((s) => s.conversation_id))];
  const inbound = new Map<string, number[]>();
  const parts: string[][] = [];
  for (let i = 0; i < convIds.length; i += 200) parts.push(convIds.slice(i, i + 200));
  await Promise.all(parts.map(async (part) => {
    const { data } = await admin.from('relay_messages').select('conversation_id, created_at').eq('direction', 'in')
      .in('conversation_id', part).gte('created_at', iso(30)).limit(10000);
    for (const m of (data || []) as { conversation_id: string; created_at: string }[]) {
      if (!inbound.has(m.conversation_id)) inbound.set(m.conversation_id, []);
      inbound.get(m.conversation_id)!.push(ms(m.created_at));
    }
  }));
  const perTpl = new Map<string, { sent: number; failed: number; read: number; replied: number }>();
  for (const s of sends) {
    const t = perTpl.get(s.template_name) || { sent: 0, failed: 0, read: 0, replied: 0 };
    t.sent++;
    if (s.status === 'failed') t.failed++;
    if (s.status === 'read') t.read++;
    const at = ms(s.created_at);
    if ((inbound.get(s.conversation_id) || []).some((x) => x > at && x - at <= 3 * DAY)) t.replied++;
    perTpl.set(s.template_name, t);
  }
  store.templateStats = { day: istDay(now), t: Object.fromEntries([...perTpl.entries()].map(([n, t]) => [n, { sent: t.sent, delivered: t.sent - t.failed, replied: t.replied }])) };
  const tplLines = [...perTpl.entries()].filter(([, t]) => t.sent >= 15).sort((a, b) => b[1].sent - a[1].sent).slice(0, 30)
    .map(([n, t]) => `${n}: sent ${t.sent}, failed ${Math.round((100 * t.failed) / t.sent)}%, read ${Math.round((100 * t.read) / t.sent)}%, replied within 3 days ${Math.round((100 * t.replied) / t.sent)}%`);

  // Conversations that died mid-way: they replied at least once, our message was last, 3–10 days ago.
  const { data: dead } = await admin.from('relay_conversations').select('id, lead_id, last_message_at, last_inbound_at, last_direction').eq('workspace_id', ws)
    .eq('last_direction', 'out').not('last_inbound_at', 'is', null).gte('last_message_at', iso(10)).lt('last_message_at', iso(3))
    .order('last_message_at', { ascending: false }).limit(40);
  const deadConvs = ((dead || []) as { id: string; last_message_at: string }[]).slice(0, 12);
  const deadChats = await Promise.all(deadConvs.map(async (c, i) => {
    const { data } = await admin.from('relay_messages').select('direction, body, template_name, sent_by, template_values, created_at')
      .eq('conversation_id', c.id).eq('is_internal', false).order('created_at', { ascending: false }).limit(8);
    const lines = ((data || []) as { direction: string; body: string | null; template_name: string | null; sent_by: string | null; template_values: { ai?: boolean } | null; created_at: string }[]).reverse()
      .map((m) => `  ${m.direction === 'in' ? 'THEM' : m.template_name ? `US template ${m.template_name}` : m.template_values?.ai ? 'US assistant' : m.sent_by ? 'US team' : 'US auto'}: ${short(m.body, 200)}`);
    return `[Chat ${i + 1}, went silent ${ago(c.last_message_at, now)}]\n${lines.join('\n')}`;
  }));

  // The agents' own week.
  const [planner, idx] = await Promise.all([loadSummary(admin, ws), loadIndex(admin, ws)]);
  const planCounts = planner.counts;
  const aiWeek: Record<string, number> = {};
  for (const a of idx.activity.filter((x) => now - ms(x.at) <= 7 * DAY)) aiWeek[a.kind] = (aiWeek[a.kind] || 0) + 1;
  const agentsWeek: Record<string, number> = {};
  for (const a of store.activity.filter((x) => now - ms(x.at) <= 7 * DAY)) agentsWeek[a.agent] = (agentsWeek[a.agent] || 0) + 1;

  const numbers = {
    'New leads (7d)': leads7, 'New leads (prev 7d)': leadsP,
    'CVs received (7d)': cvs7, 'CVs received (prev 7d)': cvsP,
    'Calls booked (7d)': booked7, 'Calls booked (prev 7d)': bookedP,
    'Calls held (7d)': done7, 'Calls held (prev 7d)': doneP,
    'No-shows (7d)': noshow7, 'No-shows (prev 7d)': noshowP,
    'Cancelled (7d)': cancel7,
    'Won / invoice sent (7d)': won7, 'Won / invoice sent (prev 7d)': wonP,
    'Show-up rate (7d)': done7 + noshow7 ? `${Math.round((100 * done7) / (done7 + noshow7))}%` : 'n/a',
  };
  const { data: tplRows } = await admin.from('relay_templates').select('name, body').eq('workspace_id', ws);
  const glossary = ((tplRows || []) as { name: string; body: string | null }[])
    .filter((t) => perTpl.has(t.name)).map((t) => `${t.name}: ${short(t.body, 90)}`).join('\n');
  const user = [
    `Today is ${istDay(now)}. The numbers:`,
    ...Object.entries(numbers).map(([k, v]) => `- ${k}: ${v}`),
    `\nTemplate results, last 30 days:\n${tplLines.join('\n') || 'none'}`,
    `\nWhat each template says (use this, never guess a template's purpose from its name):\n${glossary}`,
    `\nThe WhatsApp Assistant this week (actions by kind): ${JSON.stringify(aiWeek)}; people it handed to the team now: ${Object.keys(idx.holds || {}).length}; in its call-booking chase: ${Object.keys(idx.followUps || {}).length}.`,
    `The Sales Planner (shadow mode) suggests, across ${planner.total} open leads: ${JSON.stringify(planCounts)}.`,
    `The Show-up, After-call and Nurture agents this week (messages by agent): ${JSON.stringify(agentsWeek)}; open to-dos for Shailen: ${store.todo.length}.`,
    `\nConversations that went silent after our last message (3–10 days ago):\n${deadChats.join('\n\n') || 'none'}`,
  ].join('\n');

  // Step 1 ends here: the brief is saved. If there is clearly time left, write the report in the same run.
  store.coachPrep = { at: new Date(now).toISOString(), user, numbers };
  if (deadline - Date.now() < 17_000) return null;
  return writeReport(store, now, deadline);
}

async function writeReport(store: AgentsStore, now: number, deadline: number): Promise<CoachReport> {
  const prep = store.coachPrep!;
  const r = await askClaude<Omit<CoachReport, 'at' | 'day' | 'numbers'>>(store, now, {
    system: COACH_PROMPT, user: prep.user, schema: COACH_SCHEMA, maxTokens: 4000, timeoutMs: Math.max(8_000, deadline - Date.now()), effort: 'low',
  });
  const report: CoachReport = { ...r, at: new Date(now).toISOString(), day: istDay(now), numbers: prep.numbers };
  store.coachPrep = undefined;
  store.coach.push(report);
  log(store, { agent: 'coach', name: 'Daily report', conv: null, leadId: null, note: r.headline }, now);
  return report;
}

const COACH_PROMPT = `You are the sales coach for Migrizo, a premium UK Global Talent Visa consultancy (also UK Innovator Founder Visa and Australian PR) run by Shailen. Leads come from Meta and Google ads, get WhatsApp messages and an AI Assistant that checks eligibility and books a free 30-minute call with Shailen; an AI voice caller (Riya) also calls Indian numbers. Sales close on or after the call. The fee is premium (around INR 2,00,000 for Australia; GTV packages similar or higher), so trust, speed and follow-through matter more than volume.

From today's data, write a short, honest daily report for Shailen, the founder, who wants it brief and actionable:
- "headline": one sentence, the single most important thing today (with a number).
- "story": 2–3 sentences on the funnel this week versus last (leads → CVs → calls booked → held → won), naming the weakest step.
- "wins": up to 3 things that worked, each with its number.
- "leaks": the 3 biggest leaks, each with "problem", "evidence" (numbers or a quoted chat moment, no customer names or phone numbers), "fix" (one concrete change), and "owner" (one of: Planner, Qualifier, WhatsApp Assistant, Riya calls, Show-up & After-call, Nurture, a template, Team / Shailen).
- "templates": up to 4 notes on which templates to keep, rewrite or retire, based on reply rates (only with at least 15 sends).
- "focus": the 3 things to do tomorrow, most valuable first.
What already runs (do not recommend building these; recommend changing them if the data says so): first message t1 to every new lead and T2–T4 CV reminders; call reminders 24 hours, 3 hours and 1 hour before every booked call; pc1 when a call is booked and pc2 after it; the Assistant's call-booking chase (cbr1–cbr3); the WhatsApp Channel invite; the Show-up agent (cbre then cr1 after a no-show), the After-call agent (gf1–gf3 after a held call) and the Nurture agent (one message every 14 days to quiet eligible leads), each only when switched on; the Qualifier (3 quick questions instead of a CV, when switched on); the Sales Planner in shadow mode.
Be specific and evidence-based. Do not invent numbers. If data is thin, say so. Plain English, no jargon, no emojis.`;

const COACH_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['headline', 'story', 'wins', 'leaks', 'templates', 'focus'],
  properties: {
    headline: { type: 'string' },
    story: { type: 'string' },
    wins: { type: 'array', items: { type: 'string' } },
    leaks: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['problem', 'evidence', 'fix', 'owner'],
        properties: { problem: { type: 'string' }, evidence: { type: 'string' }, fix: { type: 'string' }, owner: { type: 'string' } },
      },
    },
    templates: { type: 'array', items: { type: 'string' } },
    focus: { type: 'array', items: { type: 'string' } },
  },
};
