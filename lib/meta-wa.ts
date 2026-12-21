// =============================================================================
// META CLOUD API — sending WhatsApp messages straight to Meta, no Interakt.
// -----------------------------------------------------------------------------
// Same three sends as lib/interakt.ts (template, text, media) and the same
// SendResult, so nothing above this file changes. lib/interakt.ts decides per
// send which one to call (see lib/whatsapp-provider.ts).
//
// Needs META_ACCESS_TOKEN (system user "migrizo-templates", app Migrizo Relay,
// whatsapp_business_messaging + whatsapp_business_management). The number and
// account ids below are not secret; env vars override them if they ever change.
//
// TEMPLATES: Meta needs the exact language code and the header type, which
// Interakt used to fill in for us. We read both from Meta's own template list
// (cached 10 minutes), so a send always matches what Meta approved.
// =============================================================================
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { linkedSignal } from '@/lib/automation/signals';
import type { CallLimits, SendResult } from '@/lib/interakt';

export const GRAPH = 'https://graph.facebook.com/v25.0';

/** +44 7384 686480, the number the app sends from. */
export function phoneNumberId(): string {
  return process.env.META_PHONE_NUMBER_ID || '1244356858769802';
}
/** WhatsApp Business Account of that number (business "mymigrizo"). */
export function wabaId(): string {
  return process.env.META_WABA_ID || '3091469484396598';
}
function token(): string | null {
  return process.env.META_ACCESS_TOKEN || null;
}

// --- one Graph call ------------------------------------------------------------

