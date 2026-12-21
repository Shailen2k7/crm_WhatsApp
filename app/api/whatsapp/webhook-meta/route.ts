// =============================================================================
// META WEBHOOK — Meta's Cloud API POSTs here directly (no Interakt).
// -----------------------------------------------------------------------------
// GET  : Meta's one-time check when the webhook is saved (hub.challenge).
// POST : incoming customer messages and the sent/delivered/read/failed ticks.
//
// AUTH: X-Hub-Signature-256 = HMAC-SHA256 of the raw body with META_APP_SECRET.
//
// RUNS ALONGSIDE THE INTERAKT WEBHOOK. Both get every event for the number, so
// a customer's message is stored by only ONE of them: this one when that phone
// is on Meta (lib/whatsapp-provider), the Interakt one otherwise. Ticks are
// matched by message id, and each webhook only knows its own ids, so those can
// never clash.
//
// Does the same work as the Interakt webhook for an incoming message: saves it,
// keeps the customer's file in our bucket, reads a CV, stops the follow-up
// chase on a reply, honours STOP, links or creates the lead, rings the team.
//
// THE RULE: always answer 200 once the signature is good. A 500 buys retries,
// and retries duplicate the customer's thread.
// =============================================================================
import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminClient } from '@/lib/supabase/admin';
import { toE164 } from '@/lib/phone';
import { pushToWorkspace } from '@/lib/push-server';
import { RELAY_BUCKET, MAX_UPLOAD_BYTES, mediaPath, safeFilename, mimeFor, presentableName } from '@/lib/files';
import { linkOrCreateLead } from '@/lib/lead-link';
import { captureCvFromDocument } from '@/lib/cv-capture';
import { metaSignatureOk, metaVerifyToken, metaDownloadMedia, phoneNumberId } from '@/lib/meta-wa';
import { providerFor } from '@/lib/whatsapp-provider';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// --- Meta's payload (only the parts we use) ----------------------------------

interface MetaMedia { id?: string; mime_type?: string; caption?: string; filename?: string }
interface MetaMessage {
  from?: string; id?: string; timestamp?: string; type?: string;
  text?: { body?: string };
  image?: MetaMedia; document?: MetaMedia; audio?: MetaMedia; video?: MetaMedia; sticker?: MetaMedia;
  button?: { text?: string; payload?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string; description?: string } };
  reaction?: { emoji?: string; message_id?: string };
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  contacts?: { name?: { formatted_name?: string }; phones?: { phone?: string }[] }[];
}
interface MetaStatus {
  id?: string; status?: string; timestamp?: string; recipient_id?: string;
  biz_opaque_callback_data?: string;
  errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[];
}
interface MetaValue {
  metadata?: { phone_number_id?: string; display_phone_number?: string };
  contacts?: { wa_id?: string; profile?: { name?: string } }[];
  messages?: MetaMessage[];
  statuses?: MetaStatus[];
}
interface MetaPayload { object?: string; entry?: { id?: string; changes?: { field?: string; value?: MetaValue }[] }[] }

const MEDIA_TYPES = ['image', 'document', 'audio', 'video', 'sticker'] as const;
type MediaKind = typeof MEDIA_TYPES[number];

// A tick never goes backwards: a late "delivered" must not undo "read".
const RANK: Record<string, number> = { queued: 0, sending: 0, failed: 0, sent: 1, delivered: 2, read: 3 };

async function logAttempt(admin: SupabaseClient | null, row: {
  ok: boolean; reason: string; eventType?: string | null; sigPresent: boolean;
  phone?: string | null; bodyPreview?: string | null; handled?: string | null;
}) {
  try {
    if (!admin) return;
    await admin.from('relay_webhook_log').insert({
      ok: row.ok,
      reason: row.reason,
      event_type: row.eventType ?? null,
      sig_present: row.sigPresent,
      phone: row.phone ?? null,
      body_preview: (row.bodyPreview || '').slice(0, 200) || null,
      handled: row.handled ?? null,
    });
  } catch { /* best-effort */ }
}

