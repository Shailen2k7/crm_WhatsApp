// =============================================================================
// CALL BOOKING — the assistant books on the same CRM booking page customers
// use (crm.migrizo.com/book/<slug>), through that page's own endpoints. So a
// call it books is a normal CRM meeting: same email invite, same reminders. It
// never writes to the meetings table itself. Since 4 Dec 2026 it books at the
// customer's own time on the 30-minute grid (signed, see calendar.ts).
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';
import { createHmac } from 'crypto';
import { freeStarts, loadCalendar, STEP_MINUTES } from './calendar';

const CRM_BASE = (process.env.CRM_BASE_URL || 'https://crm.migrizo.com').replace(/\/$/, '');
const IST = 'Asia/Kolkata';

/** Where a number is from, when the country has one time zone worth quoting. */
const ZONE_BY_CODE: [string, string, string][] = [
  ['+91', IST, 'IST'], ['+44', 'Europe/London', 'UK time'], ['+971', 'Asia/Dubai', 'UAE time'],
  ['+65', 'Asia/Singapore', 'Singapore time'], ['+966', 'Asia/Riyadh', 'Saudi time'], ['+974', 'Asia/Qatar', 'Qatar time'],
  ['+968', 'Asia/Muscat', 'Oman time'], ['+965', 'Asia/Kuwait', 'Kuwait time'], ['+973', 'Asia/Bahrain', 'Bahrain time'],
  ['+49', 'Europe/Berlin', 'Germany time'], ['+33', 'Europe/Paris', 'France time'], ['+31', 'Europe/Amsterdam', 'Netherlands time'],
  ['+353', 'Europe/Dublin', 'Ireland time'], ['+60', 'Asia/Kuala_Lumpur', 'Malaysia time'], ['+977', 'Asia/Kathmandu', 'Nepal time'],
  ['+880', 'Asia/Dhaka', 'Bangladesh time'], ['+94', 'Asia/Colombo', 'Sri Lanka time'], ['+92', 'Asia/Karachi', 'Pakistan time'],
  ['+234', 'Africa/Lagos', 'Nigeria time'], ['+254', 'Africa/Nairobi', 'Kenya time'], ['+27', 'Africa/Johannesburg', 'South Africa time'],
  ['+64', 'Pacific/Auckland', 'New Zealand time'], ['+852', 'Asia/Hong_Kong', 'Hong Kong time'], ['+81', 'Asia/Tokyo', 'Japan time'],
];
export function zoneOfPhone(phoneE164: string): { tz: string; label: string } | null {
  const hit = ZONE_BY_CODE.filter(([c]) => phoneE164.startsWith(c)).sort((a, b) => b[0].length - a[0].length)[0];
  return hit ? { tz: hit[1], label: hit[2] } : null;
}

const dayFmt = (tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' });
const timeFmt = (tz: string) => new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true });

/** "Sat, 29 Nov at 4:00 PM IST" (plus the customer's own time when abroad). */
export function describeSlot(iso: string, phoneE164: string): string {
  const d = new Date(iso);
  const base = `${dayFmt(IST).format(d)} at ${timeFmt(IST).format(d)} IST`;
  const z = zoneOfPhone(phoneE164);
  if (!z || z.tz === IST) return base;
  return `${base} (${dayFmt(z.tz).format(d)}, ${timeFmt(z.tz).format(d)} ${z.label})`;
}

export interface SlotList { slots: string[]; text: string; error: string | null }

const hm = (tz: string, d: Date) => timeFmt(tz).format(d);

/** Free start times as day-by-day ranges: "Fri, 5 Dec: 11:00 AM to 12:15 PM, 12:45 PM to 7:00 PM". */
function rangesText(starts: Date[], tz: string): string[] {
  const lines: string[] = [];
  let day = '', parts: string[] = [], runStart: Date | null = null, prev: Date | null = null;
  const close = () => { if (runStart && prev) parts.push(runStart.getTime() === prev.getTime() ? hm(tz, runStart) : `${hm(tz, runStart)} to ${hm(tz, prev)}`); };
  for (const d of starts) {
    const k = dayFmt(tz).format(d);
    if (k !== day) { close(); if (day) lines.push(`${day}: ${parts.join(', ')}`); day = k; parts = []; runStart = d; prev = d; continue; }
    if (prev && d.getTime() - prev.getTime() === STEP_MINUTES * 60_000) { prev = d; continue; }
    close(); runStart = d; prev = d;
  }
  close(); if (day) lines.push(`${day}: ${parts.join(', ')}`);
  return lines;
}

