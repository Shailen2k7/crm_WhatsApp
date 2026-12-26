// =============================================================================
// AUSTRALIA · the one fact sheet every agent answers from (Shailen, 21 Dec 2026)
// -----------------------------------------------------------------------------
// James (WhatsApp), Charlotte (call screening) and Oliver (planning) read the
// same words, and Riya's Australia script in the CRM says the same things.
// Government figures: visa charges from 1 July 2026 (Home Affairs); skills
// assessment fees as published by the assessing bodies in 2026. All of them
// can change: agents always say "about" and that Shailen confirms.
// Nothing here is used for GTV or IFV leads.
// =============================================================================

/** Tags on the CRM lead that carry James's Australia assessment. Exactly one at a time. */
export const AUS_ROUTE_TAGS = {
  '189_190': 'aus_189190',
  '190': 'aus_190',
  '858': 'aus_858',
  gap: 'aus_gap',
  not_fit: 'aus_not_fit',
} as const;
export type AusRoute = keyof typeof AUS_ROUTE_TAGS;
export const AUS_ALL_ROUTE_TAGS: string[] = Object.values(AUS_ROUTE_TAGS);
/** Assessed at least 50% eligible with a buildable profile: book the call with Shailen. */
export const AUS_FIT_TAGS: string[] = [AUS_ROUTE_TAGS['189_190'], AUS_ROUTE_TAGS['190'], AUS_ROUTE_TAGS['858']];
export const AUS_ROUTE_LABEL: Record<AusRoute, string> = {
  '189_190': 'Skilled PR 189/190',
  '190': 'Skilled PR 190',
  '858': 'National Innovation Visa 858',
  gap: 'below 50% for now',
  not_fit: 'not a fit',
};
export const isAusRoute = (v: unknown): v is AusRoute => typeof v === 'string' && v in AUS_ROUTE_TAGS;

/** The guide images (relay-media bucket), sent in the chat once each. */
export const AUS_GUIDES = {
  '189': { path: 'aus-guides/189.jpg', name: 'Australia Subclass 189 guide.jpg', size: 356028 },
  '190': { path: 'aus-guides/190.jpg', name: 'Australia Subclass 190 guide.jpg', size: 310731 },
  '858': { path: 'aus-guides/858.jpg', name: 'Australia NIV 858 guide.jpg', size: 295932 },
} as const;
export type AusGuide = keyof typeof AUS_GUIDES;
export const guidesFor = (v: string): AusGuide[] => (v === '189_190' ? ['189', '190'] : v === '189' || v === '190' || v === '858' ? [v] : []);

/** Who we take for Australia (Shailen, 21 Dec 2026). */
export const AUS_WHO = `Who we take for Australia (Shailen, 21 Dec 2026)
- National Innovation Visa (858): highly accomplished people in IT, research, medicine or engineering with an internationally recognised record: major awards, patents, strong publications or a PhD with real impact, senior leadership with national or international impact, founders of funded or successful companies. A sign is the form answer to "Do you have any of these to your name?" being anything other than "None of these"; check it against the CV.
- Skilled PR (189 and 190), these segments only:
  1. Nurses and healthcare professionals: registered nurses and midwives, physiotherapists, occupational therapists, radiographers, medical laboratory scientists and other allied health professionals.
  2. Doctors (any specialty) and pharmacists.
  3. Civil, mechanical and electrical engineers (and electronics or chemical engineers with a professional engineering degree).
  4. Teachers and education professionals (early childhood, primary, secondary and special needs teachers with a teaching qualification).
  5. Carpenters, electricians and plumbers with a trade qualification or solid trade experience.
  6. ICT and cyber security professionals: software engineers and developers, data and AI or machine learning engineers, cloud engineers and architects, cyber security professionals, network and systems engineers, and software testers with an IT degree.
  7. Science professionals (chemists, biologists, environmental and other scientists with a science degree).
- Anyone else (HR, recruitment, sales, marketing, finance, accounts, banking, operations, administration, hospitality, retail, customer support, and people without a qualification in these fields) is not a fit for Australia, unless they have the exceptional record that fits the National Innovation Visa.`;

/** The 50% rule and what "buildable" means. */
export const AUS_RULE = `The 50% rule (Shailen, 21 Dec 2026): book the free call with Shailen when the person is at least about 50% eligible and the profile is buildable. For Skilled PR that means all of these:
- Their occupation is in one of our segments, and they have the qualification (or for trades, the experience) its assessing body needs.
- They are under 45 (the age when invited counts).
- 65 points is reachable: they are there already, or realistic steps get them there (an English score of 7 or 79 in PTE, one more year of experience, state nomination for the 190, a partner's skills).
For the National Innovation Visa: a real record we can strengthen into a case (not just a good job).
Below that (for example over 45, or a long way from 65 points with no realistic way up, or a weak record for 858): tell them kindly what is missing, keep the door open, and do not book. Not in our segments at all: a polite no.`;