/** The words we show for a message of any kind. */
function textOf(m: MetaMessage): string {
  switch (m.type) {
    case 'text': return m.text?.body || '';
    case 'button': return m.button?.text || m.button?.payload || '';
    case 'interactive': return m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '';
    case 'reaction': return m.reaction?.emoji ? `${m.reaction.emoji} (reaction)` : '';
    case 'location': {
      const l = m.location || {};
      const where = [l.name, l.address].filter(Boolean).join(', ');
      const map = l.latitude != null && l.longitude != null ? ` https://maps.google.com/?q=${l.latitude},${l.longitude}` : '';
      return `📍 ${where || 'Location'}${map}`;
    }
    case 'contacts': {
      const c = m.contacts?.[0];
      return `👤 Shared a contact: ${[c?.name?.formatted_name, c?.phones?.[0]?.phone].filter(Boolean).join(' ')}`.trim();
    }
    default: {
      const media = MEDIA_TYPES.includes(m.type as MediaKind) ? (m[m.type as MediaKind] as MetaMedia | undefined) : undefined;
      if (media) return media.caption || '';
      return '[A message type WhatsApp does not show here]';
    }
  }
}

/** Fetch the file from Meta and keep it in our private bucket. */
async function archiveMedia(admin: SupabaseClient, opts: {
  workspaceId: string; conversationId: string; messageId: string; media: MetaMedia; mediaType: string;
}): Promise<{ path: string | null; name: string; mime: string; size: number; buf: Buffer } | null> {
  if (!opts.media.id) return null;
  const got = await metaDownloadMedia(opts.media.id);
  if (!got) return null;
  const declaredMime = opts.media.mime_type || got.mime;
  const { filename: rawFilename, ext } = safeFilename({ name: opts.media.filename || '', mime: declaredMime, buf: got.buf, fallback: 'whatsapp-file' });
  const filename = opts.media.filename ? rawFilename : presentableName(rawFilename, opts.mediaType, new Date());
  const mime = mimeFor(ext, declaredMime);
  const path = mediaPath(opts.workspaceId, opts.conversationId, opts.messageId, filename);
  if (got.buf.byteLength > MAX_UPLOAD_BYTES) return { path: null, name: filename, mime, size: got.buf.byteLength, buf: got.buf };
  const { error } = await admin.storage.from(RELAY_BUCKET).upload(path, got.buf, { contentType: mime, upsert: true });
  return { path: error ? null : path, name: filename, mime, size: got.buf.byteLength, buf: got.buf };
}

// --- ticks ---------------------------------------------------------------------

async function handleStatus(admin: SupabaseClient, s: MetaStatus): Promise<string> {
  const status = s.status === 'sent' || s.status === 'delivered' || s.status === 'read' || s.status === 'failed' ? s.status : null;
  if (!status || !s.id) return `status:${s.status || 'unknown'}:ignored`;

  const err = s.errors?.[0];
  const patch: Record<string, unknown> = {
    status,
    error_code: status === 'failed' ? (err?.code != null ? String(err.code) : 'failed') : null,
    error_detail: status === 'failed' ? [err?.title || err?.message, err?.error_data?.details].filter(Boolean).join(' — ').slice(0, 500) || null : null,
    updated_at: new Date().toISOString(),
  };

  // Find our row: by Meta's message id, else by the row id we gave Meta at send.
  type Row = { id: string; status: string | null };
  const { data: byId } = await admin.from('relay_messages').select('id, status').eq('provider_msg_id', s.id).limit(1).maybeSingle();
  let row = (byId as Row | null) ?? null;
  if (!row && s.biz_opaque_callback_data && /^[0-9a-f-]{36}$/i.test(s.biz_opaque_callback_data)) {
    const { data: byCb } = await admin.from('relay_messages').select('id, status').eq('id', s.biz_opaque_callback_data).maybeSingle();
    row = (byCb as Row | null) ?? null;
    if (row) patch.provider_msg_id = s.id;   // a send that timed out learns its id here
  }
  if (!row) return `status:${status}:no_match`;

  if (status !== 'failed' && (RANK[row.status || ''] ?? 0) > RANK[status]) return `status:${status}:kept_${row.status}`;
  await admin.from('relay_messages').update(patch).eq('id', row.id);
  return `status:${status}`;
}

