// =============================================================================
// PAYING CLIENTS NEVER GET AN AUTOMATIC MESSAGE (Shailen, 22 Dec 2026).
// -----------------------------------------------------------------------------
// Naveed, a client since August, booked a call and was sent the sales message
// "Your consultation call is booked". Each automation had its own idea of who a
// client is, and the call messages had none. This is the one answer, asked by
// the shared senders (lib/send-template.ts, lib/broadcast/send.ts) before every
// automatic template. Messages the team sends by hand are not affected.
//
// A client: stage Won or Invoice sent, or any payment recorded. Matched by lead
// AND by phone number, so a second record of the same person counts too.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';

export const CLIENT_LEAD_STAGES = ['won', 'invoice_sent'];
export const CLIENT_BLOCK = 'stopped — a paying client: no automatic messages';

export interface ClientList { leads: Set<string>; phones: Set<string> }
const last10 = (p: string | null | undefined) => (p || '').replace(/\D/g, '').slice(-10);

/** Every client, read once per run when a cache is given. Throws when it cannot be read: then nothing is sent. */
export async function loadClients(admin: SupabaseClient, ws: string, cache?: Map<string, unknown>): Promise<ClientList> {
  const key = `clients:${ws}`;
  const known = cache?.get(key) as ClientList | undefined;
  if (known) return known;
  const [staged, paid] = await Promise.all([
    admin.from('leads').select('id, phone').eq('workspace_id', ws).in('stage', CLIENT_LEAD_STAGES).limit(1000),
    admin.from('payments').select('lead_id, leads(phone)').eq('workspace_id', ws).eq('status', 'paid').limit(1000),
  ]);
  if (staged.error || paid.error) throw new Error(`clients: ${(staged.error || paid.error)!.message}`);
  const list: ClientList = { leads: new Set(), phones: new Set() };
  const add = (id: string | null, phone: string | null | undefined) => {
    if (id) list.leads.add(id);
    const p = last10(phone);
    if (p.length === 10) list.phones.add(p);
  };
  for (const l of (staged.data || []) as { id: string; phone: string | null }[]) add(l.id, l.phone);
  for (const p of (paid.data || []) as unknown as { lead_id: string | null; leads: { phone: string | null } | { phone: string | null }[] | null }[]) {
    add(p.lead_id, (Array.isArray(p.leads) ? p.leads[0] : p.leads)?.phone);
  }
  cache?.set(key, list);
  return list;
}

export const isClient = (list: ClientList, leadId: string | null | undefined, phone: string | null | undefined): boolean =>
  (!!leadId && list.leads.has(leadId)) || list.phones.has(last10(phone));

/** Why this chat must not get an automatic message, or null when it may. */
export async function clientBlock(
  admin: SupabaseClient, ws: string, to: { conversationId: string; phoneE164: string }, cache?: Map<string, unknown>,
): Promise<string | null> {
  try {
    const [list, conv] = await Promise.all([
      loadClients(admin, ws, cache),
      admin.from('relay_conversations').select('lead_id').eq('id', to.conversationId).maybeSingle(),
    ]);
    if (conv.error) throw new Error(conv.error.message);
    return isClient(list, (conv.data as { lead_id: string | null } | null)?.lead_id, to.phoneE164) ? CLIENT_BLOCK : null;
  } catch (e) {
    return `could not check whether they are a client (${e instanceof Error ? e.message.slice(0, 80) : 'failed'})`;
  }
}
