// =============================================================================
// SHOW-UP & AFTER-CALL AGENT (phase 2, Shailen, 16 Dec 2026).
// -----------------------------------------------------------------------------
// The leaks it closes (data, 15 Oct – 16 Dec 2026: 210 calls held, 99 no-shows,
// and nothing automatic after PC2):
//
// NO-SHOW RESCUE  (rule agent_noshow)
//   A call marked "no show" in the CRM in the last 7 days → "cbre" (we could not
//   connect, please share a convenient time) from 1 hour after the call time;
//   no answer 2 days later → "cr1". Never if they have written since the call,
//   the team messaged them since, or a new call is already booked. The
//   Assistant answers when they reply and books the new slot.
//
// AFTER-CALL FOLLOW-UP  (rule agent_aftercall)
//   A call marked "completed" in the last 30 days, GTV only. Claude first reads
//   the call notes: junk / not interested / not eligible / another visa / paid
//   → nothing; "will get back on Sunday 3 PM" → a to-do for Shailen (and the
//   messages start later); otherwise "gf1" 2 days after the chat went quiet
//   (from us), "gf2" 3 days later, "gf3" 5 days after that. Any reply, a new
//   call, or the lead moving to won / invoice sent / junk / lost stops it.
//   If they wrote last and nobody answered, it is a to-do, never a template.
//
// Hours: 10am–7pm IST. One message per person per run, 20 h from any other
// automated message, the daily limit on each rule.
// =============================================================================
import {
  RULE, DAY, HOUR, ms, short, ago, istHour, blockedReason, claimAndSend, askClaude, log, sentToday,
  type Admin, type AgentsStore, type AgentRule, type NoteRead,
} from './common';
import type { RunContext } from '@/lib/automation/run-context';

const NOSHOW_TEMPLATES = ['cbre', 'cr1'] as const;
const AFTERCALL_TEMPLATES = ['gf1', 'gf2', 'gf3'] as const;
/** Australia calls (21 Dec 2026): the same three steps in Australia words; nothing goes until these are approved and synced. */
const AUS_AFTERCALL_TEMPLATES = ['gfaus1', 'gfaus2', 'gfaus3'] as const;
const NOSHOW_LOOKBACK = 7 * DAY;
const AFTERCALL_LOOKBACK = 30 * DAY;
/** gf1 after the chat has been quiet this long, then the gaps between steps. */
const AFTERCALL_GAPS = [2 * DAY, 3 * DAY, 5 * DAY];
const CALLBACK_EXTRA = 2 * DAY;
const PER_RUN = 6;

type Meeting = { id: string; lead_id: string | null; starts_at: string; completed_at: string | null; updated_at: string | null; status: string; notes: string | null; client_name: string | null; created_at: string };
type Lead = { id: string; full_name: string | null; stage: string | null; visa_type: string | null; tags: string[] | null; retired_at: string | null };
type Conv = { id: string; lead_id: string; phone_e164: string; last_message_at: string | null; last_inbound_at: string | null; last_direction: string | null };
type Msg = { conversation_id: string; direction: 'in' | 'out'; template_name: string | null; sent_by: string | null; created_at: string };

export interface ShowupJob { kind: 'noshow' | 'aftercall'; key: string; template: string; meetingId: string; leadId: string; conv: string; phone: string; name: string; visaType: string | null; note: string }