// --- a customer's message ------------------------------------------------------------

async function handleMessage(admin: SupabaseClient, m: MetaMessage, ws: string): Promise<string> {
  const phoneE164 = toE164(m.from ? `+${m.from}` : null);
  if (!phoneE164 || !m.id) return 'message:no_phone';

  // Is this phone on Meta right now? If not, the Interakt webhook stores it.
  if ((await providerFor(phoneE164)) !== 'meta') return 'message:interakt_handles';

  const { data: existing } = await admin.from('relay_messages').select('id').eq('provider_msg_id', m.id).maybeSingle();
  if (existing) return 'message:duplicate';

  const { data: convId, error: convErr } = await admin.rpc('relay_get_or_create_conversation', { p_workspace_id: ws, p_phone_e164: phoneE164 });
  if (convErr || !convId) return 'message:conversation_failed';

  const mediaType: MediaKind | null = MEDIA_TYPES.includes(m.type as MediaKind) ? (m.type as MediaKind) : null;
  const media = mediaType ? (m[mediaType] as MetaMedia | undefined) : undefined;
  const bodyText = textOf(m);
  const when = m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : new Date().toISOString();

  const { data: inserted, error: msgErr } = await admin.from('relay_messages').insert({
    workspace_id: ws,
    conversation_id: convId,
    direction: 'in',
    body: bodyText,
    provider_msg_id: m.id,
    status: 'received',
    media_url: null,
    media_type: mediaType,
    created_at: when,
  }).select('id').single();
  if (msgErr) return 'message:insert_failed';

  // Keep the file now: Meta's download link needs our token and expires.
  if (inserted && media && mediaType) {
    const stored = await archiveMedia(admin, { workspaceId: ws, conversationId: convId as string, messageId: inserted.id, media, mediaType });
    if (stored) {
      await admin.from('relay_messages').update({
        ...(stored.path ? { media_path: stored.path } : {}),
        media_name: stored.name, media_mime: stored.mime, media_size: stored.size,
      }).eq('id', inserted.id);
      if (mediaType === 'document') {
        const cv = await captureCvFromDocument(admin, {
          workspaceId: ws, conversationId: convId as string, messageId: inserted.id,
          buf: stored.buf, filename: stored.name, mime: stored.mime,
        });
        if (cv.captured) console.log('[meta webhook] cv captured', inserted.id, cv.reason);
      }
    }
  }

  // A reply takes them out of the C1–C8 follow-up chase.
  const nowIso = new Date().toISOString();
  await admin.from('relay_lead_sequences')
    .update({ status: 'replied', exit_reason: 'replied', exited_at: nowIso, updated_at: nowIso })
    .eq('phone_e164', phoneE164).eq('status', 'active');

  // "STOP" alone opts them out of every automation.
  if (/^(stop|unsubscribe|opt ?out)$/.test(bodyText.trim().toLowerCase())) {
    await admin.from('relay_suppressions').upsert(
      { workspace_id: ws, phone_e164: phoneE164, reason: 'stop' },
      { onConflict: 'workspace_id,phone_e164' },
    );
  }

  // Ring the team, with the person's name when the CRM knows it.
  const { data: conv } = await admin.from('relay_conversations').select('lead_id').eq('id', convId).maybeSingle();
  let who = phoneE164;
  if (conv?.lead_id) {
    const { data: lead } = await admin.from('leads').select('full_name').eq('id', conv.lead_id).maybeSingle();
    if (lead?.full_name) who = lead.full_name;
  } else {
    const linked = await linkOrCreateLead(admin, { ws, conversationId: convId as string, waPhone: phoneE164, body: bodyText });
    if ((linked.action === 'linked' || linked.action === 'created') && linked.leadName) who = linked.leadName;
  }
  const preview = bodyText || (mediaType ? `📎 ${mediaType === 'image' ? 'Photo' : mediaType === 'document' ? 'Document' : 'Attachment'}` : 'New message');
  await pushToWorkspace(admin, ws, { title: `${who} · Migrizo WhatsApp`, body: preview.slice(0, 140), url: '/', tag: `wa-${convId}` });

  return `message:in:${m.type || 'unknown'}`;
}

