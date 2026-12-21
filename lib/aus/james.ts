// =============================================================================
// AUSTRALIA · what James's answer changes, beyond the reply (21 Dec 2026)
// -----------------------------------------------------------------------------
// Called by the engine only for Australia chats:
//   • the guide picture(s) for the route go out right after his reply, once each;
//   • his route assessment goes on the CRM lead as one tag (aus_189190, aus_190,
//     aus_858, aus_gap, aus_not_fit), with a note for the team. The lead's
//     eligibility column is never touched, so nothing built for GTV reacts.
// The Australia journey (lib/aus/journey.ts) and the brochure email (CRM) start
// from those tags.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AiIndex, AiState, PlanStep } from '@/lib/ai/store';
import { record } from '@/lib/ai/store';
import type { LeadFacts } from '@/lib/ai/brain';
import { AUS_ALL_ROUTE_TAGS, AUS_GUIDES, AUS_ROUTE_LABEL, AUS_ROUTE_TAGS, guidesFor, type AusRoute } from './facts';

interface AusRun { durable: SupabaseClient; ws: string; idx: AiIndex; now: number; aiUser: string | null }
type AusAnswer = { route: AusRoute | 'none'; guide: 'none' | '189_190' | '190' | '858'; reason: string };

export async function applyAus(
  run: AusRun, conv: { id: string; lead_id: string | null }, state: AiState, lead: LeadFacts | null, name: string,
  aus: AusAnswer, replySteps: PlanStep[] | null,
): Promise<void> {
  const at = new Date(run.now).toISOString();

  // 1. Guide pictures: only with a text reply, never twice, never to someone who is not a fit.
  if (replySteps && replySteps.length && aus.guide !== 'none' && aus.route !== 'not_fit') {
    const sent = new Set(state.ausGuides || []);
    for (const g of guidesFor(aus.guide)) {
      if (sent.has(g)) continue;
      const f = AUS_GUIDES[g];
      replySteps.push({ kind: 'media', path: f.path, name: f.name, mime: 'image/jpeg', size: f.size, status: 'todo' });
      sent.add(g);
    }
    state.ausGuides = [...sent];
  }

  // 2. The route, when it is new or changed.
  if (aus.route === 'none' || aus.route === state.ausRoute) return;
  state.ausRoute = aus.route;
  state.ausRouteAt = at;
  const label = AUS_ROUTE_LABEL[aus.route];
  record(run.idx, state, { conversationId: conv.id, name, kind: 'australia route', note: `${label}. ${aus.reason}`.trim().slice(0, 300) }, at);
  const leadId = lead?.id || conv.lead_id;
  if (!leadId) return;
  try {
    const { data } = await run.durable.from('leads').select('tags').eq('id', leadId).maybeSingle();
    const tags = ((data as { tags: string[] | null } | null)?.tags || []).filter((t) => !AUS_ALL_ROUTE_TAGS.includes(t));
    const next = [...new Set([...tags, 'australia', AUS_ROUTE_TAGS[aus.route]])];
    await run.durable.from('leads').update({ tags: next }).eq('id', leadId);
    await run.durable.from('notes').insert({
      workspace_id: run.ws, lead_id: leadId, author_id: null,
      body: `Australia check (James): ${label}.${aus.reason ? ` ${aus.reason}` : ''}`.slice(0, 600),
    });
    await run.durable.from('relay_messages').insert({
      workspace_id: run.ws, conversation_id: conv.id, direction: 'out', is_internal: true, status: 'sent',
      sent_by: run.aiUser, template_values: { ai: true },
      body: `Assistant's Australia check: ${label}.${aus.reason ? ` ${aus.reason}` : ''}`,
    });
  } catch { /* the reply still goes; the tag is set again on the next change */ }
}