export async function runShowup(opts: {
  admin: Admin; durable: Admin; ctx: RunContext; ws: string; now: number; store: AgentsStore;
  rules: Map<string, AgentRule>; followUps: Record<string, unknown>; dryRun?: boolean;
}): Promise<{ sent: number; planned: ShowupJob[]; skipped: string[] }> {
  const { admin, durable, ctx, ws, now, store, rules, followUps } = opts;
  const noShow = rules.get(RULE.noShow);
  const after = rules.get(RULE.afterCall);
  const out = { sent: 0, planned: [] as ShowupJob[], skipped: [] as string[] };
  if (!opts.dryRun && !noShow?.enabled && !after?.enabled) return out;

  // 1. The calls that matter: no-shows of the last week, completed calls of the last month.
  const { data: mt, error } = await admin.from('meetings')
    .select('id, lead_id, starts_at, completed_at, updated_at, status, notes, client_name, created_at')
    .eq('workspace_id', ws).in('status', ['no_show', 'completed', 'upcoming'])
    .gte('starts_at', new Date(now - AFTERCALL_LOOKBACK - 7 * DAY).toISOString()).limit(2000);
  if (error) throw new Error(`showup meetings: ${error.message}`);
  const meetings = (mt || []) as Meeting[];
  const byLead = new Map<string, Meeting[]>();
  for (const m of meetings) if (m.lead_id) { if (!byLead.has(m.lead_id)) byLead.set(m.lead_id, []); byLead.get(m.lead_id)!.push(m); }
  // The latest call per lead decides: an older no-show behind a newer booking is history.
  const latest = [...byLead.values()].map((ms_) => ms_.sort((a, b) => ms(b.starts_at) - ms(a.starts_at))[0]);
  const noShows = latest.filter((m) => m.status === 'no_show' && now - ms(m.starts_at) >= HOUR && now - ms(m.starts_at) <= NOSHOW_LOOKBACK);
  const done = latest.filter((m) => m.status === 'completed' && now - ms(m.completed_at || m.starts_at) <= AFTERCALL_LOOKBACK && now - ms(m.completed_at || m.starts_at) >= DAY);
  const all = [...noShows, ...done];
  if (!all.length) return out;

  // 2. Who they are, their chat, and what has happened in it since the call.
  const leadIds = all.map((m) => m.lead_id!) as string[];
  const [leadsRes, convRes, histRes] = await Promise.all([
    admin.from('leads').select('id, full_name, stage, visa_type, tags, retired_at').in('id', leadIds),
    admin.from('relay_conversations').select('id, lead_id, phone_e164, last_message_at, last_inbound_at, last_direction').eq('workspace_id', ws).in('lead_id', leadIds),
    admin.from('relay_automation_sent').select('automation_key, ok, sent_at, meeting_id').eq('workspace_id', ws)
      .in('meeting_id', all.map((m) => m.id)),
  ]);
  const leadById = new Map(((leadsRes.data || []) as Lead[]).map((l) => [l.id, l]));
  const convByLead = new Map<string, Conv>();
  for (const c of (convRes.data || []) as Conv[]) { const p = convByLead.get(c.lead_id); if (!p || ms(c.last_message_at) > ms(p.last_message_at)) convByLead.set(c.lead_id, c); }
  const hist = (histRes.data || []) as { automation_key: string; ok: boolean; sent_at: string; meeting_id: string }[];
  const histOf = (key: string) => hist.find((h) => h.automation_key === key) || null;
  // Lean reads (a full message history for ~250 chats took 7 s): the chat's own
  // last-in / last-out stamps, plus only the team's messages and any gf1–gf3 sent by hand.
  const convIds = [...convByLead.values()].map((c) => c.id);
  const oldest = new Date(Math.min(...all.map((m) => ms(m.starts_at))) - DAY).toISOString();
  const parts: string[][] = [];
  for (let i = 0; i < convIds.length; i += 100) parts.push(convIds.slice(i, i + 100));
  const msgs: Msg[] = [];
  await Promise.all(parts.flatMap((part) => [
    admin.from('relay_messages').select('conversation_id, direction, template_name, sent_by, created_at')
      .in('conversation_id', part).eq('direction', 'out').not('sent_by', 'is', null).eq('is_internal', false).neq('status', 'failed').gte('created_at', oldest).limit(3000)
      .then((r) => { msgs.push(...((r.data || []) as Msg[])); }),
    admin.from('relay_messages').select('conversation_id, direction, template_name, sent_by, created_at')
      .in('conversation_id', part).in('template_name', [...AFTERCALL_TEMPLATES, ...AUS_AFTERCALL_TEMPLATES]).neq('status', 'failed').gte('created_at', oldest).limit(3000)
      .then((r) => { msgs.push(...((r.data || []) as Msg[])); }),
  ]));
  const msgsOf = new Map<string, Msg[]>();
  for (const m of msgs) { if (!msgsOf.has(m.conversation_id)) msgsOf.set(m.conversation_id, []); msgsOf.get(m.conversation_id)!.push(m); }

  // 3. Claude reads the notes of completed calls it has not read yet (one call, up to 25 at a time).
  const unread = done.filter((m) => !store.notes[m.id] && (m.notes || '').trim()).slice(0, 15);
  if (unread.length && (after?.enabled || opts.dryRun) && ctx.elapsedMs() < 9_000) {
    try {
      const r = await askClaude<{ calls: { call: string; kind: NoteRead['kind']; todo: string; why: string }[] }>(store, now, {
        system: NOTES_PROMPT,
        user: unread.map((m, i) => `[C${i + 1}] Call ${ago(m.starts_at, now)} with ${leadById.get(m.lead_id!)?.full_name || m.client_name || 'the lead'}. Notes: ${short(m.notes, 500)}`).join('\n'),
        schema: NOTES_SCHEMA, maxTokens: 2000, timeoutMs: Math.max(5_000, Math.min(12_000, 20_000 - ctx.elapsedMs())),
      });
      for (const c of r.calls || []) {
        const m = unread[Number(String(c.call).replace(/\D/g, '')) - 1];
        if (!m || !['follow_up', 'callback', 'stop'].includes(c.kind)) continue;
        store.notes[m.id] = { kind: c.kind, todo: short(c.todo, 200), why: short(c.why, 200), at: new Date(now).toISOString() };
        if (c.kind === 'callback' && c.todo) {
          const lead = leadById.get(m.lead_id!);
          store.todo.push({ leadId: m.lead_id!, conv: convByLead.get(m.lead_id!)?.id || null, name: lead?.full_name || m.client_name || 'Lead', what: short(c.todo, 200), due: null, meetingId: m.id, at: new Date(now).toISOString() });
        }
      }
    } catch (e) { out.skipped.push(`reading call notes: ${e instanceof Error ? e.message : 'failed'}`); }
  }

  // 4. The plan: at most one step per person.
  const jobs: ShowupJob[] = [];
  for (const m of all) {
    const lead = leadById.get(m.lead_id!);
    const conv = convByLead.get(m.lead_id!);
    if (!lead || !conv || lead.retired_at) continue;
    const name = lead.full_name || m.client_name || 'there';
    const chat = (msgsOf.get(conv.id) || []).sort((a, b) => ms(a.created_at) - ms(b.created_at));
    const callMs = ms(m.starts_at);

    if (m.status === 'no_show') {
      if (ms(conv.last_inbound_at) > callMs) continue;                         // they wrote: the Assistant has it
      if (chat.some((x) => x.sent_by && ms(x.created_at) > callMs)) continue;  // the team is on it
      const k1 = `${RULE.noShow}1:${m.id}`; const k2 = `${RULE.noShow}2:${m.id}`;
      const h1 = histOf(k1); const h2 = histOf(k2);
      if (!h1) { jobs.push({ kind: 'noshow', key: k1, template: NOSHOW_TEMPLATES[0], meetingId: m.id, leadId: lead.id, conv: conv.id, phone: conv.phone_e164, name, visaType: lead.visa_type, note: `Missed the call ${ago(m.starts_at, now)}: sent ${NOSHOW_TEMPLATES[0]} to rebook.` }); continue; }
      // Both WhatsApp messages went unanswered: ask Riya to phone them (she only does when hand-overs are on).
      if (h1.ok && h2?.ok && now - ms(h2.sent_at) >= 2 * DAY && conv.phone_e164.startsWith('+91') && !(store.asks || []).some((a) => a.leadId === lead.id)) {
        (store.asks ??= []).push({ leadId: lead.id, conv: conv.id, name, why: `Missed the call ${ago(m.starts_at, now)} and did not answer two WhatsApp messages. Please phone to rebook.`, at: new Date(now).toISOString() });
      }
      if (h1.ok && !h2 && now - ms(h1.sent_at) >= 2 * DAY) jobs.push({ kind: 'noshow', key: k2, template: NOSHOW_TEMPLATES[1], meetingId: m.id, leadId: lead.id, conv: conv.id, phone: conv.phone_e164, name, visaType: lead.visa_type, note: `No answer to the rebooking message: sent ${NOSHOW_TEMPLATES[1]}.` });
      continue;
    }

    // completed call
    if (/ifv|innovator/i.test(lead.visa_type || '')) continue;                 // gf1–gf3 are about the GTV
    const steps: readonly string[] = (lead.tags || []).includes('australia') ? AUS_AFTERCALL_TEMPLATES : AFTERCALL_TEMPLATES;
    const read = store.notes[m.id];
    if (read?.kind === 'stop') continue;
    if (!read && (m.notes || '').trim()) continue;                             // notes not read yet: next run
    const lastIn = ms(conv.last_inbound_at);
    const lastOut = conv.last_direction === 'out' ? ms(conv.last_message_at) : 0;
    if (lastIn > callMs && lastIn > lastOut) {
      // They wrote last and nobody answered: a person must reply, not a template.
      if (now - lastIn > DAY && !store.todo.some((t) => t.meetingId === m.id && t.what.startsWith('Reply'))) {
        store.todo.push({ leadId: lead.id, conv: conv.id, name, what: `Reply to ${name.split(' ')[0]}: they wrote ${ago(new Date(lastIn).toISOString(), now)} after the call and nobody answered.`, due: null, meetingId: m.id, at: new Date(now).toISOString() });
      }
      continue;
    }
    // The clock: from when the chat last went quiet from our side, never earlier than the call.
    const quietFrom = Math.max(ms(m.completed_at || m.starts_at), lastOut, lastIn);
    let prev = quietFrom + (read?.kind === 'callback' ? CALLBACK_EXTRA : 0);
    for (let i = 0; i < steps.length; i++) {
      const key = `${RULE.afterCall}${i + 1}:${m.id}`;
      const h = histOf(key);
      const tpl = steps[i];
      const manual = chat.find((x) => x.template_name === tpl && ms(x.created_at) > callMs);  // the team already sent it by hand
      if (h?.ok || manual) {
        prev = Math.max(prev, ms(h?.sent_at) || ms(manual?.created_at));
        // All three follow-ups went unanswered: ask Riya to phone them.
        if (i === steps.length - 1 && now - prev >= 5 * DAY && conv.phone_e164.startsWith('+91') && !(store.asks || []).some((a) => a.leadId === lead.id)) {
          (store.asks ??= []).push({ leadId: lead.id, conv: conv.id, name, why: `Call held ${ago(m.starts_at, now)}, silent through all three follow-ups. Please phone to reopen it.`, at: new Date(now).toISOString() });
        }
        continue;
      }
      if (h) break;                                                           // tried and failed: stop here
      if (now - prev >= AFTERCALL_GAPS[i]) jobs.push({ kind: 'aftercall', key, template: tpl, meetingId: m.id, leadId: lead.id, conv: conv.id, phone: conv.phone_e164, name, visaType: lead.visa_type, note: `Call ${ago(m.starts_at, now)}, quiet since: sent ${tpl}${read?.why ? ` (notes: ${read.why})` : ''}.` });
      break;
    }
  }
  out.planned = jobs;
  store.lineup = { at: new Date(now).toISOString(), showup: jobs.slice(0, 10).map((j) => ({ name: j.name, what: j.kind === 'noshow' ? `rebook after missed call (${j.template})` : `after-call follow-up (${j.template})`, leadId: j.leadId })) };
  if (opts.dryRun) return out;

  // 5. Send, inside hours and limits, each one re-checked at the last moment.
  const hour = istHour(now);
  if (hour < 10 || hour >= 19) return out;
  const { data: tpls } = await admin.from('relay_templates').select('name').eq('workspace_id', ws).in('name', [...NOSHOW_TEMPLATES, ...AFTERCALL_TEMPLATES, ...AUS_AFTERCALL_TEMPLATES]);
  const ready = new Set(((tpls || []) as { name: string }[]).map((t) => t.name));
  const left = {
    noshow: noShow?.enabled ? Math.max(0, noShow.cap - await sentToday(admin, ws, RULE.noShow, now)) : 0,
    aftercall: after?.enabled ? Math.max(0, after.cap - await sentToday(admin, ws, RULE.afterCall, now)) : 0,
  };
  let n = 0;
  for (const j of jobs.sort((a, b) => (a.kind === 'noshow' ? 0 : 1) - (b.kind === 'noshow' ? 0 : 1))) {
    if (n >= PER_RUN || !ctx.hasTime()) break;
    if (left[j.kind] <= 0 || !ready.has(j.template)) continue;
    const why = await blockedReason(admin, ws, { leadId: j.leadId, conv: j.conv, phone: j.phone, name: j.name }, now, { followUps });
    if (why) { out.skipped.push(`${j.name}: ${why}`); continue; }
    // A new call booked since we planned? Then nothing.
    const { data: fresh } = await admin.from('meetings').select('id').eq('lead_id', j.leadId).eq('status', 'upcoming').limit(1);
    if ((fresh || []).length) continue;
    const r = await claimAndSend(admin, durable, ctx, ws, { leadId: j.leadId, conv: j.conv, phone: j.phone, name: j.name, visaType: j.visaType }, j.key, j.template, j.meetingId);
    n++;
    if (r.sent) {
      out.sent++; left[j.kind]--;
      log(store, { agent: j.kind === 'noshow' ? 'showup' : 'aftercall', name: j.name, conv: j.conv, leadId: j.leadId, note: j.note }, now);
    } else if (r.error) out.skipped.push(`${j.name} ${j.template}: ${r.error}`);
  }
  return out;
}

