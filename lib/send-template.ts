// =============================================================================
// SHARED TEMPLATE SEND — one code path for every automated template message.
// -----------------------------------------------------------------------------
// Used by the new-lead rule and the C1–C8 sequence engine. Inserts a normal
// relay_messages row first (so the send appears in the chat thread with ticks,
// exactly like a human send), then calls Interakt, then records the outcome.
//
// Carries the same self-healing as manual sends:
//   * variable count learned from Interakt's rejection and retried
//   * body rendered from the registered wording so the thread shows real text
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendTemplate, type CallLimits } from '@/lib/interakt';
import { CALL_TIMEOUT_MS, type RunContext } from '@/lib/automation/run-context';
import { RELAY_BUCKET } from '@/lib/files';
import { headerDocAt, templateHeaderDoc } from '@/lib/template-header';
import { clientBlock } from '@/lib/clients';
import { manualLeadBlock } from '@/lib/manual-leads';

export function firstNameOf(fullName: string | null | undefined): string {
  const n = (fullName || '').trim().split(/\s+/)[0];
  return n || 'there';
}

export function visaLabelOf(visaType: string | null | undefined): string {
  const v = (visaType || '').toLowerCase();
  return v.includes('ifv') || v.includes('innovator') ? 'Innovator Founder Visa' : 'Global Talent Visa';
}

export async function sendTemplateToLead(
  admin: SupabaseClient,
  args: {
    workspaceId: string;
    conversationId: string;
    phoneE164: string;
    templateName: string;
    language: string;
    lead: { full_name?: string | null; visa_type?: string | null };
    /** Exact values for {{1}}, {{2}}…, when the template's variables are not the usual name / visa. */
    values?: string[];
    /** Send this file as the header PDF instead of the template's own (shared asset folders only). */
    headerPath?: string;
  },
  /** The automation run, when called from one: bounds the provider call and caches wording. */
  ctx?: RunContext,
): Promise<{ ok: boolean; messageId: string | null; error: string | null; timedOut: boolean }> {
  const { workspaceId: ws, conversationId, phoneE164, templateName, language, lead } = args;
  const limits: CallLimits | undefined = ctx ? { timeoutMs: CALL_TIMEOUT_MS, signal: ctx.signal } : undefined;

  // Before anything is written or sent: never to a paying client, whatever rule asked.
  const block = await clientBlock(admin, ws, { conversationId, phoneE164 }, ctx?.cache);
  if (block) return { ok: false, messageId: null, error: block, timedOut: false };

  const candidates = args.values?.length ? args.values : [firstNameOf(lead.full_name), visaLabelOf(lead.visa_type), 'Migrizo'];
  const pad = (n: number) => Array.from({ length: n }, (_, i) => candidates[i] || candidates[0] || 'Migrizo');

  // A run sending twenty C1s used to read the same template row twenty times.
  type TplRow = { id: string; body: string | null; variable_count: number | null } | null;
  const cacheKey = `tpl:${ws}:${templateName}`;
  let tplRow: TplRow;
  if (ctx?.cache.has(cacheKey)) {
    tplRow = ctx.cache.get(cacheKey) as TplRow;
  } else {
    const { data } = await admin
      .from('relay_templates')
      .select('id, body, variable_count')
      .eq('workspace_id', ws)
      .eq('name', templateName)
      .maybeSingle();
    tplRow = data as TplRow;
    ctx?.cache.set(cacheKey, tplRow);
  }

  // Nor a CV request to someone the team added by hand.
  const manual = await manualLeadBlock(admin, conversationId, templateName, tplRow?.body);
  if (manual) return { ok: false, messageId: null, error: manual, timedOut: false };

  let values = pad(tplRow?.variable_count ?? 0);
  const renderBody = (vals: string[]) =>
    tplRow?.body
      ? tplRow.body.replace(/\{\{\s*(\d+)\s*\}\}/g, (_m: string, n: string) => vals[Number(n) - 1] || '')
      : `Template “${templateName}”`;

  // A template approved with a PDF header (gtv_e1) cannot go without its file:
  // send a short-lived link to the one in Files → template headers.
  const headerDoc = (args.headerPath ? await headerDocAt(admin, RELAY_BUCKET, args.headerPath) : null)
    ?? await templateHeaderDoc(admin, RELAY_BUCKET, templateName);
  let header: { headerValues?: string[]; fileName?: string } = {};
  if (headerDoc) {
    const { data: signed } = await admin.storage.from(RELAY_BUCKET).createSignedUrl(headerDoc.path, 3600);
    if (signed?.signedUrl) header = { headerValues: [signed.signedUrl], fileName: headerDoc.name };
  }

  const { data: msg } = await admin
    .from('relay_messages')
    .insert({
      workspace_id: ws, conversation_id: conversationId, direction: 'out',
      body: renderBody(values), template_name: templateName, template_language: language,
      template_values: { bodyValues: values }, status: 'queued', sent_by: null,
      ...(header.headerValues && headerDoc ? {
        media_path: headerDoc.path, media_name: headerDoc.name, media_mime: headerDoc.mime,
        media_size: headerDoc.size, media_type: 'document',
      } : {}),
    })
    .select('id')
    .single();
  if (!msg) return { ok: false, messageId: null, error: 'Could not save the message row.', timedOut: false };

  let result = await sendTemplate({ phoneE164, templateName, ...header, languageCode: language, bodyValues: values, callbackData: msg.id, limits });

  // Wrong number of values? Interakt names the right one — learn it, retry once.
  if (!result.ok) {
    const m = /expected number of values (?:are|is)\s*(\d+)/i.exec(result.detail || '');
    if (m) {
      values = pad(Number(m[1]));
      if (tplRow?.id) {
        await admin.from('relay_templates')
          .update({ variable_count: Number(m[1]), updated_at: new Date().toISOString() })
          .eq('id', tplRow.id);
        ctx?.cache.set(cacheKey, { ...tplRow, variable_count: Number(m[1]) });
      }
      await admin.from('relay_messages')
        .update({ body: renderBody(values), template_values: { bodyValues: values } })
        .eq('id', msg.id);
      result = await sendTemplate({ phoneE164, templateName, ...header, languageCode: language, bodyValues: values, callbackData: msg.id, limits });
    }
  }

  // A TIMEOUT IS NOT A FAILURE. Interakt may have accepted the message and
  // simply answered slowly, in which case WhatsApp delivers it and the webhook
  // later stamps this row sent/delivered (it matches on callbackData = this
  // row's id). Recording it as 'failed' would invite a retry and a duplicate
  // message to the customer. So it stays 'queued', tagged 'timeout', until the
  // webhook tells us the truth.
  const timedOut = !result.ok && result.code === 'timeout';

  await admin.from('relay_messages').update({
    status: result.ok ? 'sent' : timedOut ? 'queued' : 'failed',
    provider_msg_id: result.providerMsgId || null,
    error_code: result.ok ? null : result.code || 'unknown',
    error_detail: result.ok ? null : (result.detail || '').slice(0, 500),
    updated_at: new Date().toISOString(),
  }).eq('id', msg.id);

  return { ok: result.ok, messageId: msg.id, error: result.ok ? null : result.detail || 'send failed', timedOut };
}
