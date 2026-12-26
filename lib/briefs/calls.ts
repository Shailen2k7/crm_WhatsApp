// =============================================================================
// A CALL CANCELLED OR MOVED BY SHAILEN'S TEAM (26 Dec 2026).
// -----------------------------------------------------------------------------
// The CRM (app/api/booking/manage, by: 'staff') cancels or moves the call, emails
// the customer and logs it. Here the customer hears it on WhatsApp too:
//   · only inside their open 24-hour chat (no template, nothing outside it),
//   · once per change (the claim row), never to a paying client, never after STOP.
// "Cancel only" also means: do not chase this person for another call.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';
import type { RunContext } from '@/lib/automation/run-context';
import { acquireTickLock, releaseTickLock } from '@/lib/automation/lock';
import { AI_LOCK_KEY, loadState, saveState } from '@/lib/ai/store';
import { describeSlot } from '@/lib/ai/booking';
import { NUDGE_WINDOW_MS, sendNudge } from '@/lib/aus/nudge';
import { firstNameOf } from '@/lib/send-template';

const BOOK = 'https://crm.migrizo.com/book/';
/** Long enough for a second thought ("no, the other time"), short enough to be useful. */
const SETTLE_MS = 45_000;
const LOOK_BACK_MS = 3 * 3_600_000;

export interface StaffChange { event: 'cancelled' | 'rescheduled'; offer: boolean; name: string | null; host: string | null; slug: string | null; when: string; meetLink: string | null }
export function staffText(c: StaffChange): string {
  const hi = `Hi ${firstNameOf(c.name)}`;
  const call = `your call with ${firstNameOf(c.host || 'Shailen')}`;
  if (c.event === 'rescheduled') return `${hi}, ${call} has moved to ${c.when}.${c.meetLink ? ` You can join here: ${c.meetLink}` : ''}`;
  if (c.offer && c.slug) return `${hi}, sorry, we had to cancel ${call} on ${c.when}. Please pick a new time that suits you: ${BOOK}${c.slug}`;
  return `${hi}, ${call} on ${c.when} has been cancelled. If you have any questions, just reply here.`;
}

interface Act { id: string; meeting_id: string; event: 'cancelled' | 'rescheduled'; meta: { by?: string; offer?: boolean; at?: string; to?: string } | null; created_at: string }
interface Mt { id: string; lead_id: string | null; member_id: string; client_name: string | null; client_phone: string | null; starts_at: string; status: string; meet_link: string | null }
interface Conv { id: string; lead_id: string | null; phone_e164: string; last_inbound_at: string | null }

export async function tellAboutStaffChanges(o: { admin: SupabaseClient; durable: SupabaseClient; ctx: RunContext; ws: string; now: number }): Promise<number> {
  const { admin, durable, ctx, ws, now } = o;
  const { data, error } = await admin.from('meeting_activity').select('id, meeting_id, event, meta, created_at')
    .eq('workspace_id', ws).in('event', ['cancelled', 'rescheduled']).gte('created_at', new Date(now - LOOK_BACK_MS).toISOString())
    .order('created_at', { ascending: false }).limit(60);
  if (error) throw new Error(`activity: ${error.message}`);
  // Only the latest change of each call counts, and only when the team made it.
  const latest = new Map<string, Act>();
  for (const a of (data || []) as Act[]) if (!latest.has(a.meeting_id)) latest.set(a.meeting_id, a);
  const acts = [...latest.values()].filter((a) => a.meta?.by === 'staff' && now - Date.parse(a.created_at) >= SETTLE_MS);
  if (!acts.length) return 0;

  const keyOf = (a: Act) => `staff_call:${a.id}`;
  const [mts, done] = await Promise.all([
    admin.from('meetings').select('id, lead_id, member_id, client_name, client_phone, starts_at, status, meet_link').in('id', acts.map((a) => a.meeting_id)),
    admin.from('relay_automation_sent').select('automation_key').eq('workspace_id', ws).in('automation_key', acts.map(keyOf)),
  ]);
  if (mts.error || done.error) throw new Error(`calls: ${(mts.error || done.error)!.message}`);
  const mById = new Map(((mts.data || []) as Mt[]).map((m) => [m.id, m]));
  const sent = new Set(((done.data || []) as { automation_key: string }[]).map((r) => r.automation_key));
  const hostIds = [...new Set([...mById.values()].map((m) => m.member_id))];
  const { data: hosts } = hostIds.length ? await admin.from('scheduler_members').select('id, slug, display_name').in('id', hostIds) : { data: [] };

  let told = 0;
  for (const a of acts) {
    const m = mById.get(a.meeting_id);
    if (!m) continue;
    if (a.event === 'cancelled' && m.status !== 'cancelled') continue;
    if (a.event === 'rescheduled' && (m.status !== 'upcoming' || Date.parse(m.starts_at) <= now || (a.meta?.to && Date.parse(a.meta.to) !== Date.parse(m.starts_at)))) continue;
    const phone = (m.client_phone || '').replace(/\D/g, '').slice(-10);
    const q = admin.from('relay_conversations').select('id, lead_id, phone_e164, last_inbound_at').eq('workspace_id', ws);
    const { data: cs } = m.lead_id ? await q.eq('lead_id', m.lead_id).limit(3) : phone.length === 10 ? await q.ilike('phone_e164', `%${phone}`).limit(3) : { data: [] };
    const conv = ((cs || []) as Conv[]).sort((x, y) => (y.last_inbound_at || '').localeCompare(x.last_inbound_at || ''))[0];
    if (!conv) continue;

    if (a.event === 'cancelled' && !a.meta?.offer && !(conv.last_inbound_at && conv.last_inbound_at > a.created_at)) await stopChasing(durable, ws, conv.id, new Date(now).toISOString());

    if (sent.has(keyOf(a)) || !ctx.hasTime()) continue;
    if (!conv.last_inbound_at || now - Date.parse(conv.last_inbound_at) > NUDGE_WINDOW_MS) continue;
    const { data: stop } = await admin.from('relay_suppressions').select('id').eq('workspace_id', ws).eq('phone_e164', conv.phone_e164).limit(1);
    if ((stop || []).length) continue;
    const host = ((hosts || []) as { id: string; slug: string; display_name: string }[]).find((h) => h.id === m.member_id);
    const r = await sendNudge(admin, durable, ctx, {
      ws, leadId: m.lead_id, conv: conv.id, phone: conv.phone_e164, key: keyOf(a), detail: a.event === 'cancelled' ? 'call cancelled by the team' : 'call moved by the team',
      text: staffText({ event: a.event, offer: !!a.meta?.offer, name: m.client_name, host: host?.display_name || null, slug: host?.slug || null, when: describeSlot(m.starts_at, conv.phone_e164), meetLink: m.meet_link }),
    });
    if (r.sent) told += 1;
  }
  return told;
}

/** Under the Assistant's own lock, so its saved chat state is never overwritten; busy = the next run does it. */
async function stopChasing(durable: SupabaseClient, ws: string, conv: string, at: string): Promise<void> {
  if ((await loadState(durable, ws, conv)).noChase) return;
  const lock = await acquireTickLock(durable, AI_LOCK_KEY);
  if (!lock.acquired) return;
  try {
    const state = await loadState(durable, ws, conv);
    if (!state.noChase) await saveState(durable, ws, conv, { ...state, noChase: { at, why: 'Shailen cancelled the call and did not offer a new time.' } });
  } finally { await releaseTickLock(durable, lock.token, AI_LOCK_KEY); }
}