const NOTES_PROMPT = `You read the team's notes from sales calls at Migrizo (UK Global Talent Visa consultancy; also UK Innovator Founder Visa and Australian PR). For each call decide what should happen next:
- "stop": the notes say junk, fake, wrong number, not interested, cannot afford and refused, not eligible, already paid or became a client, already applied elsewhere, or they want a different visa than the UK Global Talent Visa (for example IFV, Australia, a job). No automated follow-up.
- "callback": the notes record a promise of a specific personal follow-up (for example "asked to connect back Sunday 3 PM", "will call back in 24 hrs", "sharing invoice and payment link", "send roadmap"). In "todo", write in under 20 words what Shailen must do and when, for example "Call him back on Sunday at 3 PM about starting the GTV".
- "follow_up": anything else (thinking, will discuss with family, interested, will update, cold, no clear outcome). Gentle automated WhatsApp follow-ups are fine.
"why" is a 5 to 12 word summary of the notes. "todo" is empty unless kind is "callback".`;

const NOTES_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['calls'],
  properties: {
    calls: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['call', 'kind', 'todo', 'why'],
        properties: {
          call: { type: 'string' },
          kind: { type: 'string', enum: ['follow_up', 'callback', 'stop'] },
          todo: { type: 'string' },
          why: { type: 'string' },
        },
      },
    },
  },
};
