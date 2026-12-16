// =============================================================================
// WHAT SHAILEN TAUGHT THE ASSISTANT (16 Dec 2026).
// -----------------------------------------------------------------------------
// When the Assistant hands a chat to the team, Shailen can answer it once from
// the Team page ("Answer and teach"). The situation (the Assistant's own words
// for why it stopped) and his answer are kept here and shown to the Assistant
// on every chat, so the next similar case is answered without handing over.
// Stored in relay_settings key "ai_learned". He can delete any of them.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';

export const LEARNED_KEY = 'ai_learned';
export interface Learned { id: string; at: string; name: string; situation: string; answer: string }
const KEEP = 80;

export async function loadLearned(admin: SupabaseClient, ws: string): Promise<Learned[]> {
  const { data } = await admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', LEARNED_KEY).maybeSingle();
  try { const v = JSON.parse((data as { value: string } | null)?.value || '[]'); return Array.isArray(v) ? (v as Learned[]) : []; } catch { return []; }
}
export async function saveLearned(admin: SupabaseClient, ws: string, list: Learned[]): Promise<void> {
  const { error } = await admin.from('relay_settings').upsert(
    { workspace_id: ws, key: LEARNED_KEY, value: JSON.stringify(list.slice(-KEEP)), updated_at: new Date().toISOString() },
    { onConflict: 'workspace_id,key' },
  );
  if (error) throw new Error(`learned: ${error.message}`);
}

/** The block the Assistant reads (after its playbook). Empty when nothing was taught yet. */
export function learnedBlock(list: Learned[]): string {
  if (!list.length) return '';
  return [
    '# Shailen\'s answers to situations you handed over before',
    'Each item is a real case you could not handle, and how Shailen answered it. When a new chat is the same kind of situation, handle it yourself the same way: adapt the answer to the new person (their name, details and language), follow it in spirit, and do NOT hand over. Your playbook still wins on facts, prices and safety; if an answer here conflicts with the playbook, follow the newer one (the date is shown). If the new case is only loosely similar, use judgement or hand over as before.',
    ...list.map((l, i) => `${i + 1}. (${l.at.slice(0, 10)}) Situation: ${l.situation}\n   Shailen's answer: ${l.answer}`),
  ].join('\n');
}
