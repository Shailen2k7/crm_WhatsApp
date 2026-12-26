// =============================================================================
// READABLE MESSAGES (Shailen, 26 Dec 2026: "why these weird messages are coming in chat?").
// -----------------------------------------------------------------------------
// When a customer shares a contact from their phone, Interakt hands us the raw
// card as code: [{"name": {...}, "phones": [...], "vcard": "..."}]. A template
// sent from Interakt's own screen arrives the same way, as its list of blanks.
// This turns both into a normal line. Used when a message is saved, and again
// when old ones are shown or read by the Assistant. Anything else is untouched.
// =============================================================================

type Card = { name?: { formatted_name?: string; first_name?: string; last_name?: string }; phones?: { phone?: string; wa_id?: string }[]; emails?: { email?: string }[] };
type Component = { type?: string; parameters?: { type?: string; text?: string }[] };

const cardLine = (c: Card): string => {
  const name = c.name?.formatted_name || [c.name?.first_name, c.name?.last_name].filter(Boolean).join(' ');
  const phones = (c.phones || []).map((p) => p.phone || (p.wa_id ? `+${p.wa_id}` : '')).filter(Boolean);
  const emails = (c.emails || []).map((e) => e.email || '').filter(Boolean);
  return `👤 Shared a contact: ${[name, ...phones, ...emails].filter(Boolean).join(', ') || 'no details'}`;
};

/** The blanks of a template sent as raw components, in order; null when this is not one. */
export function templateValues(body: string | null | undefined): string[] | null {
  const t = (body || '').trim();
  if (!t.startsWith('[{') || !/"parameters"/.test(t)) return null;
  try {
    const v = JSON.parse(t) as Component[];
    if (!Array.isArray(v) || !v.every((c) => c && typeof c.type === 'string')) return null;
    return v.filter((c) => c.type!.toLowerCase() === 'body').flatMap((c) => (c.parameters || []).map((p) => p.text || ''));
  } catch { return null; }
}

export function readableBody(body: string | null | undefined): string {
  const text = body || '';
  const t = text.trim();
  if (!t.startsWith('[{') && !t.startsWith('{"')) return text;
  // The chat list keeps only the start of a message, so its code never closes: read the name out of it.
  const partial = /^\[?\{"name":\s*\{/.test(t) ? t.match(/"formatted_name":\s*"((?:[^"\\]|\\.)*)"/)?.[1] : undefined;
  try {
    const v = JSON.parse(t) as unknown;
    const list = (Array.isArray(v) ? v : [v]) as (Card & Component)[];
    if (list.length && list.every((c) => c && typeof c === 'object' && c.name && typeof c.name === 'object')) return list.map(cardLine).join('\n');
    const values = templateValues(t);
    if (values) return `Template sent from Interakt${values.filter(Boolean).length ? ` (${values.filter(Boolean).join(', ')})` : ''}`;
  } catch {
    if (/^\[?\{"name":\s*\{/.test(t)) return `👤 Shared a contact${partial ? `: ${partial}` : ''}`;
    if (/^\[\{"type":\s*"(body|header|button)"/i.test(t)) return 'Template sent from Interakt';
  }
  return text;
}
