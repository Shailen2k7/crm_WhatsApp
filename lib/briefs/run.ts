// =============================================================================
// THE CALL CARD RUN (netlify/functions/briefs.mts, every 5 minutes; 26 Dec 2026).
// -----------------------------------------------------------------------------
// 1. Shailen cancelled or moved a call by hand (Taskorra, the CRM or the chat):
//    tell the customer on WhatsApp too, if their 24-hour chat is open. The email
//    has already gone from the CRM. (lib/briefs/calls.ts)
// 2. Keep one candidate summary per upcoming call in relay_settings "brief:<id>".
//    Taskorra reads those rows; nothing else does.
// It reads leads and chats and writes only its own rows: no automation is
// started, stopped or changed by a summary.
// COST: one Sonnet call per booked call, again only when a CV arrives or they
// write in the two days before the call, inside BRIEFS_DAILY_USD.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';
import type { RunContext } from '@/lib/automation/run-context';
import { addCost, spentToday, BRIEFS_DAILY_USD, DAILY_TARGET_USD } from '@/lib/ai/cost';
import { isClient, loadClients } from '@/lib/clients';
import { basics, linkedInOf, merge, recordText, think, worthThinking, type Brief, type BriefMemory, type LeadRow, type MeetingRow, type MsgRow } from './build';
import { tellAboutStaffChanges } from './calls';

