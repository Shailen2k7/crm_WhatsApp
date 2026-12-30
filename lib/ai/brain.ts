// =============================================================================
// THE DECISION — one chat in, one next step out.
// -----------------------------------------------------------------------------
// buildPrompt() turns a chat into what Claude reads. think() asks Claude.
// checkDecision() is the gate between what Claude said and what is allowed to
// happen: anything outside the rules becomes "hand to a human" instead of a
// message. The engine only ever acts on a checked decision.
// =============================================================================
import { SAVER_MODEL, SAVER_QUICK } from './cost';
import { isManualLead } from '@/lib/manual-leads';
import { readableBody } from '@/lib/readable';
import { CLIENT_LEAD_STAGES } from '@/lib/clients';
import { FEE_TOKEN_RE, FULL_FEE_RE, feeMessage, wantsRupees, withRupees, type Rates } from './fees';
import Anthropic from '@anthropic-ai/sdk';
import { ALLOWED_LINK_HOSTS, PLAYBOOK } from './playbook';
import type { MeetingLite, SlotList } from './booking';
import { describeSlot, matchSlot } from './booking';
import type { AiState } from './store';
import { AUS_ROUTE_LABEL, isAusRoute, type AusRoute } from '@/lib/aus/facts';

export const AI_MODEL = 'claude-opus-5-5';

export interface ChatMessage {
  id: string;
  direction: 'in' | 'out';
  body: string | null;
  created_at: string;
  template_name: string | null;
  template_values: { ai?: boolean } | null;
  sent_by: string | null;
  is_internal: boolean | null;
  status: string | null;
  media_type: string | null;
  media_name: string | null;
  media_mime: string | null;
  media_path: string | null;
  media_size: number | null;
  media_url?: string | null;
}

export interface LeadFacts {
  id: string; full_name: string | null; stage: string | null; visa_type: string | null;
  eligibility: string | null; email: string | null; source: string | null;
  /** Who rated them; "rule" and "derived" only copy the ad form. */
  eligibility_source?: string | null;
  tags?: string[] | null;
  /** Set when the team added them by hand (lib/manual-leads.ts). */
  created_by?: string | null;
  /** What the CRM has of their profile: 'cv', 'linkedin' or 'both', and a stored file. */
  profile_received?: string | null; cv_path?: string | null;
}

export interface ChatFile {
  /** Read on an earlier reply and already assessed: only a shorter text comes along, or none (26 Dec 2026, cost). */
  seen?: boolean;
  /** Our own copy did not load just now. Never the customer's fault: they are not asked to send it again (29 Dec 2026). */
  lost?: boolean; at?: string;
  name: string; text?: string; pdfBase64?: string; imageBase64?: string; mime?: string }

export interface ChatContext {
  now: number;
  phoneE164: string;
  lead: LeadFacts | null;
  state: AiState;
  /** Oldest first, internal notes already removed. */
  messages: ChatMessage[];
  files: ChatFile[];
  slots: SlotList;
  meetings: MeetingLite[];
  /** From an Australia ad campaign: the playbook's Australia section, never a verdict. */
  australia?: boolean;
  /** Shailen's answers to earlier hand-overs (lib/ai/learned.ts), already rendered. */
  learned?: string;
  /** Someone on the team (or an automated message) wrote after the customer's last message: only the call is checked. */
  callCheck?: boolean;
  /** Today's Claude money is nearly used: only the last 30 messages are read (lib/ai/cost.ts). */
  lean?: boolean;
  /** Today's rupee rates (lib/ai/fees.ts). Without them amounts stay in £ and AUD. */
  rates?: Rates | null;
}

/** A clock time ("2:45", "4 pm", "at 6"): they have said when they can talk. */
export const CLOCK_RE = /\b(\d{1,2}\s*[:.]\s*\d{2}(?!\d)|\d{1,2}\s*(am|pm|a\.m|p\.m|o'?\s?clock|baje)\b|(at|around|by|after|before)\s+\d{1,2}(?![\d%/-]))/i;
const DURATION_RE = /\b(at|around|by|after|before)\s+\d+\s*\+?\s*(years?|yrs?|months?|weeks?|days?|lakhs?|points?|bands?|each)\b/gi;
/** They named a clock time. "Test taken before 7 years" is not one (jaydev, 23 Dec 2026). */
export const givesClockTime = (text: string | null | undefined): boolean => CLOCK_RE.test((text || '').replace(DURATION_RE, ' '));
/** Any sign that a call time is being arranged. Only decides whether the chat is worth reading. */
export const TIME_HINT_RE = new RegExp(`${CLOCK_RE.source}|\\b(today|tomorrow|tmrw|tmr|tonight|morning|afternoon|evening|weekend|any\\s?time|kal|aaj|(mon|tues|wednes|thurs|fri|satur|sun)day)\\b`, 'i');

/** The Meta form text of the Australia campaign ("Our professional fee for Australian PR is …"). */
const AUSTRALIA_FORM_RE = /australian\s+pr\b/i;

/** An Australia lead: tagged by the CRM, or their ad-form message is the Australian PR form. */
/** They got our Australia 189/190 message (lib/agents/offers.ts): what they answer is about Australia. */
export const gotAusOpen = (messages: Partial<Pick<ChatMessage, 'direction' | 'template_name' | 'status'>>[]): boolean =>
  messages.some((m) => m.direction === 'out' && m.template_name === 'aus_open1' && m.status !== 'failed');
/** We offered Australian PR to someone who came for the UK (30 Dec 2026): the fixed message, or James's own line for a relative. */
export const AUS_OFFER_RE = /\bmay (also )?(suit|fit) Australian permanent residency/i;
/** They answered that offer, or asked about Australia after we mentioned it: from here it is an Australia chat. */
export function answeredAusOffer(messages: (Pick<ChatMessage, 'direction' | 'body' | 'template_values'> & Partial<Pick<ChatMessage, 'status'>>)[]): boolean {
  let offered = false, named = false;
  for (const m of messages) {
    if (m.direction === 'out') {
      if (m.status === 'failed') continue;
      if (AUS_OFFER_RE.test(m.body || '')) offered = true;
      if (/australian (permanent residency|pr)\b/i.test(m.body || '')) named = true;
    } else if (offered || (named && /austral|\bpr\b/i.test(m.body || ''))) return true;
  }
  return false;
}
/** We asked, in our own words, whether they want the Innovator Founder Visa instead (30 Dec 2026): from there it is a UK chat. */
const IFV_ASK_RE = /\bfits the UK Innovator Founder Visa better than Global Talent\b/i;
export function isAustraliaChat(lead: Pick<LeadFacts, 'tags'> | null, messages: (Pick<ChatMessage, 'direction' | 'body' | 'template_values'> & Partial<Pick<ChatMessage, 'template_name' | 'status'>>)[]): boolean {
  if (messages.some((m) => m.direction === 'out' && m.status !== 'failed' && IFV_ASK_RE.test(m.body || ''))) return false;
  if ((lead?.tags || []).includes('australia')) return true;
  if (gotAusOpen(messages) || answeredAusOffer(messages)) return true;
  return messages.some((m) => m.direction === 'in' && AUSTRALIA_FORM_RE.test(m.body || ''));
}

export type DecisionAction = 'reply' | 'verdict' | 'book' | 'handoff' | 'wait';
export type DecisionVerdict = 'none' | 'gtv_eligible' | 'gtv_highly_eligible' | 'not_eligible_offer_ifv' | 'not_eligible'
  | 'not_eligible_offer_aus' | 'doctor_plab' | 'dentist_ore' | 'ifv_eligible' | 'job_seeker';
/** The Qualifier's "3 quick questions" templates (16 Dec 2026): a short answer to them counts as a profile. */
export const QUALIFY_TEMPLATES = ['qq1'];
/** The last quick-questions message, and whether they answered it. */
export function quickAnswer(messages: Pick<ChatMessage, 'direction' | 'body' | 'template_name' | 'created_at'>[]): { askedAt: string | null; answered: boolean } {
  let at = -1;
  messages.forEach((m, i) => { if (m.direction === 'out' && QUALIFY_TEMPLATES.includes(m.template_name || '')) at = i; });
  if (at < 0) return { askedAt: null, answered: false };
  return { askedAt: messages[at].created_at, answered: messages.slice(at + 1).some((m) => m.direction === 'in' && (m.body || '').trim().length >= 8) };
}
/** Verdicts that need no CV: a doctor or dentist saying so is enough. */
const NO_CV_VERDICTS: DecisionVerdict[] = ['doctor_plab', 'dentist_ore'];
export interface Decision {
  action: DecisionAction;
  messages: string[];
  verdict: DecisionVerdict;
  slot: string;
  email: string;
  handoff_reason: string;
  /** They said the fee is too high, not interested, not now…: never chase them for a call again. */
  stop_chasing: boolean;
  /** Something a person must do, sent to Shailen's phone while the assistant still replies (14 Dec 2026). */
  alert?: string;
  note: string;
  /** The verdict or assessment is for someone they asked for ("wife", "husband"…), not for them. */
  other_person?: string;
  /** Australia leads only (21 Dec 2026): James's route assessment, the guide image to send, and why. */
  aus?: { route: AusRoute | 'none'; guide: 'none' | '189_190' | '190' | '858'; reason: string };
}

const DECISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'messages', 'verdict', 'slot', 'email', 'handoff_reason', 'stop_chasing', 'alert', 'other_person', 'note'],
  properties: {
    action: { type: 'string', enum: ['reply', 'verdict', 'book', 'handoff', 'wait'] },
    messages: { type: 'array', items: { type: 'string' } },
    verdict: { type: 'string', enum: ['none', 'gtv_eligible', 'gtv_highly_eligible', 'not_eligible_offer_ifv', 'not_eligible_offer_aus', 'not_eligible', 'doctor_plab', 'dentist_ore', 'ifv_eligible', 'job_seeker'] },
    slot: { type: 'string' },
    email: { type: 'string' },
    handoff_reason: { type: 'string' },
    stop_chasing: { type: 'boolean' },
    alert: { type: 'string' },
    other_person: { type: 'string' },
    note: { type: 'string' },
  },
} as const;

