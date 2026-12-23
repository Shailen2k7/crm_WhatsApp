// =============================================================================
// WHO HARRIET ASKS (Shailen, 23 Dec 2026): only people whose eligibility nobody knows.
// -----------------------------------------------------------------------------
// Cold or Not responding, no CV, and no verdict or only "others". People the ad form
// marked eligible are left out: they get the offers instead (lib/agents/offers.ts).
// Used by Harriet (lib/ai/engine.ts) and by Oliver (lib/planner/act.ts), who leaves
// these people to her, so the quick questions have one sender and one daily limit.
// =============================================================================
export const QUALIFY_MIN_AGE_MS = 10 * 86_400_000;
export const QUALIFY_MAX_AGE_MS = 150 * 86_400_000;
/** The day's messages go one at a time, never closer than this. */
export const QUALIFY_GAP_MS = 24 * 60_000;

export type HarrietLead = { eligibility: string | null; visa_type: string | null; tags: string[] | null; stage: string | null };

export function harrietAsks(l: HarrietLead): boolean {
  return (!l.eligibility || l.eligibility === 'others') && ['cold', 'not_responding'].includes(l.stage || '')
    && !/ifv|innovator/i.test(l.visa_type || '')
    && !(l.tags || []).some((t) => t === 'australia' || /linked\s*-?\s*in/i.test(t || ''));
}
