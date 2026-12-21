// =============================================================================
// AGENT NOTES IN THE CRM (Shailen, 21 Dec 2026)
// -----------------------------------------------------------------------------
// Every time an agent really acts on a lead (not in trial), one short dated
// line goes on that lead's notes in the CRM, so anyone opening the lead sees
// what happened and when:
//   "21 Dec · Oliver: No CV or LinkedIn yet. Next: Harriet asks for their profile."
//   "22 Dec · James: Call-booking follow-up sent (cbr1, 1 of 3)."
//   "23 Dec · James: Call booked for Tue 23 Dec, 3:00 pm IST."
// Notes have no author (author_id null), so they never count as a comment
// from the team (Charlotte and Oliver look for those). The same line is never
// written twice within 20 hours. A failed note never stops the agent's work.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';

const DAY_FMT = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });

export function noteLine(agent: string, text: string, at: number = Date.now()): string {
  const body = text.replace(/\s+/g, ' ').trim();
  return `${DAY_FMT.format(new Date(at))} · ${agent}: ${body.length > 420 ? `${body.slice(0, 419)}…` : body}`;
}

/** One dated note from an agent on a lead. Never throws. */
export async function agentNote(db: SupabaseClient, ws: string, leadId: string | null | undefined, agent: string, text: string, at: number = Date.now()): Promise<void> {
  if (!leadId || !text.trim()) return;
  try {
    const body = noteLine(agent, text, at);
    const { data } = await db.from('notes').select('id').eq('lead_id', leadId).is('author_id', null).eq('body', body)
      .gte('created_at', new Date(Date.now() - 20 * 3_600_000).toISOString()).limit(1);
    if ((data || []).length) return;
    await db.from('notes').insert({ workspace_id: ws, lead_id: leadId, author_id: null, body });
  } catch { /* a note never stops the work */ }
}

/** The same, when only the WhatsApp chat is known. */
export async function agentNoteByConv(db: SupabaseClient, ws: string, conversationId: string, agent: string, text: string, at?: number): Promise<void> {
  try {
    const { data } = await db.from('relay_conversations').select('lead_id').eq('id', conversationId).maybeSingle();
    await agentNote(db, ws, (data as { lead_id: string | null } | null)?.lead_id, agent, text, at);
  } catch { /* never stops the work */ }
}