/** The same answer plus three Australia fields: used only when the chat is an Australia lead, so GTV and IFV chats are untouched. */
const AUS_DECISION_SCHEMA = {
  ...DECISION_SCHEMA,
  required: [...DECISION_SCHEMA.required, 'aus_route', 'aus_guide', 'aus_reason'],
  properties: {
    ...DECISION_SCHEMA.properties,
    aus_route: { type: 'string', enum: ['none', '189_190', '190', '858', 'gap', 'not_fit'] },
    aus_guide: { type: 'string', enum: ['none', '189_190', '190', '858'] },
    aus_reason: { type: 'string' },
  },
};

/** The three Australia fields of an answer, cleaned. */
function ausOf(raw: unknown): NonNullable<Decision['aus']> {
  const o = (raw || {}) as Record<string, unknown>;
  const route = isAusRoute(o.aus_route) ? o.aus_route : 'none';
  const guide = ['189_190', '190', '858'].includes(String(o.aus_guide)) ? (o.aus_guide as '189_190' | '190' | '858') : 'none';
  return { route, guide, reason: typeof o.aus_reason === 'string' ? o.aus_reason.trim().slice(0, 300) : '' };
}

// ---- have we got anything about them? (Shailen, 26 Dec 2026) ---------------------
/** A LinkedIn profile, in any of the forms people paste it. */
export const LINKEDIN_LINK_RE = /linkedin\.com\/(in|pub|mwlite|profile|comm|share|feed)\b|lnkd\.in\//i;
const ASKED_RE = /\b(cv|resume|résumé|linked\s?in)\b/i, ASKING_RE = /\b(shar(e|ing)|send(ing)?|provide|attach|need(ed)?|drop)\b/i;
/** One of our messages that asks for their CV or LinkedIn. */
export const isProfileAsk = (m: Pick<ChatMessage, 'direction' | 'body' | 'status'>): boolean =>
  m.direction === 'out' && m.status !== 'failed' && ASKED_RE.test(m.body || '') && ASKING_RE.test(m.body || '');
/** have: a CV or LinkedIn is on file or in the chat. known: they were assessed already, from what they typed. */
export function profileState(ctx: Pick<ChatContext, 'lead' | 'state' | 'messages'>): { have: boolean; known: boolean; photo: boolean; askedAt: string | null } {
  const { lead, messages, state } = ctx;
  const known = ['eligible', 'highly_eligible', 'not_eligible'].includes(lead?.eligibility || '') || !!state.verdict || !!state.ausRoute || !!verdictInThread(messages);
  // Many send their CV or LinkedIn as a photo. Once assessed after one, we have it.
  const photo = messages.some((m) => m.direction === 'in' && m.media_type === 'image');
  const have = !!lead?.profile_received || !!lead?.cv_path || (photo && known)
    || messages.some((m) => m.direction === 'in' && (m.media_type === 'document' || LINKEDIN_LINK_RE.test(m.body || '')));
  return { have, known, photo, askedAt: [...messages].reverse().find(isProfileAsk)?.created_at ?? null };
}
/** Asked this recently: a reply is not made to ask again. */
const ASK_AGAIN_MS = 6 * 3_600_000;

const IST = 'Asia/Kolkata';
const stamp = (iso: string) => new Intl.DateTimeFormat('en-GB', {
  timeZone: IST, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true,
}).format(new Date(iso));

/** True for a message the assistant itself wrote (as opposed to a human teammate). */
export const isAiMessage = (m: Pick<ChatMessage, 'template_values'>) => m.template_values?.ai === true;

/** The verdict already visible in the thread, whoever gave it. */
export function verdictInThread(messages: ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.direction !== 'out' || !m.body) continue;
    const b = m.body.toLowerCase();
    if (/assessed as eligible for the uk global talent/.test(b)) return 'eligible for the Global Talent Visa';
    if (/route to work as a doctor in the uk is plab/.test(b)) return 'a doctor: not counted for GTV, the PLAB route was shared';
    if (/route to work as a dentist in the uk is the overseas registration exam/.test(b)) return 'a dentist: not counted for GTV, the ORE route was shared';
    if (/not eligible for the uk global talent|profile is not eligible/.test(b)) {
      return /innovator founder/.test(b) ? 'not eligible for the Global Talent Visa (Innovator Founder Visa offered)'
        : 'not eligible for the Global Talent Visa (not from tech, no other route offered)';
    }
    if (/do not arrange jobs or work permits\.\s+unfortunately|australian routes we handle, and we do not arrange jobs/.test(b)) return 'job seeker: politely closed, nothing to offer';
    if (/eligible to explore the uk innovator founder/.test(b)) return 'eligible to explore the Innovator Founder Visa';
    if (IFV_ASK_RE.test(b)) return 'not eligible for the Global Talent Visa (Innovator Founder Visa offered)';
    if (/not the right fit for the uk global talent visa/.test(b) && AUS_OFFER_RE.test(b)) return 'not eligible for the Global Talent Visa (Australian PR offered)';
  }
  return null;
}

