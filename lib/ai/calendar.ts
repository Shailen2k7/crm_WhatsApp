// =============================================================================
// SHAILEN'S CALENDAR, as the assistant sees it (Shailen's rules, 4 Dec 2026).
// -----------------------------------------------------------------------------
// The assistant no longer offers times first: it asks the customer when suits
// them, then checks this. A customer's time can be any quarter hour inside
// Shailen's working hours, at least an hour ahead, and may run up to 15 minutes
// into ONE other call (a call at 1:00 PM still allows 12:45 PM or 1:15 PM).
//
// It reads the same settings the CRM booking page uses (scheduler_members,
// scheduler_date_overrides, meetings) straight from the shared database, and
// the CRM re-checks the same rule when the booking is made (signed request).
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';
import { computeSlots, type WorkingHours } from './slots';

export const STEP_MINUTES = 15;
export const OVERLAP_MINUTES = 15;
const DAYS_AHEAD = 8;

export interface MemberRow {
  id: string; timezone: string; working_hours: WorkingHours; slot_minutes: number;
  min_notice_minutes: number | null; daily_meeting_cap: number | null; max_days_ahead: number | null; active: boolean;
}

export interface CalendarInput {
  member: MemberRow;
  overrides: Record<string, [string, string][]>;
  busy: { start: Date; end: Date }[];
  now: number;
}

/** Every start time the assistant may book, in order (UTC). Pure. */
export function freeStarts(c: CalendarInput): Date[] {
  const horizon = Math.min(DAYS_AHEAD, c.member.max_days_ahead ?? 30);
  return computeSlots({
    tz: c.member.timezone, workingHours: c.member.working_hours,
    slotMinutes: c.member.slot_minutes, stepMinutes: STEP_MINUTES, bufferMinutes: 0,
    fromUtc: new Date(c.now), toUtc: new Date(c.now + horizon * 86_400_000),
    busy: c.busy, minNoticeMinutes: c.member.min_notice_minutes ?? 60,
    dateOverrides: c.overrides, dailyCap: c.member.daily_meeting_cap ?? undefined,
    overlapMinutes: OVERLAP_MINUTES,
  }, c.now);
}

export async function loadCalendar(admin: SupabaseClient, slug: string, now: number): Promise<CalendarInput> {
  const { data: member, error } = await admin.from('scheduler_members')
    .select('id, timezone, working_hours, slot_minutes, min_notice_minutes, daily_meeting_cap, max_days_ahead, active')
    .eq('slug', slug).maybeSingle();
  if (error) throw new Error(`calendar: ${error.message}`);
  if (!member || !(member as MemberRow).active) throw new Error('calendar: booking page not found or switched off');
  const m = member as MemberRow;
  const from = new Date(now - 86_400_000).toISOString();
  const to = new Date(now + (DAYS_AHEAD + 1) * 86_400_000).toISOString();
  const [ov, busy] = await Promise.all([
    admin.from('scheduler_date_overrides').select('on_date, windows').eq('member_id', m.id)
      .gte('on_date', from.slice(0, 10)).lte('on_date', to.slice(0, 10)),
    admin.from('meetings').select('starts_at, ends_at').eq('member_id', m.id).eq('status', 'upcoming')
      .gte('starts_at', from).lte('starts_at', to),
  ]);
  if (ov.error) throw new Error(`calendar: ${ov.error.message}`);
  if (busy.error) throw new Error(`calendar: ${busy.error.message}`);
  const overrides: Record<string, [string, string][]> = {};
  for (const r of (ov.data || []) as { on_date: string; windows: [string, string][] | null }[]) overrides[String(r.on_date).slice(0, 10)] = r.windows || [];
  return {
    member: m, overrides, now,
    busy: ((busy.data || []) as { starts_at: string; ends_at: string }[]).map((b) => ({ start: new Date(b.starts_at), end: new Date(b.ends_at) })),
  };
}