async function graph(
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  limits?: CallLimits,
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> | null; netError?: string; timedOut?: boolean }> {
  const t = token();
  if (!t) return { ok: false, status: 0, json: null, netError: 'META_ACCESS_TOKEN is not set.' };
  const limitMs = limits?.timeoutMs ?? 20_000;
  const linked = linkedSignal([limits?.signal], limitMs);
  try {
    const res = await fetch(`${GRAPH}${path}`, {
      method,
      headers: { Authorization: `Bearer ${t}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: linked.signal,
    });
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { nonJson: text.slice(0, 300) }; }
    return { ok: res.ok, status: res.status, json };
  } catch (e) {
    const aborted = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return { ok: false, status: 0, json: null, timedOut: aborted, netError: aborted ? `Meta did not respond within ${Math.round(limitMs / 1000)}s — delivery unknown.` : 'Could not reach Meta.' };
  } finally {
    linked.done();
  }
}

/** A Graph answer → our SendResult, with Meta's reason in words. */
function toResult(r: Awaited<ReturnType<typeof graph>>): SendResult {
  if (r.netError) return { ok: false, code: r.timedOut ? 'timeout' : r.status === 0 && !token() ? 'not_configured' : 'network_error', detail: r.netError };
  const j = r.json || {};
  const msgs = (j.messages || []) as { id?: string }[];
  if (r.ok && msgs[0]?.id) return { ok: true, providerMsgId: msgs[0].id, raw: j };
  const e = (j.error || {}) as { code?: number; message?: string; error_user_msg?: string; error_data?: { details?: string } };
  const serverHiccup = r.status >= 500 || e.code === 1 || e.code === 2;
  return {
    ok: false,
    code: e.code ? `meta_${e.code}` : `http_${r.status}`,
    detail: serverHiccup
      ? `Meta had a temporary error (HTTP ${r.status}) — nothing was sent. Try again in a minute.`
      : [e.error_user_msg || e.message, e.error_data?.details].filter(Boolean).join(' — ') || `Meta returned HTTP ${r.status}.`,
    raw: j,
  };
}

function toDigits(e164: string): string | null {
  const d = String(e164 || '').replace(/\D/g, '');
  return d.length >= 8 ? d : null;
}

// --- template details from Meta -----------------------------------------------

interface TplComponent { type?: string; format?: string; text?: string; buttons?: { type?: string; url?: string }[] }
interface TplSpec { name: string; language: string; status: string; components: TplComponent[] }

const specCache = new Map<string, { at: number; specs: TplSpec[] }>();
const SPEC_TTL = 10 * 60_000;

function countVars(text: string | undefined): number {
  let max = 0;
  for (const m of String(text || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)) max = Math.max(max, Number(m[1]));
  return max;
}

async function templateSpecs(name: string, limits?: CallLimits): Promise<TplSpec[] | null> {
  const hit = specCache.get(name);
  if (hit && Date.now() - hit.at < SPEC_TTL) return hit.specs;
  const r = await graph('GET', `/${wabaId()}/message_templates?name=${encodeURIComponent(name)}&fields=name,language,status,components&limit=50`, null, limits);
  if (!r.ok || !r.json) return hit?.specs ?? null;
  const specs = ((r.json.data || []) as TplSpec[]).filter((s) => s.name === name);
  specCache.set(name, { at: Date.now(), specs });
  return specs;
}

/** Pick the approved version: the asked-for language, else en_GB/en_US/en, else any. */
function pickSpec(specs: TplSpec[], lang: string | undefined): TplSpec | null {
  const ok = specs.filter((s) => (s.status || '').toUpperCase() === 'APPROVED');
  const pool = ok.length ? ok : specs;
  const want = (lang || '').toLowerCase();
  return pool.find((s) => s.language.toLowerCase() === want)
    ?? pool.find((s) => s.language.toLowerCase().startsWith(want.split('_')[0] || 'en'))
    ?? pool[0] ?? null;
}

// Error wording below deliberately matches Interakt's ("No approved template
// found", "Media Url is missing for header"): the send screens already turn
// those into plain advice and retry the name in the other case.

// --- the three sends ------------------------------------------------------------

export async function metaSendTemplate(opts: {
  phoneE164: string;
  templateName: string;
  languageCode?: string;
  bodyValues?: string[];
  headerValues?: string[];
  fileName?: string;
  callbackData?: string;
  limits?: CallLimits;
}): Promise<SendResult> {
  const to = toDigits(opts.phoneE164);
  if (!to) return { ok: false, code: 'bad_phone', detail: `Not a usable number: ${opts.phoneE164}` };

  const specs = await templateSpecs(opts.templateName, opts.limits);
  const spec = specs ? pickSpec(specs, opts.languageCode) : null;
  if (specs && !spec) {
    return { ok: false, code: 'template_not_found', detail: `No approved template found named "${opts.templateName}" on the WhatsApp account.` };
  }

  const components: Record<string, unknown>[] = [];
  const comps = spec?.components || [];
  const header = comps.find((c) => (c.type || '').toUpperCase() === 'HEADER');
  const body = comps.find((c) => (c.type || '').toUpperCase() === 'BODY');
  // Meta refuses a value with a line break, a tab or 4+ spaces in a row (error 132018).
  const clean = (v: string) => v.replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim();
  const fill = (v: string | undefined, fallback: string) => (v && clean(v) ? clean(v) : fallback);

  // HEADER — a document, image or video needs its file; a text header may have one value.
  const fmt = (header?.format || '').toUpperCase();
  const link = opts.headerValues?.[0];
  if (fmt === 'DOCUMENT' || fmt === 'IMAGE' || fmt === 'VIDEO') {
    if (!link) return { ok: false, code: 'header_missing', detail: `Media Url is missing for header's ${fmt.toLowerCase()}: "${opts.templateName}" needs its file.` };
    const media: Record<string, string> = { link };
    if (fmt === 'DOCUMENT' && opts.fileName) media.filename = opts.fileName;
    components.push({ type: 'header', parameters: [{ type: fmt.toLowerCase(), [fmt.toLowerCase()]: media }] });
  } else if (fmt === 'TEXT' && countVars(header?.text) > 0) {
    components.push({ type: 'header', parameters: [{ type: 'text', text: fill(link, fill(opts.bodyValues?.[0], 'there')) }] });
  }

  // BODY — exactly as many values as Meta's approved wording has. Without the
  // spec (Meta's list unreachable) we send what we were given and let Meta say.
  const given = opts.bodyValues || [];
  const n = spec ? countVars(body?.text) : given.length;
  if (n > 0) {
    const vals = Array.from({ length: n }, (_, i) => fill(given[i], fill(given[0], 'there')));
    components.push({ type: 'body', parameters: vals.map((text) => ({ type: 'text', text })) });
  }

  const r = await graph('POST', `/${phoneNumberId()}/messages`, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    ...(opts.callbackData ? { biz_opaque_callback_data: opts.callbackData } : {}),
    template: {
      name: opts.templateName,
      language: { code: spec?.language || opts.languageCode || 'en' },
      ...(components.length ? { components } : {}),
    },
  }, opts.limits);
  return toResult(r);
}

export async function metaSendText(opts: { phoneE164: string; message: string; callbackData?: string; limits?: CallLimits }): Promise<SendResult> {
  const to = toDigits(opts.phoneE164);
  if (!to) return { ok: false, code: 'bad_phone', detail: `Not a usable number: ${opts.phoneE164}` };
  const r = await graph('POST', `/${phoneNumberId()}/messages`, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'text',
    ...(opts.callbackData ? { biz_opaque_callback_data: opts.callbackData } : {}),
    text: { body: opts.message, preview_url: true },
  }, opts.limits);
  return toResult(r);
}

export async function metaSendMedia(opts: {
  phoneE164: string;
  mediaUrl: string;
  mediaType: 'image' | 'document' | 'audio' | 'video';
  fileName?: string;
  caption?: string;
  callbackData?: string;
  limits?: CallLimits;
}): Promise<SendResult> {
  const to = toDigits(opts.phoneE164);
  if (!to) return { ok: false, code: 'bad_phone', detail: `Not a usable number: ${opts.phoneE164}` };
  const media: Record<string, string> = { link: opts.mediaUrl };
  if (opts.caption && opts.mediaType !== 'audio') media.caption = opts.caption;
  if (opts.mediaType === 'document' && opts.fileName) media.filename = opts.fileName;
  const r = await graph('POST', `/${phoneNumberId()}/messages`, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: opts.mediaType,
    ...(opts.callbackData ? { biz_opaque_callback_data: opts.callbackData } : {}),
    [opts.mediaType]: media,
  }, opts.limits);
  return toResult(r);
}