/** Creative work, which Migrizo takes for GTV: worth a second look even after a "not from tech" answer. */
const ARTS_RE = /\b(film\w*|cinema\w*|musician|singer|music (producer|composer|director)|actor|actress|photograph\w*|fashion|theatre|dancer|choreograph\w*|painter|sculpt\w*|artist|screenwriter|novelist|video editor)\b/i;
/** A message that offers, arranges or asks a time for a call. */
export const CALL_OFFER_RE = /\bcalls?\b|\b(what|which) (day|time|date|slot)\b|\bshall i book\b|\bconsultation\b|\b(can|shall|let'?s|let us) (we )?connect\b|\b(speak|talk|connect|meet)(ing)? with shailen\b|\bshailen (will|would|can) (personally )?(review|go through|check|look)/i;
/** The close for someone who keeps asking after a not-eligible answer. Sent once. */
export const NO_ROUTE_CLOSE = 'Your profile does not fit the routes we handle right now, so we cannot take it forward. Wishing you all the best.';

/**
 * NO CALL FOR SOMEONE TOLD "NOT ELIGIBLE" WITH NO OTHER ROUTE (Shailen, 28 Dec 2026: James said
 * not eligible, the customer insisted, and James booked them with Shailen). Checked in code, by
 * James before every reply and booking, and by Charlotte on every call in the calendar.
 * A person can always overrule it: the team rates them eligible, moves them to Hot, adds them by
 * hand, types about a call in the chat, or Shailen has spoken with them. Australia, the Innovator
 * Founder Visa and creative work are routes of their own.
 */
export function noCallAllowed(a: {
  lead: Pick<LeadFacts, 'stage' | 'eligibility' | 'visa_type' | 'tags' | 'created_by'> | null;
  state: Pick<AiState, 'verdict' | 'verdictAt' | 'others' | 'ausRoute'>;
  messages: Pick<ChatMessage, 'direction' | 'body' | 'created_at' | 'template_name' | 'template_values' | 'sent_by' | 'status'>[];
  held: boolean; australia?: boolean;
}): boolean {
  const { lead, state, messages } = a;
  if (a.held || a.australia || state.ausRoute || isManualLead(lead)) return false;
  if (['eligible', 'highly_eligible'].includes(lead?.eligibility || '') || /ifv|innovator/i.test(lead?.visa_type || '')) return false;
  if ((lead?.tags || []).includes('australia') || ['hot', ...CLIENT_LEAD_STAGES].includes((lead?.stage || '').toLowerCase())) return false;
  const others = Object.values(state.others || {});
  if (others.some((o) => ['gtv', 'gtv_high', 'ifv'].includes(o.verdict))) return false;                  // the call is for that person
  const told = [...messages].reverse().find((m) => m.direction === 'out' && /your current profile is not eligible for the uk global talent|your profile does not fit the routes we handle right now/i.test(m.body || '') && !/innovator founder/i.test(m.body || ''));
  const own = state.verdict === 'not_plain' || (!!told && !state.verdict);
  const relative = !state.verdict && !told && others.length > 0 && others.every((o) => o.verdict === 'not_plain') && lead?.eligibility === 'not_eligible';
  if (!own && !relative) return false;
  const latest = verdictInThread(messages as ChatMessage[]);
  if (own && latest && !/^not eligible.*not from tech/.test(latest)) return false;                        // a later message changed it
  const since = Date.parse(told?.created_at || state.verdictAt || others.map((o) => o.at).sort().pop() || '') || 0;
  const after = messages.filter((m) => Date.parse(m.created_at) > since && m.status !== 'failed');
  return !after.some((m) => (m.direction === 'in'
    ? ARTS_RE.test(m.body || '')
    : (!!m.sent_by && /austral/i.test(m.body || '')) || (!!m.sent_by && !isAiMessage(m) && !m.template_name && CALL_OFFER_RE.test(m.body || ''))));
}

/** A teammate typed about a call, or that they fit, after `since`: a person has decided. */
const teamTypedAfter = (messages: ChatMessage[], since: number, re: RegExp): boolean => messages.some((m) =>
  m.direction === 'out' && !!m.sent_by && !isAiMessage(m) && !m.template_name && m.status !== 'failed' && Date.parse(m.created_at) > since && re.test(m.body || ''));
/** "Shailen will review your profile personally": the CV was read, and a call is the right next step. */
const REVIEW_OFFER_RE = /\b(review|go(ing)? through|look (at|through|into)|check)\b[^.?!]{0,60}\b(profile|work|cv|portfolio|case|background|experience|it)\b/i;
/** A role with years or studies, typed in one message: enough to judge from. */
const typedSummary = (m: Pick<ChatMessage, 'direction' | 'body'>): boolean => m.direction === 'in' && !/filled (in|out) your form/i.test(m.body || '')
  && /\b\d+\s*\+?\s*(years?|yrs?)\b/i.test(m.body || '') && WORK_RE.test((m.body || '').replace(/\b\d+\s*\+?\s*(years?|yrs?)\b|\bexperience\b/gi, ''));
/**
 * NO CHECK, NO CALL (Shailen, 30 Dec 2026: a customer sent the CV and "11.30" in the same minute;
 * James booked the time and never judged the CV, which did not fit). True while a CV we can read has
 * had no verdict, no team rating and no "Shailen will review it" answer.
 */
export function cvNotJudged(ctx: Pick<ChatContext, 'lead' | 'state' | 'messages' | 'files' | 'meetings' | 'australia'>): boolean {
  const { lead, state, messages } = ctx;
  if (ctx.australia || state.ausRoute || isManualLead(lead) || ctx.meetings.some((m) => m.status === 'completed')) return false;
  if (state.verdict || Object.keys(state.others || {}).length || verdictInThread(messages)) return false;
  if (['hot', ...CLIENT_LEAD_STAGES].includes((lead?.stage || '').toLowerCase())) return false;
  if (['eligible', 'highly_eligible', 'not_eligible'].includes(lead?.eligibility || '') && !['rule', 'derived'].includes(lead?.eligibility_source || '')) return false;
  const readable = ctx.files.some((f) => f.pdfBase64 || (f.text && f.text.length > 200));
  // Their CV, or a typed summary ("Data engineer, 7 years, B.Tech") when that is all we have.
  const cv = messages.filter((m) => m.direction === 'in' && (readable ? m.media_type === 'document' : typedSummary(m)));
  if (!cv.length) return false;
  const since = Date.parse(cv[0].created_at);
  return !teamTypedAfter(messages, since, /./)
    && !messages.some((m) => isAiMessage(m) && m.status !== 'failed' && Date.parse(m.created_at) > since && REVIEW_OFFER_RE.test(m.body || '') && CALL_OFFER_RE.test(m.body || ''));
}
/** They typed something about their work: role, years or studies. */
export const WORK_RE = /\b(\d+\s*\+?\s*(years?|yrs?)|experience|i('?m| am) an?\b|(work(ing)?|employed) (as|in|at|with|for)|engineer|developer|programmer|manager|architect|analyst|consultant|scientist|researcher|professor|lecturer|teacher|doctor|nurse|pharmacist|dentist|physio\w*|designer|artist|film\w*|musician|founder|director|head of|cto|ceo|electrician|plumber|carpenter|accountant|b\.?\s?tech|m\.?\s?tech|b\.e\b|mba|mca|bca|ph\.?d|m\.?sc|b\.?sc|degree)\b/i;
const typedWork = (messages: ChatMessage[]): boolean => {
  const said = messages.filter((m) => m.direction === 'in' && !/filled (in|out) your form/i.test(m.body || '')).map((m) => m.body || '').join(' ');
  return said.length > 25 && WORK_RE.test(said);
};
/**
 * NO PROFILE, NO CALL (Shailen, 30 Dec 2026): no CV we can read, no photo of one, nothing typed about
 * their work and no verdict. A LinkedIn link alone does not count: it cannot be opened here.
 */
export function noProfileYet(ctx: Pick<ChatContext, 'lead' | 'state' | 'messages' | 'files' | 'meetings' | 'australia'>): boolean {
  const { lead, state, messages } = ctx;
  if (isManualLead(lead) || ctx.meetings.some((m) => ['completed', 'upcoming'].includes(m.status))) return false;
  if (state.verdict || state.ausRoute || Object.keys(state.others || {}).length || verdictInThread(messages)) return false;
  if (['hot', ...CLIENT_LEAD_STAGES].includes((lead?.stage || '').toLowerCase())) return false;
  if (['eligible', 'highly_eligible', 'not_eligible'].includes(lead?.eligibility || '') && !['rule', 'derived'].includes(lead?.eligibility_source || '')) return false;
  if (ctx.files.some((f) => f.seen || f.lost || f.pdfBase64 || f.imageBase64 || (f.text && f.text.length > 200))) return false;
  if (messages.some((m) => m.direction === 'in' && (m.media_type === 'document' || m.media_type === 'image'))) return false;
  return !typedWork(messages) && !quickAnswer(messages).answered && !teamTypedAfter(messages, 0, CALL_OFFER_RE);
}
/** Names a time, or asks for one. */
const ASKS_TIME_RE = /\b(what|which) (day|time|date|slot|one)\b|\bshall i book\b|\b\d{1,2}(:\d{2})?\s?(am|pm)\b/i;
/** Australia: booked only once their route was checked and fits (the 50% rule). */
const ausChecked = (d: Pick<Decision, 'aus'>, ctx: ChatContext): boolean =>
  ['189_190', '190', '858'].includes(d.aus && d.aus.route !== 'none' ? d.aus.route : ctx.state.ausRoute || '');
/** True when the answer books, offers or times a call although their CV has not been judged. */
export function skipsTheCv(d: Pick<Decision, 'action' | 'messages' | 'aus'>, ctx: ChatContext): boolean {
  if (ctx.australia) {
    return d.action === 'book' && !ausChecked(d, ctx) && !isManualLead(ctx.lead) && !/ifv|innovator/i.test(ctx.lead?.visa_type || '')
      && !['hot', ...CLIENT_LEAD_STAGES].includes((ctx.lead?.stage || '').toLowerCase())
      && !ctx.meetings.some((m) => ['completed', 'upcoming'].includes(m.status));
  }
  if (!['book', 'reply'].includes(d.action) || !cvNotJudged(ctx)) return false;
  if (d.action === 'book') return true;
  const said = (d.messages || []).join(' ');
  return CALL_OFFER_RE.test(said) && !REVIEW_OFFER_RE.test(said);
}
/** The team cancelled their latest call and nobody on the team has written about a call since. */
export function callStoppedByTeam(ctx: Pick<ChatContext, 'meetings' | 'messages'>): string | null {
  if (ctx.meetings.some((m) => m.status === 'upcoming')) return null;
  const at = ctx.meetings.map((m) => m.stoppedByTeam).filter((x): x is string => !!x).sort().pop();
  return at && !teamTypedAfter(ctx.messages, Date.parse(at), CALL_OFFER_RE) ? at : null;
}

function describeMedia(m: ChatMessage): string {
  if (!m.media_type) return '';
  const name = m.media_name ? ` "${m.media_name}"` : '';
  if (m.media_type === 'document') return `[sent a document${name}]`;
  if (m.media_type === 'image') return '[sent a photo]';
  if (m.media_type === 'audio') return '[sent a voice note, which cannot be played here]';
  if (m.media_type === 'video') return '[sent a video, which cannot be played here]';
  return `[sent a ${m.media_type}]`;
}

function transcript(messages: ChatMessage[]): string {
  // Everything after our last message is what has not been answered yet.
  let lastOut = -1;
  messages.forEach((m, i) => { if (m.direction === 'out' && m.status !== 'failed') lastOut = i; });
  const lines: string[] = [];
  messages.forEach((m, i) => {
    if (i === lastOut + 1 && m.direction === 'in') lines.push('--- NEW, NOT YET ANSWERED ---');
    const who = m.direction === 'in' ? 'CUSTOMER'
      : isAiMessage(m) ? 'YOU'
        : m.sent_by ? 'TEAMMATE' : 'AUTOMATED MESSAGE';
    const body = [readableBody(m.body).trim().slice(0, 1500), describeMedia(m)].filter(Boolean).join(' ');
    const failed = m.direction === 'out' && m.status === 'failed' ? ' (this message failed and never reached them)' : '';
    lines.push(`[${stamp(m.created_at)}] ${who}: ${body || '[empty message]'}${failed}`);
  });
  return lines.join('\n');
}

// "I couldn't open your file", said about a file (not a link, a video or a voice note).
const BLAMES_FILE_RE = /\b(couldn.?t|could not|can.?t|cannot|can not|unable to|not able to|did not|didn.?t|isn.?t|is not|not)\s+(be\s+)?(open(ed|ing)?|read(able)?|load(ed|ing)?|view)\b/i;
const ASKS_AGAIN_RE = /\b(re-?send|(send|share|upload)\b[^.?!]{0,40}\bagain)\b/i;
const ABOUT_FILE_RE = /\b(file|document|cv|resume|résumé|pdf|attachment|word)\b/i;
const NOT_A_FILE_RE = /\b(link|links|linkedin|google|drive|url|website|imdb|video|voice|audio|photo|image|picture)\b/i;
/**
 * True when the answer tells someone their file did not open although we have every file they
 * sent (Shailen, 29 Dec 2026: a customer with a perfectly good PDF was asked for it again).
 * The engine throws such an answer away and thinks again.
 */
export function wronglyBlamesFile(d: { messages?: string[] | null }, files: ChatFile[]): boolean {
  if (!files.length || !files.every((f) => f.seen || f.lost || f.pdfBase64 || f.imageBase64 || (f.text && f.text.length > 200))) return false;
  return (d.messages || []).some((m) => m.split(/(?<=[.!?])\s+/).some((x, i, all) => {
    const near = `${x} ${all[i + 1] || ''}`;
    return !NOT_A_FILE_RE.test(x) && ((BLAMES_FILE_RE.test(x) && ABOUT_FILE_RE.test(near)) || (ASKS_AGAIN_RE.test(x) && ABOUT_FILE_RE.test(x)));
  }));
}

export function buildPrompt(ctx: ChatContext): Anthropic.Beta.BetaContentBlockParam[] {
  const { lead, state, meetings, slots } = ctx;
  const upcoming = meetings.filter((m) => m.status === 'upcoming' && new Date(m.starts_at).getTime() > ctx.now - 45 * 60_000);
  const held = meetings.filter((m) => m.status === 'completed');
  const missed = meetings.filter((m) => m.status === 'no_show');
  const emailInChat = ctx.messages.filter((m) => m.direction === 'in').map((m) => (m.body || '').match(/[\w.+-]+@[\w-]+\.[\w.-]+/)?.[0]).filter(Boolean).pop();
  const already = verdictInThread(ctx.messages);
  const profile = profileState(ctx);

  const facts = [
    `Now: ${stamp(new Date(ctx.now).toISOString())} IST, ${new Intl.DateTimeFormat('en-GB', { timeZone: IST, weekday: 'long' }).format(new Date(ctx.now))}.`,
    `Customer: ${lead?.full_name?.trim() || 'name not known'} (WhatsApp ${ctx.phoneE164.slice(0, 4)}…).`,
    ctx.australia
      ? `Australia lead: YES. They came from Migrizo's Australian PR ad campaign: follow "# Australia leads" in your instructions, never a verdict (except "job_seeker", step 0). Your route so far: ${ctx.state.ausRoute ? `${ctx.state.ausRoute} (${AUS_ROUTE_LABEL[ctx.state.ausRoute]})` : 'not set yet'}. Guide images already sent: ${(ctx.state.ausGuides || []).join(', ') || 'none'}.`
      : '',
    lead ? `In the CRM: stage "${lead.stage || 'none'}", interested in ${ctx.australia ? 'Australian PR' : /ifv|innovator/i.test(lead.visa_type || '') ? 'the Innovator Founder Visa' : 'the Global Talent Visa'}, source ${lead.source || 'unknown'}.` : 'Not in the CRM yet.',
    isManualLead(lead) ? 'ADDED BY HAND: the team put this person in the CRM themselves and already knows them. Never ask them for a CV, resume, LinkedIn or a profile summary, whatever the journey below says (Shailen\'s rule, 22 Dec 2026). Answer what they ask and offer the free call with Shailen; if they ask whether they qualify and there is no verdict, say Shailen will go through it with them on the call. If they send a CV on their own, assess it as usual.' : '',
    `Email on file: ${lead?.email || emailInChat || ''}`,
    `Verdict already given in this chat: ${already || 'none yet'}.`,
    noCallAllowed({ lead, state, messages: ctx.messages, held: held.length > 0, australia: ctx.australia })
      ? 'NO CALL: they were told they are not eligible and no other route fits. Never offer, arrange or book a call with Shailen, whatever they say now. Follow step 4b-2.' : '',
    ...Object.entries(state.others || {}).map(([who, v]) => `Verdict already given for their ${who}: ${v.verdict}.`),
    ctx.callCheck ? 'CALL CHECK ONLY: a teammate has already answered their last message. Follow "When a teammate has already replied" in your instructions: "book", one short "reply" about the call time, or "wait".' : '',
    (() => { const q = quickAnswer(ctx.messages); return q.askedAt ? `Quick profile questions (qq1) sent ${stamp(q.askedAt)}: ${q.answered ? 'they answered (see the chat), so their answer is their profile' : 'no answer yet'}.` : ''; })(),
    cvNotJudged(ctx)
      ? 'CV NOT JUDGED YET: they sent a CV, or typed their role and experience, and it has had no verdict. No call may be offered, timed or booked before that, even if they have just picked a time or said yes to one. Use action "verdict" now (for another person\'s CV, fill "other_person"). Only a case under "When a verdict would be a guess" goes to the profile-review call instead. If the verdict is eligible and they named a time, your one extra line may ask to confirm that time.' : '',
    noProfileYet(ctx)
      ? 'NO PROFILE, NO CALL: we know nothing about their work, so no call may be offered, timed or booked yet, even if they ask for one or name a time. Follow step 1b.' : '',
    `Innovator Founder Visa brochure already sent: ${ctx.messages.some((m) => m.direction === 'out' && m.status !== 'failed' && /innovator/i.test(m.media_name || '')) ? 'yes' : 'no'}.`,
    callStoppedByTeam(ctx)
      ? `CALL CANCELLED BY THE TEAM on ${stamp(callStoppedByTeam(ctx)!)}: do not offer, time or book another call. If they ask about it, say you are checking with the team, and put it in "alert".` : '',
    `Booking link already sent: ${ctx.messages.some((m) => m.direction === 'out' && /crm\.migrizo\.com\/book/.test(m.body || '')) ? 'yes' : 'no'}.`,
    `Call booked: ${upcoming.length ? upcoming.map((m) => describeSlot(m.starts_at, ctx.phoneE164)).join('; ') : 'none'}.`,
    // Shailen, 21 and 26 Dec 2026: keep asking while we have neither; a booked call needs it.
    !profile.have && !isManualLead(lead) && !held.length && lead?.eligibility !== 'not_eligible' && !CLIENT_LEAD_STAGES.includes(lead?.stage || '')
      ? `NO CV OR LINKEDIN YET: we have neither from them. ${profile.known ? 'They were assessed only from what they typed.' : 'We know nothing certain about their work.'} Last asked: ${profile.askedAt ? stamp(profile.askedAt) : 'never'}. Follow step 1b.${profile.photo ? ' They sent a photo: if it shows their CV or LinkedIn, that is enough, do not ask again.' : ''}${upcoming.length ? ' Their booked call needs it: ask for it now. If they have neither, their industry, current role and years of experience are enough. Never cancel or move the call yourself: the team decides before the call.' : ''}`
      : '',
    `Full fee message already sent: ${ctx.messages.some((m) => m.direction === 'out' && m.status !== 'failed' && FULL_FEE_RE.test(m.body || '')) ? 'yes' : 'no'}.`,
    `Calls already held: ${held.length ? held.map((m) => describeSlot(m.starts_at, ctx.phoneE164)).join('; ') : 'none'}.`,
    missed.length ? `Calls they missed: ${missed.map((m) => describeSlot(m.starts_at, ctx.phoneE164)).join('; ')}.` : '',
    state.slotTaken ? `${describeSlot(state.slotTaken, ctx.phoneE164)} was taken by someone else a moment ago: tell them, and offer the two free times nearest to it.` : '',
  ].filter(Boolean).join('\n');

  const slotText = slots.error
    ? 'The calendar could not be read just now. Do not book; ask which day and time suits them, and say you will confirm shortly.'
    : slots.slots.length
      ? `Only :00 and :30 start times inside these ranges can be booked (never :15 or :45); nothing outside them can.\n${slots.text}`
      : 'Nothing is free in the next few days. Share the booking link instead.';

  const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
  const fileNotes: string[] = [];
  for (const f of ctx.files) {
    if (f.pdfBase64) {
      blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: f.pdfBase64 }, title: f.name });
      fileNotes.push(`"${f.name}" is attached above as a PDF.`);
    } else if (f.imageBase64 && f.mime) {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: f.mime as 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif', data: f.imageBase64 } });
      fileNotes.push('A photo they sent is attached above.');
    } else if (f.text) {
      blocks.push({ type: 'text', text: `Text of the document "${f.name}":\n<document>\n${f.text}\n</document>` });
      fileNotes.push(f.seen ? `The start and end of "${f.name}" are above. You read all of it earlier and assessed it, so do not ask for it again.` : `The text of "${f.name}" is above.`);
    } else if (f.seen) {
      fileNotes.push(`You read "${f.name}" earlier in this chat and assessed it. Do not ask for it again.`);
    } else if (f.lost) {
      fileNotes.push(`"${f.name}" reached us, but our own system did not load it just now. That is our side, not theirs: never say it could not be opened and never ask them to send it again.`);
    } else {
      fileNotes.push(`The document "${f.name}" could not be read.`);
    }
  }

  // The CV and photos stay the same while a chat goes on, so they sit before
  // everything that changes and are cached: the next decision in this chat reads
  // them for a twentieth of the price instead of paying for them again.
  const lastFile = blocks[blocks.length - 1] as Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaImageBlockParam | Anthropic.Beta.BetaRequestDocumentBlock | undefined;
  if (lastFile) lastFile.cache_control = { type: 'ephemeral' };

  blocks.push({
    type: 'text',
    text: [
      '# What we know', facts,
      '# Files they sent', fileNotes.length ? fileNotes.join('\n\n') : 'None.',
      "# Shailen's calendar: times that can be booked", slotText,
      '# The conversation (oldest first)', transcript(ctx.lean ? ctx.messages.slice(-30) : ctx.messages),
      'Decide the next step for this chat and return the JSON object.',
    ].join('\n\n'),
  });
  return blocks;
}