export const BRIEFS_LOCK_KEY = 'briefs_lock';
export const briefKey = (meetingId: string) => `brief:${meetingId}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const AHEAD_MS = 21 * DAY;
const AI_PER_RUN = 3;
const THINK_MS = 14_000;
/** Their new messages count only close to the call, once the chat has been quiet for a moment. */
const CHAT_REFRESH_MS = 48 * HOUR, QUIET_MS = 4 * 60_000, REST_MS = 30 * 60_000, CV_REST_MS = 4 * 60_000;
/** Written cards per call: chat messages alone refresh it up to MAX_TRIES times, a new CV a few times more. */
const MAX_TRIES = 6, MAX_TRIES_CV = 10;
/** After a failure: 5, 10, 20 … minutes, at most 3 hours. A bad half hour at Claude must not leave a call without its card. */
const failRest = (fails: number) => Math.min(3 * HOUR, 5 * 60_000 * 2 ** (fails - 1)) - 60_000;
const KEEP_MS = 60 * DAY;

export interface Stored extends Brief { m: BriefMemory }
export interface BriefsReport { calls: number; written: number; thought: number; told: number; errors: string[]; note?: string }

const last10 = (p: string | null | undefined) => (p || '').replace(/\D/g, '').slice(-10);
const LEAD_COLS = 'id, full_name, phone, email, stage, visa_type, industry, tags, intake, investment_readiness, eligibility, profile_received, profile_text, cv_name, cv_path';
export const cvSigOf = (l: LeadRow | null) => (l ? `${l.cv_path || ''}|${l.cv_name || ''}|${(l.profile_text || '').length}|${(l.tags || []).filter((t) => t.startsWith('aus')).join(',')}|${l.eligibility || ''}` : '');

/** Why the AI should read this person now, or null when the saved card still stands. */
export function whyThink(m: BriefMemory | undefined, a: { cvSig: string; heardAt: string | null; startsAt: string; now: number }): string | null {
  if (m?.fails && m.failedAt && a.now - Date.parse(m.failedAt) < failRest(m.fails)) return null;
  if (!m || !m.thoughtAt) return 'first';
  const since = a.now - Date.parse(m.thoughtAt);
  if (m.cvSig !== a.cvSig) return since >= CV_REST_MS && m.tries < MAX_TRIES_CV ? 'cv' : null;
  if (m.tries >= MAX_TRIES) return null;
  const heard = a.heardAt ? Date.parse(a.heardAt) : 0;
  if (heard > (m.heardAt ? Date.parse(m.heardAt) : 0) && since >= REST_MS && a.now - heard >= QUIET_MS && (!m.tries || Date.parse(a.startsAt) - a.now <= CHAT_REFRESH_MS)) return 'chat';
  return null;
}

export async function runBriefs(o: { admin: SupabaseClient; durable: SupabaseClient; ctx: RunContext; now?: number; /** Tests: nothing is sent or saved; every card is handed here instead. */ dry?: (b: Stored) => void }): Promise<BriefsReport> {
  const { admin, durable, ctx } = o;
  const now = o.now ?? Date.now();
  const out: BriefsReport = { calls: 0, written: 0, thought: 0, told: 0, errors: [] };
  const { data: wsRow } = await admin.from('workspaces').select('id').order('created_at', { ascending: true }).limit(1).maybeSingle();
  const ws = (wsRow as { id: string } | null)?.id;
  if (!ws) return { ...out, note: 'no workspace' };

  if (!o.dry) {
    try { out.told = await tellAboutStaffChanges({ admin, durable, ctx, ws, now }); }
    catch (e) { out.errors.push(`tell: ${e instanceof Error ? e.message.slice(0, 120) : 'failed'}`); }
  }

  const { data: mt, error: me } = await admin.from('meetings')
    .select('id, lead_id, member_id, client_name, client_phone, client_email, starts_at, ends_at, status, notes')
    .eq('workspace_id', ws).eq('status', 'upcoming').gte('ends_at', new Date(now).toISOString()).lte('starts_at', new Date(now + AHEAD_MS).toISOString())
    .order('starts_at', { ascending: true }).limit(80);
  if (me) throw new Error(`meetings: ${me.message}`);
  const meetings = (mt || []) as MeetingRow[];
  out.calls = meetings.length;
  if (!meetings.length) return out;

  // Bookings not linked to a lead are matched by phone, then email, like everywhere else.
  const loose = meetings.filter((m) => !m.lead_id);
  const ids = meetings.map((m) => m.lead_id).filter(Boolean) as string[];
  const [leadRes, looseRes, saved, clients] = await Promise.all([
    ids.length ? admin.from('leads').select(LEAD_COLS).in('id', ids) : { data: [], error: null },
    Promise.all(loose.slice(0, 15).map(async (m) => {
      const p = last10(m.client_phone);
      if (p.length === 10) { const { data } = await admin.from('leads').select(LEAD_COLS).eq('workspace_id', ws).ilike('phone', `%${p}`).limit(1); if (data?.[0]) return [m.id, data[0]] as const; }
      if (m.client_email) { const { data } = await admin.from('leads').select(LEAD_COLS).eq('workspace_id', ws).ilike('email', m.client_email.replace(/[%_\\]/g, '\\$&')).limit(1); if (data?.[0]) return [m.id, data[0]] as const; }
      return [m.id, null] as const;
    })),
    admin.from('relay_settings').select('key, value').eq('workspace_id', ws).in('key', meetings.map((m) => briefKey(m.id))),
    loadClients(admin, ws, ctx.cache),
  ]);
  if (leadRes.error) throw new Error(`leads: ${leadRes.error.message}`);
  if (saved.error) throw new Error(`briefs: ${saved.error.message}`);
  const byId = new Map(((leadRes.data || []) as unknown as LeadRow[]).map((l) => [l.id, l]));
  const byMeeting = new Map(looseRes as unknown as [string, LeadRow | null][]);
  const old = new Map<string, Stored>();
  for (const r of (saved.data || []) as { key: string; value: string }[]) { try { old.set(r.key, JSON.parse(r.value) as Stored); } catch { /* rebuilt */ } }
  const leadOf = (m: MeetingRow) => (m.lead_id ? byId.get(m.lead_id) : byMeeting.get(m.id)) || null;

  // Their chats: by lead, then by phone.
  type Conv = { id: string; lead_id: string | null; phone_e164: string; last_inbound_at: string | null; last_message_at: string | null };
  const allLeads = [...new Set(meetings.map((m) => leadOf(m)?.id).filter(Boolean) as string[])];
  const convCols = 'id, lead_id, phone_e164, last_inbound_at, last_message_at';
  const { data: cv, error: ce } = allLeads.length ? await admin.from('relay_conversations').select(convCols).eq('workspace_id', ws).in('lead_id', allLeads) : { data: [], error: null };
  if (ce) throw new Error(`chats: ${ce.message}`);
  const convs = (cv || []) as Conv[];
  const newest = (xs: Conv[]) => xs.sort((a, b) => (b.last_message_at || '').localeCompare(a.last_message_at || ''))[0] || null;
  const convOf = new Map<string, Conv | null>();
  await Promise.all(meetings.map(async (m) => {
    const l = leadOf(m);
    const hit = l ? newest(convs.filter((c) => c.lead_id === l.id)) : null;
    if (hit) { convOf.set(m.id, hit); return; }
    const p = last10(m.client_phone || l?.phone);
    if (p.length !== 10) { convOf.set(m.id, null); return; }
    const { data } = await admin.from('relay_conversations').select(convCols).eq('workspace_id', ws).ilike('phone_e164', `%${p}`).limit(3);
    convOf.set(m.id, newest((data || []) as Conv[]));
  }));

  const save = async (b: Stored) => {
    if (o.dry) { o.dry(b); return; }
    const { error } = await durable.from('relay_settings').upsert({ workspace_id: ws, key: briefKey(b.meetingId), value: JSON.stringify(b), updated_at: new Date().toISOString() }, { onConflict: 'workspace_id,key' });
    if (error) throw new Error(`brief save: ${error.message}`);
  };

  // Layer 1 · the CRM's facts, for every call at once.
  const jobs: { m: MeetingRow; lead: LeadRow | null; conv: Conv | null; base: Brief; mem: BriefMemory; why: string }[] = [];
  await Promise.all(meetings.map(async (m) => {
    const lead = leadOf(m), conv = convOf.get(m.id) || null, prev = old.get(briefKey(m.id));
    const base = basics({ meeting: m, lead, convId: conv?.id || null, linkedin: linkedInOf([lead?.profile_text, m.notes]) || prev?.links.linkedin || null, client: isClient(clients, lead?.id, m.client_phone || lead?.phone), now });
    const cvSig = cvSigOf(lead);
    const why = whyThink(prev?.m, { cvSig, heardAt: conv?.last_inbound_at || null, startsAt: m.starts_at, now });
    const mem: BriefMemory = prev?.m ? { ...prev.m, startsAt: m.starts_at } : { cvSig: '', heardAt: null, thoughtAt: null, tries: 0, startsAt: m.starts_at };
    if (why) jobs.push({ m, lead, conv, base, mem, why });
    // The written card keeps its words; its links and rating follow the CRM.
    const next: Stored = prev?.ai ? { ...prev, visa: base.visa, cv: base.cv, links: base.links, fit: base.fit.level === 'client' ? base.fit : prev.fit, m: mem } : { ...base, at: prev?.at || base.at, m: mem };
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
    try { await save(next); out.written += 1; } catch (e) { out.errors.push(e instanceof Error ? e.message : 'save failed'); }
  }));

  // Layer 2 · the AI reads a few people per run: a first card before a refresh, the next call first.
  const spent = await spentToday(admin, ws, now).catch(() => null);
  if (!spent) return { ...out, note: 'cost not readable: no AI this run' };
  if (spent.briefs >= BRIEFS_DAILY_USD) return { ...out, note: 'today\'s money for summaries is used' };
  if (!process.env.ANTHROPIC_API_KEY) return { ...out, note: 'ANTHROPIC_API_KEY is not set' };
  // The whole day's Claude money is used: only a call in the next 24 hours still gets its card today.
  if (spent.total >= DAILY_TARGET_USD) jobs.splice(0, jobs.length, ...jobs.filter((j) => Date.parse(j.m.starts_at) - now < DAY));
  jobs.sort((a, b) => Number(a.why === 'chat') - Number(b.why === 'chat') || a.m.starts_at.localeCompare(b.m.starts_at));
  let cost = 0;
  const work = async (j: (typeof jobs)[number]) => {
    const [msgRes, noteRes, callRes] = await Promise.all([
      j.conv ? admin.from('relay_messages').select('direction, body, template_name, media_type, is_internal, created_at, sent_by, template_values').eq('conversation_id', j.conv.id).neq('status', 'failed').order('created_at', { ascending: false }).limit(50) : { data: [], error: null },
      j.lead ? admin.from('notes').select('body, created_at').eq('lead_id', j.lead.id).order('created_at', { ascending: false }).limit(10) : { data: [], error: null },
      j.lead ? admin.from('ai_calls').select('summary').eq('lead_id', j.lead.id).not('summary', 'is', null).order('created_at', { ascending: false }).limit(1) : { data: [], error: null },
    ]);
    if (msgRes.error) throw new Error(`messages: ${msgRes.error.message}`);
    const msgs = ((msgRes.data || []) as MsgRow[]).reverse();
    const linkedin = j.base.links.linkedin || linkedInOf(msgs.filter((x) => x.direction === 'in').reverse().map((x) => x.body));
    const base: Brief = { ...j.base, cv: j.base.cv === 'none' && linkedin ? 'linkedin' : j.base.cv, links: { ...j.base.links, linkedin } };
    const mem: BriefMemory = { ...j.mem, cvSig: cvSigOf(j.lead), heardAt: j.conv?.last_inbound_at || null, thoughtAt: new Date(now).toISOString(), tries: j.mem.tries + 1, fails: 0, failedAt: null };
    if (!worthThinking(j.lead, j.m, msgs)) { await save({ ...base, m: { ...mem, tries: j.mem.tries } }); return; }
    try {
      const r = await think(recordText({ meeting: j.m, lead: j.lead, brief: base, msgs, notes: (noteRes.data || []) as { body: string | null; created_at: string }[], callSummary: ((callRes.data || []) as { summary: string | null }[])[0]?.summary || null, now }), THINK_MS, ctx.signal);
      cost += r.cost;
      await save({ ...merge(base, r.thought, now), m: mem });
      out.thought += 1;
    } catch (e) {
      cost += (e as { cost?: number }).cost || 0;
      // The card that is there stays; it is tried again on a later run, a few times at most.
      const prev = old.get(briefKey(j.m.id));
      await save({ ...(prev?.ai ? prev : base), m: { ...j.mem, fails: (j.mem.fails || 0) + 1, failedAt: new Date(now).toISOString() } }).catch(() => undefined);
      out.errors.push(`${j.m.id.slice(0, 8)}: ${e instanceof Error ? e.message.slice(0, 120) : 'failed'}`);
    }
  };
  if (ctx.elapsedMs() < 7_000) await Promise.allSettled(jobs.slice(0, AI_PER_RUN).map(work));
  else out.note = 'no time left for the AI this run';
  if (o.dry) out.note = `cost ${cost.toFixed(4)}`;
  if (cost && !o.dry) await addCost(durable, ws, 'briefs', cost, now);

  // Once an hour: cards of calls long past are cleared.
  if (!o.dry && new Date(now).getUTCMinutes() < 5) {
    await durable.from('relay_settings').delete().eq('workspace_id', ws).like('key', 'brief:%').lt('updated_at', new Date(now - KEEP_MS).toISOString());
  }
  return out;
}
