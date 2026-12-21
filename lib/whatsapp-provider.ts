// =============================================================================
// WHICH WHATSAPP PROVIDER SENDS — Interakt or Meta directly.
// -----------------------------------------------------------------------------
// One switch, stored in relay_settings (key "whatsapp_provider"), changed from
// Settings → WhatsApp provider. No redeploy: every send reads it (cached 30s).
//
//   mode "interakt"  every send goes through Interakt, exactly as before.
//                    testPhones still go through Meta, so the new path can be
//                    proved on our own phones while customers see no change.
//   mode "meta"      every send goes to Meta's Cloud API directly.
//
// SAFETY: if Meta is chosen but its token is missing, sends stay on Interakt.
// Going back is the same switch: flip to Interakt and the next send uses it.
//
// The webhooks use the same answer, per phone, so a customer's message is
// stored ONCE: by the Interakt webhook when their sends go via Interakt, by the
// Meta webhook when they go via Meta.
// =============================================================================
import { createAdminClient } from '@/lib/supabase/admin';

export type ProviderMode = 'interakt' | 'meta';
export interface ProviderSetting { mode: ProviderMode; testPhones: string[]; changedAt?: string | null; changedBy?: string | null }

export const PROVIDER_KEY = 'whatsapp_provider';
const DEFAULT: ProviderSetting = { mode: 'interakt', testPhones: [] };

let cache: { at: number; value: ProviderSetting } | null = null;
const TTL_MS = 30_000;

/** True when the Meta credentials needed to send are present. */
export function metaReady(): boolean {
  return !!process.env.META_ACCESS_TOKEN;
}

export function parseSetting(raw: unknown): ProviderSetting {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const o = (v || {}) as Partial<ProviderSetting>;
    return {
      mode: o.mode === 'meta' ? 'meta' : 'interakt',
      testPhones: Array.isArray(o.testPhones) ? o.testPhones.map(String).filter((p) => /^\+\d{8,15}$/.test(p)) : [],
      changedAt: o.changedAt ?? null,
      changedBy: o.changedBy ?? null,
    };
  } catch {
    return { ...DEFAULT };
  }
}

/** The stored setting (cached 30 seconds). Any error means Interakt. */
export async function providerSetting(fresh = false): Promise<ProviderSetting> {
  if (!fresh && cache && Date.now() - cache.at < TTL_MS) return cache.value;
  let value: ProviderSetting = { ...DEFAULT };
  try {
    const admin = createAdminClient();
    if (admin) {
      const { data } = await admin.from('relay_settings').select('value').eq('key', PROVIDER_KEY).limit(1).maybeSingle();
      if (data) value = parseSetting(data.value);
    }
  } catch { /* keep the default: Interakt */ }
  cache = { at: Date.now(), value };
  return value;
}

/** Forget the cached value (after the switch is changed). */
export function clearProviderCache() { cache = null; }

function digits(p: string | null | undefined): string {
  return String(p || '').replace(/\D/g, '');
}

/** Which provider handles this phone right now. */
export async function providerFor(phoneE164: string | null | undefined): Promise<ProviderMode> {
  const s = await providerSetting();
  if (!metaReady()) return 'interakt';
  if (s.mode === 'meta') return 'meta';
  const d = digits(phoneE164);
  if (d && s.testPhones.some((t) => digits(t) === d)) return 'meta';
  return 'interakt';
}