export type ThinkResult =
  | { ok: true; decision: Decision; usage: { input: number; output: number; cached: number; written?: number } }
  | { ok: false; error: string; retryable: boolean };

export type Thinker = (ctx: ChatContext, opts: { signal?: AbortSignal; timeoutMs: number; model?: string; onUsage?: (u: { model: string; input: number; output: number; cached: number; written: number; written5m?: number }) => void }) => Promise<ThinkResult>;

/** Hindi in either script. The chat is in English only (Shailen, 22 Dec 2026). */
const HINDI_WORDS = /\b(aap|aapka|aapki|aapke|aapko|hai|hain|kya|kaise|kaisa|nahi|nahin|kijiye|kariye|dijiye|bata|batao|bataiye|karte|karna|raha|rahe|rahi|mujhe|humein|hum|aur|ji|theek|accha|abhi|kaam|baat|koi|bhi|liye|mein|thoda|padhai|sakte|chahiye|dhanyavaad|shukriya|namaste)\b/gi;
export const isHindi = (text: string): boolean =>
  /[\u0900-\u0DFF]/.test(text) || new Set((text.match(HINDI_WORDS) || []).map((w) => w.toLowerCase())).size >= 2;

const systemBlocks = (learned?: string) => [
  { type: 'text' as const, text: PLAYBOOK, cache_control: { type: 'ephemeral' as const, ttl: '1h' as const } },
  ...(learned ? [{ type: 'text' as const, text: learned, cache_control: { type: 'ephemeral' as const, ttl: '1h' as const } }] : []),
];

