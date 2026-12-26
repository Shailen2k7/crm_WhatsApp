// =============================================================================
// FEES, IN FULL AND IN RUPEES (Shailen, 26 Dec 2026).
// -----------------------------------------------------------------------------
// "Agent need to tell the fee in INR also, not only in GBP, and give complete fee
// details in stages with the work that we will do in it."
//
// The Assistant never types a fee breakdown or converts money itself. It writes a
// short token ({{GTV_FEES}}) and this file puts the whole message in its place,
// with today's rupee amounts. Any other £ or AUD amount it writes gets its rupee
// amount added here too. The sums are done in code, so they are always right.
//
// Rupees go to Indian numbers, and to anyone who writes about rupees.
// The rate: fetched once a day, kept in relay_settings "fx_inr". If it cannot be
// fetched, the last known rate is used.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';

export interface Rates { GBP: number; AUD: number; day: string }
export const FX_KEY = 'fx_inr';
const FALLBACK: Rates = { GBP: 118.8, AUD: 60.5, day: '' };
const sane = (r: Partial<Rates> | null | undefined): r is Rates => !!r && Number(r.GBP) > 80 && Number(r.GBP) < 200 && Number(r.AUD) > 35 && Number(r.AUD) < 110;
const istDay = (now: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(now));

/** Today's rates. Never throws and never holds a reply up for long. */
export async function loadRates(admin: SupabaseClient, durable: SupabaseClient, ws: string, now: number, fetcher: typeof fetch = fetch): Promise<Rates> {
  let kept: Rates = FALLBACK;
  try {
    const { data } = await admin.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', FX_KEY).maybeSingle();
    const saved = JSON.parse((data as { value: string } | null)?.value || 'null') as Rates | null;
    if (sane(saved)) kept = saved;
  } catch { /* the last known rate is good enough */ }
  const today = istDay(now);
  if (kept.day === today) return kept;
  let next: Rates = { ...kept, day: today };
  try {
    const res = await fetcher('https://open.er-api.com/v6/latest/GBP', { signal: AbortSignal.timeout(2_500) });
    const j = (await res.json()) as { rates?: { INR?: number; AUD?: number } };
    const got = { GBP: Number(j.rates?.INR), AUD: Number(j.rates?.INR) / Number(j.rates?.AUD), day: today };
    if (sane(got)) next = got;
  } catch { /* tomorrow again */ }
  await durable.from('relay_settings').upsert(
    { workspace_id: ws, key: FX_KEY, value: JSON.stringify(next), updated_at: new Date(now).toISOString() }, { onConflict: 'workspace_id,key' },
  ).then(() => undefined, () => undefined);
  return next;
}

/** "₹3,56,000": to the nearest thousand, or hundred when small. */
export function rupees(amount: number, currency: 'GBP' | 'AUD', r: Rates): string {
  const v = amount * r[currency];
  const step = v >= 10_000 ? 1000 : 100;
  return `₹${(Math.max(step, Math.round(v / step) * step)).toLocaleString('en-IN')}`;
}