/** "2026-12-05 13:15" (IST wall clock) for a UTC instant. */
export function istSlotId(d: Date): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}

/** The ISO time of a slot the brain named ("2026-12-05 13:15" IST, or an ISO time), if it is free. */
export function matchSlot(list: SlotList, named: string): string | null {
  const v = (named || '').trim();
  if (!v) return null;
  const byId = list.slots.find((iso) => istSlotId(new Date(iso)) === v.replace('T', ' ').slice(0, 16));
  if (byId) return byId;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : list.slots.find((iso) => Date.parse(iso) === t) ?? null;
}

/**
 * Times the assistant may book, from Shailen's own calendar settings (see
 * calendar.ts): any :00 or :30 time in his working hours, at least an hour ahead,
 * never into another call (30-minute grid since 21 Dec 2026).
 */
export async function freeSlots(admin: SupabaseClient, slug: string, phoneE164: string, now: number): Promise<SlotList> {
  try {
    const starts = freeStarts(await loadCalendar(admin, slug, now));
    if (!starts.length) return { slots: [], text: '', error: null };
    const lines = rangesText(starts, IST).map((l) => `${l} IST`);
    const z = zoneOfPhone(phoneE164);
    if (z && z.tz !== IST) lines.push('', `The same times in ${z.label}:`, ...rangesText(starts, z.tz));
    return { slots: starts.map((d) => d.toISOString()), text: lines.join('\n'), error: null };
  } catch (e) {
    return { slots: [], text: '', error: e instanceof Error ? e.message : 'could not read the calendar' };
  }
}

/** Signs a booking so the CRM allows the assistant's booking at the customer's time (see the CRM's assistant-pass.ts). */
function sign(parts: string[]): string {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  return createHmac('sha256', key).update(['migrizo-assistant-booking', ...parts].join('|')).digest('hex');
}

export interface BookResult { ok: boolean; reason: string | null; meetLink: string | null }

export async function bookSlot(args: {
  slug: string; slot: string; name: string; email: string; phoneE164: string; signal?: AbortSignal;
}): Promise<BookResult> {
  try {
    const startsAt = new Date(args.slot).toISOString();
    const email = args.email.trim().toLowerCase();
    const res = await fetch(`${CRM_BASE}/api/booking/${encodeURIComponent(args.slug)}/create`, {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'x-migrizo-assistant': sign([args.slug, startsAt, email]) },
      signal: args.signal ?? AbortSignal.timeout(12_000),
      body: JSON.stringify({
        startsAt, name: args.name, email, phone: args.phoneE164,
        tz: zoneOfPhone(args.phoneE164)?.tz || IST, note: 'Booked on WhatsApp',
      }),
    });
    const j = (await res.json().catch(() => null)) as { ok?: boolean; reason?: string; meetLink?: string | null } | null;
    if (res.ok && j?.ok) return { ok: true, reason: null, meetLink: j.meetLink ?? null };
    return { ok: false, reason: j?.reason || `booking page answered ${res.status}`, meetLink: null };
  } catch (e) {
    // The request may have landed. The caller checks the calendar before it says anything.
    return { ok: false, reason: e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network', meetLink: null };
  }
}

export async function rescheduleMeeting(args: { token: string; slot: string; signal?: AbortSignal }): Promise<BookResult> {
  try {
    const newStartsAt = new Date(args.slot).toISOString();
    const res = await fetch(`${CRM_BASE}/api/booking/manage`, {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'x-migrizo-assistant': sign(['reschedule', args.token, newStartsAt]) },
      signal: args.signal ?? AbortSignal.timeout(12_000),
      body: JSON.stringify({ token: args.token, action: 'reschedule', newStartsAt }),
    });
    const j = (await res.json().catch(() => null)) as { ok?: boolean; reason?: string } | null;
    if (res.ok && j?.ok) return { ok: true, reason: null, meetLink: null };
    return { ok: false, reason: j?.reason || `booking page answered ${res.status}`, meetLink: null };
  } catch (e) {
    return { ok: false, reason: e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network', meetLink: null };
  }
}