/**
 * Keeps the instructions in Claude's memory for another hour (Shailen, 23 Dec 2026: lower the cost).
 * Loading them again after an hour without chats costs about 10 cents; this costs a quarter of a cent and
 * answers nobody. The request must match "think" exactly (model, schema, system) to reach the same memory.
 */
export async function keepWarm(learned: string | undefined, australia: boolean, timeoutMs: number): Promise<{ model: string; input: number; output: number; cached: number; written: number }> {
  const client = new Anthropic({ maxRetries: 0, timeout: timeoutMs });
  const res = await client.beta.messages.create({
    model: SAVER_MODEL, max_tokens: 1, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: (australia ? AUS_DECISION_SCHEMA : DECISION_SCHEMA) as unknown as Record<string, unknown> } },
    system: systemBlocks(learned),
    messages: [{ role: 'user', content: 'Nothing to do.' }],
  });
  return { model: res.model, input: res.usage.input_tokens, output: res.usage.output_tokens, cached: res.usage.cache_read_input_tokens ?? 0, written: res.usage.cache_creation_input_tokens ?? 0 };
}

/** Asks Claude what to do next. Never throws. */
export const think: Thinker = async (ctx, opts) => {
  if (!process.env.ANTHROPIC_API_KEY) return { ok: false, error: 'ANTHROPIC_API_KEY is not set on the server.', retryable: false };
  const client = new Anthropic({ maxRetries: 0, timeout: opts.timeoutMs });
  try {
    const res = await client.beta.messages.create({
      model: opts.model || SAVER_MODEL,
      max_tokens: 6000,
      // If a safety filter declines the request, the API re-runs it on its fallback model in the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema: (ctx.australia ? AUS_DECISION_SCHEMA : DECISION_SCHEMA) as unknown as Record<string, unknown> } },
      // The playbook is the same for every chat. Cached for an hour, because
      // chats come in with gaps longer than the default five minutes.
      // Shailen's taught answers follow it, cached as well (they change only when he teaches something).
      system: [
        ...systemBlocks(ctx.learned),
        ...((opts.model || SAVER_MODEL) === SAVER_MODEL ? [{ type: 'text' as const, text: SAVER_QUICK }] : []),
      ],
      messages: [{ role: 'user', content: buildPrompt(ctx) }],
    }, { signal: opts.signal });

    // Paid for whether or not the answer is usable.
    opts.onUsage?.({ model: res.model, input: res.usage.input_tokens, output: res.usage.output_tokens, cached: res.usage.cache_read_input_tokens ?? 0, written: res.usage.cache_creation_input_tokens ?? 0, written5m: res.usage.cache_creation?.ephemeral_5m_input_tokens ?? 0 });
    if (res.stop_reason === 'refusal') return { ok: false, error: 'The model declined to answer this chat.', retryable: false };
    if (res.stop_reason === 'max_tokens') return { ok: false, error: 'The answer was cut off.', retryable: true };
    const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim();
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return { ok: false, error: 'The answer was not valid JSON.', retryable: true }; }
    const d = parsed as Partial<Decision>;
    if (!d || typeof d.action !== 'string' || !Array.isArray(d.messages)) return { ok: false, error: 'The answer was incomplete.', retryable: true };
    // Never sent: the next run writes it again, in English.
    if (d.messages.some((m) => typeof m === 'string' && isHindi(m))) return { ok: false, error: 'The answer was not in English.', retryable: true };
    return {
      ok: true,
      decision: {
        action: d.action as DecisionAction,
        messages: d.messages.filter((m): m is string => typeof m === 'string'),
        verdict: (d.verdict || 'none') as DecisionVerdict,
        slot: typeof d.slot === 'string' ? d.slot : '',
        email: typeof d.email === 'string' ? d.email : '',
        stop_chasing: d.stop_chasing === true,
        handoff_reason: typeof d.handoff_reason === 'string' ? d.handoff_reason : '',
        alert: typeof d.alert === 'string' ? d.alert : '',
        note: typeof d.note === 'string' ? d.note : '',
        other_person: typeof d.other_person === 'string' ? d.other_person.trim().toLowerCase().slice(0, 30) : '',
        ...(ctx.australia ? { aus: ausOf(parsed) } : {}),
      },
      usage: {
        input: res.usage.input_tokens, output: res.usage.output_tokens,
        cached: res.usage.cache_read_input_tokens ?? 0,
        written: res.usage.cache_creation_input_tokens ?? 0,
      },
    };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      return { ok: false, error: 'The Anthropic key was rejected. Check ANTHROPIC_API_KEY in Netlify.', retryable: false };
    }
    if (e instanceof Anthropic.BadRequestError) {
      // An empty balance comes back as a plain bad request. It stops every chat, not this one.
      if (/credit balance|billing/i.test(e.message)) return { ok: false, error: 'The Anthropic account is out of credit. Add credit in the Anthropic console (Billing).', retryable: false };
      return { ok: false, error: `The request was rejected: ${e.message.slice(0, 200)}`, retryable: false };
    }
    if (e instanceof Anthropic.RateLimitError) return { ok: false, error: 'Anthropic is rate-limiting this key.', retryable: true };
    if (e instanceof Anthropic.APIConnectionTimeoutError) return { ok: false, error: 'The model took too long.', retryable: true };
    if (e instanceof Anthropic.APIError) return { ok: false, error: `Anthropic error ${e.status ?? ''}: ${e.message.slice(0, 200)}`, retryable: true };
    return { ok: false, error: e instanceof Error ? e.message.slice(0, 200) : 'Unknown error', retryable: true };
  }
};

