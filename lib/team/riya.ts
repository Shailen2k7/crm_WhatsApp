// =============================================================================
// HAND-OVERS TO RIYA (Shailen, 16 Dec 2026).
// -----------------------------------------------------------------------------
// When the "team_riya_auto" switch is ON, the other agents may put a lead in
// Riya's call queue: Oliver (an "AI call now" decision) and George (someone who
// missed their call, or went silent after it, and does not answer WhatsApp).
//
// The limits, checked fresh for every lead:
//   · the switch is on, and AI calling itself is on in the CRM
//   · at most the rule's daily limit (20) of agent-queued calls a day
//   · Indian mobile, eligible or highly eligible, open stage, in the CRM
//   · never anyone who said STOP, no, not now or too expensive
//   · no AI call (made or waiting) in the last 7 days, no call booked ahead
// Riya's own dialer then applies its hours (11am–7pm Mon–Sat), its own daily
// limit and its own last-moment checks, exactly as for leads queued by hand.
// Rows are marked created_by = null, which is how agent-queued calls are counted.
// =============================================================================
import { NO_CHASE_RE } from '@/lib/ai/engine';
import { AUS_FIT_TAGS } from '@/lib/aus/facts';
import { loadState } from '@/lib/ai/store';
import { DAY, CLOSED_STAGES, istDay, type Admin } from '@/lib/agents/common';

export const RIYA_AUTO_KEY = 'team_riya_auto';
/** purpose "book": their profile was seen, Riya books the call. "profile" (no CV yet, Oliver only): she asks about their work and books only if they fit. */
export interface RiyaAsk { from: 'oliver' | 'george' | 'lucy'; leadId: string; conv: string | null; name: string; why: string; at: string; purpose?: 'book' | 'profile' | 'aus' }
export interface Handoff { at: string; from: string; to: string; leadId: string; conv: string | null; name: string; why: string }

export async function riyaAuto(admin: Admin, ws: string): Promise<{ enabled: boolean; cap: number; exists: boolean }> {
  const { data } = await admin.from('relay_automations').select('enabled, daily_cap').eq('workspace_id', ws).eq('key', RIYA_AUTO_KEY).maybeSingle();
  const r = data as { enabled: boolean; daily_cap: number | null } | null;
  return { enabled: !!r?.enabled, cap: Number(r?.daily_cap) || 20, exists: !!r };
}

export async function agentQueuedToday(admin: Admin, ws: string, now: number): Promise<number> {
  const midnight = new Date(`${istDay(now)}T00:00:00+05:30`).toISOString();
  const { count } = await admin.from('ai_calls').select('id', { count: 'exact', head: true })
    .eq('workspace_id', ws).is('created_by', null).eq('attempt', 1).eq('is_test', false).gte('created_at', midnight);
  return count ?? 0;
}

/** Queue the asks that pass every check, within the daily limit. Returns what was handed over. */
export async function handToRiya(admin: Admin, durable: Admin, ws: string, now: number, asks: RiyaAsk[], max = 4): Promise<{ done: Handoff[]; refused: Record<string, string> }> {
  const out = { done: [] as Handoff[], refused: {} as Record<string, string> };
  if (!asks.length) return out;
  const rule = await riyaAuto(admin, ws);
  if (!rule.enabled) return out;
  const { data: st } = await admin.from('ai_call_settings').select('enabled').eq('workspace_id', ws).maybeSingle();
  if (!(st as { enabled: boolean } | null)?.enabled) return out;
  let left = Math.min(max, rule.cap - await agentQueuedToday(admin, ws, now));
  for (const a of asks) {
    if (left <= 0) break;
    const [leadRes, callsRes, mtRes, convRes] = await Promise.all([
      admin.from('leads').select('full_name, phone, stage, eligibility, retired_at, tags').eq('id', a.leadId).maybeSingle(),
      admin.from('ai_calls').select('id, status, created_at').eq('lead_id', a.leadId).eq('is_test', false).gte('created_at', new Date(now - 7 * DAY).toISOString()).limit(5),
      admin.from('meetings').select('id').eq('lead_id', a.leadId).eq('status', 'upcoming').limit(1),
      admin.from('relay_conversations').select('id, phone_e164').eq('workspace_id', ws).eq('lead_id', a.leadId).order('last_message_at', { ascending: false }).limit(1),
    ]);
    const lead = leadRes.data as { full_name: string | null; phone: string | null; stage: string | null; eligibility: string | null; retired_at: string | null; tags: string[] | null } | null;
    const conv = ((convRes.data || []) as { id: string; phone_e164: string }[])[0];
    const refuse = (why: string) => { out.refused[a.leadId] = why; };
    if (!lead || lead.retired_at) { refuse('not in the CRM'); continue; }
    // Australia leads (21 Dec 2026): only once James has assessed them as at least 50% eligible; Riya uses her Australia script.
    const aus = (lead.tags || []).includes('australia');
    if (aus ? !(lead.tags || []).some((t) => AUS_FIT_TAGS.includes(t)) : a.purpose === 'aus') { refuse(aus ? 'an Australia lead James has not assessed as a fit' : 'not an Australia lead'); continue; }
    if (!aus && (a.purpose === 'profile' ? lead.eligibility === 'not_eligible' : !['eligible', 'highly_eligible'].includes(lead.eligibility || ''))) { refuse(a.purpose === 'profile' ? 'rated not eligible' : 'not rated eligible'); continue; }
    if (lead.stage && CLOSED_STAGES.has(lead.stage)) { refuse(`stage ${lead.stage}`); continue; }
    const digits = (lead.phone || conv?.phone_e164 || '').replace(/\D/g, '');
    const e164 = digits.length === 10 ? `+91${digits}` : digits.length === 12 && digits.startsWith('91') ? `+${digits}` : null;
    if (!e164) { refuse('not an Indian mobile'); continue; }
    if ((callsRes.data || []).length) { refuse('an AI call in the last 7 days'); continue; }
    if ((mtRes.data || []).length) { refuse('a call is already booked'); continue; }
    if (conv) {
      const [state, supp, said] = await Promise.all([
        loadState(admin, ws, conv.id),
        admin.from('relay_suppressions').select('id').eq('workspace_id', ws).in('phone_e164', [conv.phone_e164, e164]).limit(1),
        admin.from('relay_messages').select('body').eq('conversation_id', conv.id).eq('direction', 'in').not('body', 'is', null).order('created_at', { ascending: false }).limit(40),
      ]);
      if ((supp.data || []).length) { refuse('said STOP'); continue; }
      if (state.noChase || ((said.data || []) as { body: string }[]).some((m) => NO_CHASE_RE.test(m.body || ''))) { refuse('said no / not now'); continue; }
    }
    const { error } = await durable.from('ai_calls').insert({
      workspace_id: ws, lead_id: a.leadId, name: lead.full_name || a.name, phone_e164: e164, attempt: 1, status: 'queued', due_at: new Date(now).toISOString(), created_by: null,
    });
    if (error) { refuse('already waiting for a call'); continue; }
    left--;
    out.done.push({ at: new Date(now).toISOString(), from: a.from, to: 'riya', leadId: a.leadId, conv: conv?.id || a.conv, name: lead.full_name || a.name, why: a.why });
  }
  return out;
}