/** Charlotte's cancel, through the CRM, so the customer is emailed as well. False = not cancelled there. */
export async function cancelMeetingSigned(args: { token: string; reason: string; signal?: AbortSignal }): Promise<boolean> {
  try {
    const res = await fetch(`${CRM_BASE}/api/booking/manage`, {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'x-migrizo-assistant': sign(['cancel', args.token]) },
      signal: args.signal ?? AbortSignal.timeout(9_000),
      body: JSON.stringify({ token: args.token, action: 'cancel', reason: args.reason }),
    });
    const j = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    return res.ok && !!j?.ok;
  } catch { return false; }
}

/** A teammate cancels the call from the chat (26 Dec 2026): the CRM cancels it, emails the customer and logs it. */
export async function cancelMeetingByStaff(args: { token: string; offer: boolean }): Promise<{ ok: boolean; emailed: boolean; reason: string | null }> {
  try {
    const res = await fetch(`${CRM_BASE}/api/booking/manage`, {
      method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ token: args.token, action: 'cancel', by: 'staff', offer: args.offer }),
    });
    const j = (await res.json().catch(() => null)) as { ok?: boolean; emailed?: boolean; reason?: string } | null;
    return { ok: res.ok && !!j?.ok, emailed: !!j?.emailed, reason: j?.reason || (res.ok ? null : `the CRM answered ${res.status}`) };
  } catch (e) { return { ok: false, emailed: false, reason: e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network' }; }
}

export interface MeetingLite {
  id: string; starts_at: string; status: string; created_at: string; meet_link: string | null; manage_token: string | null;
  /** When the team cancelled this call without inviting them to book again. */
  stoppedByTeam?: string;
}

/** This person's calls: by their lead, their WhatsApp number or their email. */
export async function meetingsFor(
  admin: SupabaseClient, ws: string, who: { leadId: string | null; phoneE164: string; email: string | null },
): Promise<MeetingLite[]> {
  const cols = 'id, starts_at, status, created_at, meet_link, manage_token';
  const last10 = who.phoneE164.replace(/\D/g, '').slice(-10);
  const since = new Date(Date.now() - 120 * 86_400_000).toISOString();
  const queries = [
    who.leadId ? admin.from('meetings').select(cols).eq('workspace_id', ws).eq('lead_id', who.leadId).gte('created_at', since).limit(20) : null,
    last10.length === 10 ? admin.from('meetings').select(cols).eq('workspace_id', ws).ilike('client_phone', `%${last10}`).gte('created_at', since).limit(20) : null,
    who.email ? admin.from('meetings').select(cols).eq('workspace_id', ws).ilike('client_email', who.email).gte('created_at', since).limit(20) : null,
  ].filter(Boolean);
  const seen = new Map<string, MeetingLite>();
  for (const r of await Promise.all(queries)) {
    if (r!.error) throw new Error(`meetings: ${r!.error.message}`);
    for (const m of (r!.data || []) as MeetingLite[]) seen.set(m.id, m);
  }
  const all = [...seen.values()].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  // The team cancelled their latest call: James must not book it again on his own (Shailen, 30 Dec 2026).
  const latest = [...all].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  if (latest?.status === 'cancelled') {
    const { data, error } = await admin.from('meeting_activity').select('created_at, meta').eq('meeting_id', latest.id).eq('event', 'cancelled').order('created_at', { ascending: false }).limit(1);
    if (error) throw new Error(`meetings: ${error.message}`);
    const c = (data || [])[0] as { created_at: string; meta: { by?: string; offer?: boolean } | null } | undefined;
    if (c?.meta?.by === 'staff' && c.meta.offer === false) latest.stoppedByTeam = c.created_at;
  }
  return all;
}