// ---- the gate ---------------------------------------------------------------

const EMAIL_RE = /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/;
const GIVEAWAY = /\b(i am an ai|i'm an ai|i am a bot|i'm a bot|i am not (a )?human|as an ai (assistant|model|language)|ai assistant|language model|chat ?bot|automated (reply|response|system|assistant|message)|virtual assistant)\b/i;

/** WhatsApp text only: no markdown, no long dashes, no stray whitespace. */
export function tidy(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/^#{1,4}\s+/gm, '')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$2')
    .replace(/\s+—\s+/g, ', ').replace(/—/g, ', ')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
    .trim();
}

function badLink(text: string): string | null {
  for (const raw of text.match(/https?:\/\/[^\s)]+/gi) || []) {
    let host = '';
    try { host = new URL(raw).hostname.toLowerCase(); } catch { return raw; }
    if (!ALLOWED_LINK_HOSTS.includes(host)) return raw;
  }
  return null;
}

export type Checked =
  | { kind: 'reply'; messages: string[]; note: string; alert?: string }
  | { kind: 'verdict'; verdict: Exclude<DecisionVerdict, 'none'>; messages: string[]; note: string; alert?: string; other?: string }
  | { kind: 'book'; slot: string; email: string; reschedule: boolean; messages: string[]; note: string; alert?: string }
  | { kind: 'wait'; note: string }
  | { kind: 'handoff'; reason: string };