/** Every rupee amount in the text matches one of our fees, or a £ or AUD amount beside it, at today's rate. */
function rupeesAreRight(text: string, r: Rates): boolean {
  const known = Object.values(FEE_MESSAGES).flatMap((t) => [...t.matchAll(/\{([£A])(\d+)\}/g)].map((x) => Number(x[2]) * (x[1] === '£' ? r.GBP : r.AUD)));
  const beside = [...text.matchAll(MONEY_RE)].map((x) => Number(x[2].replace(/,/g, '')) * (x[1] === '£' ? r.GBP : r.AUD));
  const near = beside.length ? beside : known;
  return [...text.matchAll(/₹\s?([\d,]*\d(?:\.\d+)?)(\s?(?:lakhs?|lacs?)\b)?/gi)].every((x) => {
    const v = Number(x[1].replace(/,/g, '')) * (x[2] ? 100_000 : 1);
    return near.some((k) => Math.abs(k - v) <= Math.max(600, k * 0.02));
  });
}
const MONEY_RE = /(£|\bAUD\s?|\bA\$)\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(?![\d,]*\d)(?:\s?(?:k)\b)?/g;
/** Adds "(about ₹…)" after the first mention of each £ or AUD amount. A message that already shows rupees is left alone. */
export function withRupees(text: string, r: Rates): string {
  if (/₹/.test(text)) {
    if (rupeesAreRight(text, r)) return text;
    // A wrong sum never goes out: the written rupees are taken away and worked out again below.
    text = text.replace(/,?\s*\(?(?:(?:which is|that is|that's|or|i\.e\.)\s+)?(?:about|around|roughly|approx(?:imately|\.)?)?\s*₹\s?[\d,.]*\d(?:\s?(?:lakhs?|lacs?|k)\b)?\)?/gi, '');
  }
  const seen = new Set<string>();
  return text.replace(MONEY_RE, (all, sign: string, whole: string, dec: string | undefined) => {
    const cur = sign === '£' ? 'GBP' : 'AUD';
    const n = Number(`${whole.replace(/,/g, '')}${dec || ''}`) * (/k$/i.test(all) ? 1000 : 1);
    if (!(n > 0) || seen.has(`${cur}${n}`)) return all;
    seen.add(`${cur}${n}`);
    return `${all} (about ${rupees(n, cur, r)})`;
  });
}

/** Whether this customer is told rupees: an Indian number, or they wrote about rupees. */
export const wantsRupees = (phoneE164: string, theirs: (string | null | undefined)[]): boolean =>
  phoneE164.startsWith('+91') || theirs.some((b) => /₹|\binr\b|\brs\.?\s?\d|\brupees?\b|\blakhs?\b/i.test((b || '').replace(/[^\n]*(professional fee|govt fee)[^\n]*/gi, '')));

// ---- the full fee messages ---------------------------------------------------
// Facts as in the playbook and lib/aus/facts.ts. {£500} and {A1500} become the amount with its rupees.

const GTV_STAGES = (p: [string, string, string, string]) => `1. Kickstart, weeks 1 to 2${p[0]}
Eligibility assessment, choosing the right endorsing body and your personalised roadmap

2. Profile Building Phase 1, weeks 3 to 6${p[1]}
UK-style CV, LinkedIn profile, personal statement and your first evidence

3. Profile Building Phase 2, weeks 7 to 10${p[2]}
Recommendation letters, PR coordination and your full evidence portfolio mapped to the criteria

4. Endorsement Submission, weeks 11 to 12${p[3]}
Final review against every criterion and submission of your application`;

const GTV_GOVT = `Government fees, paid directly to the Home Office:
Endorsement {£561}, when we submit
Visa {£205}, after endorsement
Health surcharge {£1035} a year, after endorsement

Only if your case needs media coverage or publications, a PR cost of {£500} may apply, agreed with you first.`;

export const FEE_MESSAGES = {
  GTV_FEES: `Our professional fee is a fixed {£3000}, paid in 4 stages as the work moves on, never all upfront:

${GTV_STAGES([': {£500}', ': {£1000}', ': {£1000}', ': {£500}'])}

${GTV_GOVT}

In total for one person, our fee included: {£6871} for a 3-year visa or {£8941} for 5 years.`,
  GTV_FEES_OFFER: `With our New Year offer your professional fee is {£2000} instead of £3,000, until 31 December. It is paid in parts as the work moves on, never all upfront. What we do in each stage:

${GTV_STAGES(['', '', '', ''])}

${GTV_GOVT}

In total for one person, our fee included: {£5871} for a 3-year visa or {£7941} for 5 years. Shailen confirms the amount of each part on your call.`,
  GTV_FEES_5050: `Our professional fee is {£3000}: {£1500} before endorsement and the other £1,500 only after your endorsement is granted. What we do in each stage:

${GTV_STAGES(['', '', '', ''])}

${GTV_GOVT}

Shailen confirms the exact payment dates on your call.`,
  IFV_FEES: `Our professional fee is a fixed {£3000}, paid in 4 stages as the work moves on, never all upfront:

1. Kickstart: {£500}
Founder eligibility check and your business idea, developed and validated

2. Business plan stage: {£1000}
Business plan and pitch deck

3. Documents stage: {£1000}, when all documents are delivered
Complete endorsement documents, ready for the endorsing body

4. Endorsement submission: {£500}
Final review, submission of your application and guidance through the visa stage

Government fees, paid directly:
Endorsement {£1000}
Visa {£1357} per person
Health surcharge {£1035} a year per person
Contact point meetings, only if the endorsing body charges for them: {£500} each, at most 2

In total for one person for 3 years, our fee included: {£8462}, without contact point meetings.`,
  AUS_FEES: `Our professional fee is {A4000}, paid in 3 phases, never all upfront:

Phase 1: {A1500}, at the start
Eligibility and points assessment, occupation selection, profile evaluation and documents review

Phase 2: {A2000}
Skills assessment guidance, Expression of Interest, state nomination for the 190 and your application documents

Phase 3: {A500}
Invitation stage, final checklist and visa lodgement support

Government and other costs, paid separately:
Visa charge about {A6135} for you, {A3070} for each adult family member and {A1540} for each child
Plus the skills assessment, English test, medicals and police certificates`,
  AUS_FEES_858: `Our professional fee is {A4000}, paid in 3 phases:

Phase 1: {A1500}, at the start
Profile assessment and strategy

Phase 2: {A2000}
Evidence, nominator coordination, Form 1000 and evidence for the Expression of Interest

Phase 3: {A500}
Preparing and submitting the Expression of Interest

The full fee is paid before the Expression of Interest is submitted. Help with the visa application after an invitation is agreed separately.

Government costs, paid separately:
Visa charge about {A6235} for you, {A3120} for each adult family member and {A1560} for each child
Plus medicals and police certificates`,
} as const;
export type FeeToken = keyof typeof FEE_MESSAGES;
export const FEE_TOKEN_RE = /\{\{\s*([A-Z0-9_]*FEES[A-Z0-9_]*)\s*\}\}/;
const LINK_GTV = 'More details and a cost calculator: https://gtv.migrizo.com/';

/** The full message for a token, or null when there is no such token. */
export function feeMessage(token: string, r: Rates | null, now = Date.now()): string | null {
  // The New Year price ends with 31 December 2026 (IST).
  const t = FEE_MESSAGES[(token === 'GTV_FEES_OFFER' && now >= Date.parse('2027-01-01T00:00:00+05:30') ? 'GTV_FEES' : token) as FeeToken];
  if (!t) return null;
  const seen = new Set<string>();
  const body = t.replace(/\{([£A])(\d+)\}/g, (_, c: string, n: string) => {
    const cur = c === '£' ? 'GBP' : 'AUD';
    const shown = `${c === '£' ? '£' : 'AUD '}${Number(n).toLocaleString('en-GB')}`;
    if (!r) return shown;
    const again = seen.has(c + n);
    seen.add(c + n);
    // In the stage list every amount shows its rupees; elsewhere once is enough.
    return again && !/^(500|1000)$/.test(n) ? shown : `${shown} (about ${rupees(Number(n), cur, r)})`;
  });
  return [body, token.startsWith('GTV') ? LINK_GTV : '', r ? "Rupee amounts are at today's rate and can change a little." : ''].filter(Boolean).join('\n\n');
}
/** Recognises a full fee message already in the chat. */
export const FULL_FEE_RE = /What we do in each stage:|paid in 4 stages as the work moves on|paid in 3 phases[,:]/;