// --- incoming files -------------------------------------------------------------

/** Downloads a customer's file by Meta media id. Null when it cannot. */
export async function metaDownloadMedia(mediaId: string): Promise<{ buf: Buffer; mime: string | null } | null> {
  const t = token();
  if (!t || !mediaId) return null;
  try {
    const info = await graph('GET', `/${encodeURIComponent(mediaId)}`, null, { timeoutMs: 15_000 });
    const url = info.ok ? String((info.json || {}).url || '') : '';
    if (!url) return null;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return null;
    const ab = await res.arrayBuffer();
    if (!ab.byteLength) return null;
    return { buf: Buffer.from(new Uint8Array(ab)), mime: res.headers.get('content-type') || String((info.json || {}).mime_type || '') || null };
  } catch {
    return null;
  }
}

// --- webhook checks ----------------------------------------------------------------

/**
 * The "Verify token" Meta asks for when the webhook is set up. Made from the
 * app secret, so there is nothing extra to store or paste.
 */
export function metaVerifyToken(): string | null {
  const s = process.env.META_APP_SECRET;
  return s ? createHash('sha256').update(`${s}:migrizo-webhook-verify`).digest('hex').slice(0, 32) : null;
}

/** True when X-Hub-Signature-256 proves Meta sent this exact body. */
export function metaSignatureOk(rawBody: string, header: string | null): boolean {
  const s = process.env.META_APP_SECRET;
  if (!s || !header) return false;
  const expected = 'sha256=' + createHmac('sha256', s).update(rawBody, 'utf8').digest('hex');
  const a = Buffer.from(header.trim()), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Read-only check that the token works: the number's name and quality. */
export async function metaCheck(): Promise<{ ok: boolean; detail: string; number?: string; quality?: string }> {
  if (!token()) return { ok: false, detail: 'META_ACCESS_TOKEN is not set in Netlify.' };
  const r = await graph('GET', `/${phoneNumberId()}?fields=display_phone_number,verified_name,quality_rating`, null, { timeoutMs: 15_000 });
  if (!r.ok) {
    const e = ((r.json || {}).error || {}) as { message?: string };
    return { ok: false, detail: r.netError || e.message || `Meta returned HTTP ${r.status}.` };
  }
  const j = r.json || {};
  return {
    ok: true,
    detail: `Connected to ${j.verified_name || 'the number'}.`,
    number: String(j.display_phone_number || ''),
    quality: String(j.quality_rating || ''),
  };
}
