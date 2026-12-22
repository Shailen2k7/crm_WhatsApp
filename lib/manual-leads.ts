// =============================================================================
// LEADS ADDED BY HAND ARE NEVER ASKED FOR A CV (Shailen, 22 Dec 2026).
// -----------------------------------------------------------------------------
// "pls do not ask for CVs from anyone who got added manually." The team already
// knows these people. leads.created_by is set only when a person adds the lead in
// the CRM (Add lead, or an import); ads, forms and WhatsApp leave it empty.
//
// Where it is enforced:
//   * the first message and the T / A reminders never plan them
//     (lib/automation/first-message.ts, follow-up.ts, undelivered.ts)
//   * Oliver, Harriet and Charlotte skip them (lib/planner, lib/ai/engine.ts, lib/agents)
//   * the Assistant is told so in every chat (lib/ai/brain.ts)
//   * the last gate: lib/send-template.ts refuses any template that asks for a CV
// Leads ticked "LinkedIn lead" keep gtv_e1 + gtv_e2, which ask for nothing.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';

export const MANUAL_BLOCK = 'stopped — added by hand: no CV request';

export const isManualLead = (l: { created_by?: string | null } | null | undefined): boolean => !!l?.created_by;

/** Templates that ask for a CV, a LinkedIn profile or the profile basics. */
const CV_TEMPLATES = new Set(['t1', 't2', 't3', 't4', 'a1', 'a2', 'a3', 'a4', 'nl', 'rr1', 'rr2', 'rr3', 'rr4', 'ifvt1', 'qq1', 'sc1', 'sc2']);
/** By name, or by its wording, so a new template that asks for a CV is caught too. */
export const asksForCv = (template: string, body?: string | null): boolean =>
  CV_TEMPLATES.has(template) || /\b(cv|resume|résumé)\b/i.test(body || '');

/** Why this template must not go to this chat, or null when it may. A failed check means it does not go. */
export async function manualLeadBlock(admin: SupabaseClient, conversationId: string, template: string, body?: string | null): Promise<string | null> {
  if (!asksForCv(template, body)) return null;
  const { data: conv, error } = await admin.from('relay_conversations').select('lead_id').eq('id', conversationId).maybeSingle();
  if (error) return `could not check how they were added (${error.message.slice(0, 80)})`;
  const leadId = (conv as { lead_id: string | null } | null)?.lead_id;
  if (!leadId) return null;
  const { data: lead, error: leadErr } = await admin.from('leads').select('created_by').eq('id', leadId).maybeSingle();
  if (leadErr) return `could not check how they were added (${leadErr.message.slice(0, 80)})`;
  return isManualLead(lead as { created_by: string | null } | null) ? MANUAL_BLOCK : null;
}
