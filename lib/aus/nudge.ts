// =============================================================================
// AUSTRALIA · the same-day call nudge (Shailen, 23 Dec 2026)
// -----------------------------------------------------------------------------
// jaydev was assessed as fit, was asked "which day and time suits you?", read it
// and went quiet. Nothing asked again while the chat was still open: the first
// follow-up template was a day away. Now a fit Australia lead who goes quiet for
// 3 hours is asked for a time and given the meeting link, in the same chat, while
// WhatsApp's 24-hour window is open, and asked for a CV or LinkedIn if we have
// neither. Their answer goes to the Assistant, which books it. (His rule since
// 4 Dec 2026: ask their time, do not offer ours.)
// At most once per reply of theirs, twice in all. Never to clients, never after
// a "no", never when they already gave a time or a call is booked.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendText } from '@/lib/interakt';
import { CALL_TIMEOUT_MS, type RunContext } from '@/lib/automation/run-context';
import { firstNameOf } from '@/lib/send-template';
import { clientBlock } from '@/lib/clients';
import { givesClockTime } from '@/lib/ai/brain';
import { NO_CHASE_RE } from '@/lib/ai/engine';

const HOUR = 3_600_000;
export const NUDGE_QUIET_MS = 3 * HOUR;
export const NUDGE_WINDOW_MS = 23.5 * HOUR;
export const NUDGE_KEYS = ['slots1', 'slots2'];
export const INVITE_RE = /official WhatsApp Channel/i;
const NEXT_DAY_RE = /\b(tomorrow|tmrw|tmr|later|tonight|busy|evening)\b/i;
const NOT_THIS_WEEK_RE = /\b(next (week|month|year)|after (a )?(few|some|\d+) (days|weeks|months)|weekend|i('| wi)?ll (let you know|get back|revert|inform|update))\b/i;

const IST = 'Asia/Kolkata';
const day = (t: number) => new Intl.DateTimeFormat('en-CA', { timeZone: IST }).format(new Date(t));

export interface ThreadRow { direction: string; body: string | null; created_at: string; status: string | null }

/** Why this chat should not be nudged now, or null. `rows` newest first, team notes left out. */
export function nudgeBlocked(rows: ThreadRow[], now: number): string | null {
  const talk = rows.filter((r) => !(r.direction === 'out' && (r.status === 'failed' || INVITE_RE.test(r.body || ''))));
  if (!talk.length || talk[0].direction === 'in') return 'waiting for our reply';
  if (now - Date.parse(talk[0].created_at) < NUDGE_QUIET_MS) return 'not quiet long enough';
  const at = talk.findIndex((r) => r.direction === 'in');
  if (at === -1) return 'never replied';
  const heard = Date.parse(talk[at].created_at);
  if (now - heard > NUDGE_WINDOW_MS) return 'the 24 hours are over';
  // Everything they said in their last turn.
  let theirs = '';
  for (let i = at; i < talk.length && talk[i].direction === 'in'; i++) theirs += ` ${talk[i].body || ''}`;
  if (NO_CHASE_RE.test(theirs)) return 'said no / not now';
  if (NOT_THIS_WEEK_RE.test(theirs)) return 'they will come back to us';
  if (givesClockTime(theirs) && !/filled (in|out) your form/i.test(theirs)) return 'they gave a time';
  if (NEXT_DAY_RE.test(theirs) && day(now) === day(heard)) return 'they asked for another day';
  return null;
}

export function nudgeText(name: string | null, link: string, askProfile: boolean): string {
  return `Hi ${firstNameOf(name)}, what day and time suits you for a quick call with Shailen about Australia? You can also pick a slot here: ${link}${askProfile ? '\n\nPlease also share your CV or LinkedIn.' : ''}`;
}

/** Saves the message in the chat, sends it, stamps the result. The claim row is the lock. */
export async function sendNudge(admin: SupabaseClient, durable: SupabaseClient, ctx: RunContext, o: {
  ws: string; leadId: string | null; conv: string; phone: string; key: string; text: string; /** What this message is, for the history row. */ detail?: string;
}): Promise<{ sent: boolean; error?: string }> {
  const client = await clientBlock(admin, o.ws, { conversationId: o.conv, phoneE164: o.phone }, ctx.cache);
  if (client) return { sent: false, error: client };
  if (!ctx.takeSend()) return { sent: false, error: 'run budget' };
  const { data: claim, error } = await durable.from('relay_automation_sent').insert({
    workspace_id: o.ws, automation_key: o.key, lead_id: o.leadId, phone_e164: o.phone, method: 'text', detail: o.detail || 'asked for a call time', ok: false, error: 'in flight', attempts: 1,
  }).select('id').single();
  if (error || !claim) { ctx.giveBackSend(); return { sent: false, error: `could not claim${error ? `: ${error.message.slice(0, 80)}` : ''}` }; }
  const done = (ok: boolean, err: string | null) => durable.from('relay_automation_sent').update({ ok, error: err }).eq('id', (claim as { id: string }).id);
  const { data: msg } = await durable.from('relay_messages').insert({
    workspace_id: o.ws, conversation_id: o.conv, direction: 'out', status: 'queued', sent_by: null, template_values: { ai: true }, body: o.text,
  }).select('id').single();
  if (!msg) { await done(false, 'could not save the message'); return { sent: false, error: 'could not save the message' }; }
  const id = (msg as { id: string }).id;
  const r = await sendText({ phoneE164: o.phone, message: o.text, callbackData: id, limits: { timeoutMs: CALL_TIMEOUT_MS, signal: ctx.signal } });
  const timedOut = !r.ok && r.code === 'timeout';
  await durable.from('relay_messages').update({
    status: r.ok ? 'sent' : timedOut ? 'queued' : 'failed', provider_msg_id: r.ok ? r.providerMsgId || null : null,
    error_code: r.ok ? null : r.code || 'unknown', error_detail: r.ok ? null : (r.detail || '').slice(0, 500), updated_at: new Date().toISOString(),
  }).eq('id', id);
  await done(r.ok, r.ok ? null : timedOut ? 'delivery unknown (timeout)' : (r.detail || 'send failed').slice(0, 300));
  return { sent: r.ok || timedOut, error: r.ok ? undefined : r.detail || 'send failed' };
}