const firstName = (full: string | null | undefined): string => {
  const w = (full || '').trim().split(/\s+/)[0] || '';
  return /^[A-Za-z][A-Za-z'.-]{1,}$/.test(w) ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : '';
};

/** The free times closest to the one they asked for (all free times when it cannot be read). */
export function nearestSlots(list: SlotList, named: string, n: number): string[] {
  const v = (named || '').trim();
  const asked = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/.test(v) ? Date.parse(`${v.replace(' ', 'T')}:00+05:30`) : Date.parse(v);
  const free = [...list.slots];
  if (!Number.isNaN(asked)) free.sort((a, b) => Math.abs(Date.parse(a) - asked) - Math.abs(Date.parse(b) - asked));
  return free.slice(0, n).sort();
}

/** Turns Claude's answer into something the engine may act on, or a hand-over. */
export function checkDecision(d: Decision, ctx: ChatContext): Checked {
  const handoff = (reason: string): Checked => ({ kind: 'handoff', reason });
  if (d.action === 'handoff') return handoff(d.handoff_reason.trim() || d.note.trim() || 'The assistant was not sure how to answer.');
  if (d.action === 'wait') return { kind: 'wait', note: d.note.trim() || 'No reply needed.' };

  const drafts = d.messages.map(tidy).filter(Boolean);
  if (drafts.some((m) => m.length > 1400)) return handoff('The assistant drafted an unusually long message.');
  // The complete fee message in place of its token, and rupees next to every other amount (Shailen, 26 Dec 2026).
  const rates = ctx.rates && wantsRupees(ctx.phoneE164, ctx.messages.filter((m) => m.direction === 'in').map((m) => m.body)) ? ctx.rates : null;
  const messages = drafts.map((m) => {
    const token = m.match(FEE_TOKEN_RE);
    const full = token ? feeMessage(token[1], rates, ctx.now) : null;
    // Its own message: a line written around the token would break the text.
    if (token && full) return full;
    return rates ? withRupees(m, rates) : m;
  });
  if (messages.length > 3) return handoff('The assistant wanted to send more than three messages at once.');
  for (const m of messages) {
    if (GIVEAWAY.test(m)) return handoff('The draft reply talked about being a bot or AI.');
    const link = badLink(m);
    if (link) return handoff(`The draft reply contained a link that is not on the approved list (${link.slice(0, 60)}).`);
    if (/\{\{(?!MEET_LINK\}\}|IFV_PDF\}\})/.test(m)) return handoff('The draft reply contained an unfilled blank.');
  }
  const note = d.note.trim().slice(0, 300);
  const alert = (d.alert || '').trim().slice(0, 300) || undefined;
  // A safe reply in place of a hand-over, so the customer is never left waiting (Shailen, 14 Dec 2026).
  const first = firstName(ctx.lead?.full_name);
  const instead = (text: string, why: string): Checked => ({ kind: 'reply', messages: [text], note: `${why} ${note}`.trim().slice(0, 300), alert });
  // Told not eligible, nothing else to offer: never a call, whatever Claude decided (Shailen, 28 Dec 2026).
  const noCall = noCallAllowed({ lead: ctx.lead, state: ctx.state, messages: ctx.messages, held: ctx.meetings.some((m) => m.status === 'completed'), australia: ctx.australia });
  const close = (): Checked => ctx.callCheck || ctx.messages.some((m) => m.direction === 'out' && m.status !== 'failed' && /so we cannot take it forward/i.test(m.body || ''))
    ? { kind: 'wait', note: 'Told not eligible, and the chat was closed politely: no call.' }
    : { kind: 'reply', messages: [`Thank you for explaining${first ? `, ${first}` : ''}. ${NO_ROUTE_CLOSE}`], note: `Told not eligible before: closed politely, no call offered. ${note}`.trim().slice(0, 300) };
  if (noCall && d.action === 'book') return close();
  if (noCall && d.action === 'reply' && messages.some((m) => CALL_OFFER_RE.test(m) && !/austral/i.test(m))) return close();
  // The team cancelled their call: only the team brings it back (30 Dec 2026).
  if (callStoppedByTeam(ctx) && (d.action === 'book' || (d.action === 'reply' && messages.some((m) => CALL_OFFER_RE.test(m) && !/checking (this |it )?with the team/i.test(m))))) {
    const at = Date.parse(callStoppedByTeam(ctx)!);
    if (ctx.callCheck || ctx.messages.some((m) => isAiMessage(m) && Date.parse(m.created_at) > at && /checking this with the team/i.test(m.body || ''))) return { kind: 'wait', note: 'The team cancelled their call; the team has been told they want it again.' };
    return { kind: 'reply', messages: [`Thanks${first ? `, ${first}` : ''}. I am checking this with the team and will come back to you here.`],
      note: `The team cancelled their call: not booked again. ${note}`.trim().slice(0, 300), alert: 'They want a call again, but the team cancelled their last one. Book it yourself if you want it, or reply in the chat.' };
  }
  const reviewCall = () => noCall ? close() : instead(
    `Thank you${first ? `, ${first}` : ''}. Shailen would like to go through your profile with you on a free call. What day and time suits you?`,
    'A verdict here would be a guess or was already given: offered a profile-review call instead.');

  // Nothing from them yet: the ask never depends on Claude remembering it.
  const profile = profileState(ctx);
  const held = ctx.meetings.some((m) => m.status === 'completed');
  const mayAsk = !profile.have && !profile.photo && !held && !CLIENT_LEAD_STAGES.includes(ctx.lead?.stage || '') && !isManualLead(ctx.lead) && ctx.lead?.eligibility !== 'not_eligible' && !d.stop_chasing;
  const asksAlready = messages.some((m) => ASKED_RE.test(m) || /\b(share|send|attach|upload) (it|them|that|the file|your (file|profile|details))\b/i.test(m));

  // No profile, no call: the time is asked for only after we know their work (30 Dec 2026).
  if (noProfileYet(ctx) && !ctx.callCheck && (d.action === 'book' || (d.action === 'reply' && messages.some((m) => ASKS_TIME_RE.test(m))))) {
    const rest = d.action === 'reply' ? messages.filter((m) => !ASKS_TIME_RE.test(m)).slice(0, 2) : [];
    const ask = `Happy to arrange a call${first ? `, ${first}` : ''}. Please first share your CV here, or your current role, years of experience and highest qualification. Then we will fix the time.`;
    return { kind: 'reply', messages: rest.some((m) => ASKED_RE.test(m)) ? rest : [...rest, ask], note: `No profile yet: asked for it before any call. ${note}`.trim().slice(0, 300), alert };
  }

  if (d.action === 'reply') {
    if (!messages.length) return { kind: 'wait', note: note || 'No reply needed.' };
    if (messages.some((m) => m.includes('{{MEET_LINK}}'))) return handoff('The draft reply referred to a meeting link without a booking.');
    const recent = profile.askedAt && ctx.now - new Date(profile.askedAt).getTime() < ASK_AGAIN_MS;
    if (mayAsk && !profile.known && !recent && !asksAlready && !alert && !ctx.callCheck && messages.length < 3
      && !messages.some((m) => /\b(qualification|occupation|profession|job role|current role|experience)\b[^.]*\?/i.test(m))) {
      messages.push('Could you also share your CV or LinkedIn profile here, so we can check your eligibility?');
    }
    return { kind: 'reply', messages, note, alert };
  }

  if (d.action === 'verdict') {
    // Someone they asked for (a wife, a husband…) is assessed right here, once (Shailen, 22 Dec 2026).
    const other = (d.other_person || '').trim().toLowerCase() || undefined;
    const kept = ctx.state.verdict && ctx.state.verdict !== 'job_seeker' ? ctx.state.verdict : '';
    const before = kept || verdictInThread(ctx.messages) || ctx.state.verdict || '';
    // Only looking for a job: one gentle close, never a question or a call (Shailen, 22 Dec 2026).
    if (d.verdict === 'job_seeker') {
      if (before || other) return { kind: 'wait', note: note || 'Job seeker, already answered.' };
      if (isManualLead(ctx.lead)) return { kind: 'wait', note: 'Added by hand and asking about a job: left to the team.' };
      return { kind: 'verdict', verdict: 'job_seeker', messages: [], note, alert };
    }
    if (ctx.australia || d.verdict === 'none') return reviewCall();
    // Someone closed as a job seeker who then shows a real career is assessed normally.
    if (other ? ctx.state.others?.[other] : before && !/^job.seeker/.test(before)) return reviewCall();
    const hasProfile = ctx.files.some((f) => f.seen || f.pdfBase64 || f.imageBase64 || (f.text && f.text.length > 200))
      || quickAnswer(ctx.messages).answered || ctx.messages.some(typedSummary)
      || ctx.messages.filter((m) => m.direction === 'in' && !/filled (in|out) your form/i.test(m.body || '')).map((m) => m.body || '').join(' ').length > (other ? 40 : 100);
    if (!hasProfile && !NO_CV_VERDICTS.includes(d.verdict)) {
      if (isManualLead(ctx.lead)) return reviewCall();                         // added by hand: never asked for a CV
      return instead(`Could you please share ${other ? `your ${other}'s` : 'your'} updated CV here${first ? `, ${first}` : ''}? PDF or Word is fine, or a short summary of ${other ? 'their' : 'your'} current role, field, years of experience and qualifications.`,
        'No CV or written profile yet: asked for it instead of a verdict.');
    }
    if (messages.length > 1) return handoff('The assistant wrote more than one extra line for a verdict.');
    if (messages.some((m) => m.includes('{{MEET_LINK}}'))) return handoff('The verdict line referred to a meeting link.');
    // The saved messages say "your profile": for another person the result is said in our own words.
    if (other && !messages.length && !NO_CV_VERDICTS.includes(d.verdict)) return handoff(`The assistant assessed their ${other} but wrote no message.`);
    return { kind: 'verdict', verdict: d.verdict, messages, note, alert, other };
  }

  if (d.action === 'book') {
    const slot = matchSlot(ctx.slots, d.slot);
    if (!slot) {
      const near = nearestSlots(ctx.slots, d.slot, 2).map((iso) => describeSlot(iso, ctx.phoneE164));
      if (!near.length) return handoff(`The assistant tried to book ${d.slot || 'a time'} and the calendar shows no free times.`);
      return instead(`${first ? `${first}, that` : 'That'} time is not available. The nearest free times are ${near.join(' or ')}. Which one suits you?`,
        `The time asked for (${d.slot || 'none'}) is not free: offered the nearest free times.`);
    }
    const email = (ctx.lead?.email || d.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) {
      return instead(`Sure${first ? `, ${first}` : ''}. Could you please share your email address so we can send you the call invite for ${describeSlot(slot, ctx.phoneE164)}?`,
        'No email for the invite yet: asked for it before booking.');
    }
    if (!messages.length) return handoff('The assistant booked a call but wrote no confirmation.');
    const upcoming = ctx.meetings.filter((m) => m.status === 'upcoming' && new Date(m.starts_at).getTime() > ctx.now);
    if (upcoming.length > 1) return handoff('This person has more than one upcoming call; a human should sort it out.');
    // A call is never confirmed without asking for their profile (Shailen, 26 Dec 2026: someone was booked who had only written "Call me").
    if (mayAsk && !asksAlready && messages.length < 3) {
      messages.push(profile.known
        ? 'Please also share your CV (PDF or Word) or LinkedIn profile here before the call, so Shailen can prepare.'
        : 'Please share your CV (PDF or Word) or LinkedIn profile here before the call. We need it to keep your slot.');
    }
    return { kind: 'book', slot, email, reschedule: upcoming.length === 1, messages, note, alert };
  }

  return handoff('The assistant returned an unknown action.');
}