// --- routes --------------------------------------------------------------------------

/** Meta's check when the webhook is saved: echo hub.challenge if the token matches. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const mode = url.searchParams.get('hub.mode');
  const tokenSent = url.searchParams.get('hub.verify_token');
  const challenge = url.searchParams.get('hub.challenge');
  const expected = metaVerifyToken();
  if (mode === 'subscribe' && challenge && expected && tokenSent === expected) {
    return new NextResponse(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  if (!mode) {
    return NextResponse.json({
      ok: true,
      endpoint: 'meta whatsapp webhook',
      appSecretConfigured: !!process.env.META_APP_SECRET,
      tokenConfigured: !!process.env.META_ACCESS_TOKEN,
      phoneNumberId: phoneNumberId(),
    });
  }
  return NextResponse.json({ ok: false, error: 'verify_failed' }, { status: 403 });
}

export async function POST(req: Request) {
  let rawBody: string;
  try { rawBody = await req.text(); } catch { return NextResponse.json({ ok: false }, { status: 400 }); }

  const admin = createAdminClient();
  const sig = req.headers.get('x-hub-signature-256');
  if (!metaSignatureOk(rawBody, sig)) {
    await logAttempt(admin, { ok: false, reason: process.env.META_APP_SECRET ? 'meta_signature_mismatch' : 'meta_no_app_secret', sigPresent: !!sig, bodyPreview: rawBody });
    return NextResponse.json({ ok: false, error: 'bad_signature' }, { status: 401 });
  }

  let payload: MetaPayload;
  try { payload = JSON.parse(rawBody) as MetaPayload; } catch { return NextResponse.json({ ok: true, ignored: 'bad_json' }); }
  if (!admin) return NextResponse.json({ ok: true, ignored: 'not_configured' });

  try {
    const { data: ws } = await admin.from('workspaces').select('id').order('created_at', { ascending: true }).limit(1).maybeSingle();
    if (!ws) return NextResponse.json({ ok: true, ignored: 'no_workspace' });

    const handled: string[] = [];
    for (const entry of payload.entry || []) {
      for (const change of entry.changes || []) {
        const v = change.value;
        if (change.field !== 'messages' || !v) continue;
        // Only our app's number (+44 7384 686480); the other number's events are not ours.
        if (v.metadata?.phone_number_id && v.metadata.phone_number_id !== phoneNumberId()) { handled.push('other_number'); continue; }

        for (const s of v.statuses || []) {
          const h = await handleStatus(admin, s);
          handled.push(h);
          // Ticks for Interakt's own sends are not ours: no log noise for them.
          if (!h.endsWith(':no_match')) await logAttempt(admin, { ok: true, reason: 'meta_signature', eventType: `meta_${s.status || 'status'}`, sigPresent: true, phone: s.recipient_id || null, handled: h });
        }
        for (const m of v.messages || []) {
          const h = await handleMessage(admin, m, ws.id);
          handled.push(h);
          if (h !== 'message:interakt_handles') await logAttempt(admin, { ok: true, reason: 'meta_signature', eventType: `meta_message_${m.type || 'unknown'}`, sigPresent: true, phone: m.from || null, handled: h });
        }
      }
    }
    return NextResponse.json({ ok: true, handled });
  } catch (e) {
    console.error('[meta webhook] unhandled', e);
    return NextResponse.json({ ok: true, error: 'logged' });
  }
}