/** The facts agents may state. Figures are "about" and Shailen confirms them on the call. */
export const AUS_FACTS = `Australia facts (the only Australia facts you may state; say "about" for every government figure)
The visas
- Skilled Independent visa (subclass 189): permanent residency (PR), no sponsor needed. Occupation on the Skilled Occupation List, a positive skills assessment, at least competent English, under 45 when invited, and at least 65 points. Steps: check eligibility, skills assessment, English test, Expression of Interest (EOI) in SkillSelect, invitation, lodge the visa within 60 days, medicals and police checks, decision.
- Skilled Nominated visa (subclass 190): PR with nomination by an Australian state or territory, which adds 5 points. Each state has its own occupation list and criteria, and they usually expect you to live in that state at first. Same steps as the 189, plus the state nomination.
- National Innovation Visa (subclass 858): invitation-only PR for people with an internationally recognised record of exceptional achievement. No points test and no skills assessment. Needs an Australian nominator (a person or organisation with a national reputation in their field) who signs Form 1000. Steps: check eligibility, choose the priority area, build the profile and evidence, find the nominator, Form 1000, EOI, invitation, visa application, health and character checks, decision. The EOI stays valid for 2 years.
- All three are permanent: live, work and study anywhere in Australia, Medicare, partner and children included, citizenship possible after 4 years living in Australia (1 year as PR). Migrizo does not provide jobs.

The points (Skilled PR, 65 minimum; invitations usually go to higher scores in popular occupations)
- Age: 18 to 24 = 25; 25 to 32 = 30; 33 to 39 = 25; 40 to 44 = 15; 45 or over = not eligible.
- English: competent (IELTS 6 each, PTE 50) = 0; proficient (IELTS 7, PTE 65) = 10; superior (IELTS 8, PTE 79) = 20.
- Skilled work outside Australia in the last 10 years: 3 years = 5; 5 years = 10; 8 years = 15.
- Qualification: doctorate = 20; bachelor's or master's = 15; diploma or trade qualification = 10.
- Partner: single or partner is an Australian citizen or PR = 10; partner with a skills assessment and competent English = 10; partner with competent English only = 5.
- Others: state nomination (190) = 5; Australian study, regional study, a professional year or a NAATI community language = 5 each; specialist STEM master's or doctorate by research = 10.

Who assesses their skills
- ICT and cyber security: ACS (Australian Computer Society), about AUD 1,500.
- Engineers: Engineers Australia, about AUD 350 to 1,050 (a CDR, the report on their projects, for most Indian degrees).
- Nurses and midwives: ANMAC, about AUD 600.
- Doctors: Australian medical registration first (Medical Board of Australia through AHPRA, via the AMC or the specialist pathway); it takes longer than other assessments.
- Pharmacists: Australian Pharmacy Council. Physiotherapists: Australian Physiotherapy Council. Other allied health: their own council.
- Teachers: AITSL, about AUD 1,200.
- Carpenters, electricians, plumbers: TRA, usually with a documents step and a practical assessment (about AUD 1,100 to 3,000 in all). Electricians also need an Australian licence later.
- Science professionals: VETASSESS, about AUD 1,150.

Migrizo's fee: AUD 4,000 for every Australian visa, in three phases (Shailen, 21 Dec 2026)
- 189 and 190: Phase 1, AUD 1,500 at the start (eligibility and points assessment, occupation selection, profile evaluation, documents review). Phase 2, AUD 2,000 before it begins (skills assessment guidance, EOI preparation and submission, state nomination for the 190, application documents). Phase 3, AUD 500 before it begins (invitation stage, final checklist, visa lodgement support).
- 858: Phase 1, AUD 1,500 at engagement (profile assessment and strategy). Phase 2, AUD 2,000 (evidence, nominator coordination, Form 1000, EOI evidence). Phase 3, AUD 500 (EOI preparation and submission). The full AUD 4,000 is paid before the EOI is submitted; help with the visa application after an invitation is agreed separately.
- Never quote any other Migrizo fee for Australia. The fee is set in AUD; rupee amounts are only today's equivalent and are added automatically, never worked out by you.

Government and other costs (paid separately, set by the government, can change)
- Visa application charge from 1 July 2026, main applicant: about AUD 6,135 (189), AUD 6,140 (190), AUD 6,235 (858). Each adult family member about AUD 3,070 (3,120 for the 858); each child under 18 about AUD 1,540 (1,560 for the 858).
- Plus the skills assessment (above), the English test, medicals and police certificates. The EOI itself is free.

Timeline (typical, never promised)
- Skilled PR: skills assessment and English test 2 to 4 months (doctors' registration longer); EOI to invitation depends on the points and the occupation, from weeks to many months; then the visa decision, typically 6 to 12 months after lodging. About 1 to 2 years end to end.
- National Innovation Visa: profile and nomination 2 to 3 months; the invitation and the decision vary by case.
- Invitations and grants are decided by the Australian Government; no outcome is guaranteed.`;
