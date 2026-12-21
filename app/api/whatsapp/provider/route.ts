// =============================================================================
// WHATSAPP PROVIDER SWITCH — Settings → WhatsApp provider.
// GET  : the current switch, and (with ?check=1) a read-only test of Meta.
// POST : admin only. { mode: 'interakt' | 'meta', testPhones: ['+44…'] }
// The change applies within 30 seconds; no redeploy.
// =============================================================================
import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { PROVIDER_KEY, parseSetting, providerSetting, clearProviderCache, metaReady } from '@/lib/whatsapp-provider';
import { metaCheck, phoneNumberId } from '@/lib/meta-wa';
import { toE164 } from '@/lib/phone';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function member() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: NextResponse.json({ ok: false, error: 'Not signed in.' }, { status: 401 }) };
  const { data: m } = await supabase.from('workspace_members')
    .select('workspace_id, role, status').eq('user_id', user.id).maybeSingle();
  if (!m || m.status !== 'active') return { error: NextResponse.json({ ok: false, error: 'No active workspace membership.' }, { status: 403 }) };
  return { user, ws: m.workspace_id as string, role: m.role as string };
}

export async function GET(req: Request) {
  const who = await member();
  if ('error' in who) return who.error;
  const setting = await providerSetting(true);
  const check = new URL(req.url).searchParams.get('check') === '1' ? await metaCheck() : null;
  return NextResponse.json({
    ok: true,
    setting,
    meta: {
      tokenSet: metaReady(),
      appSecretSet: !!process.env.META_APP_SECRET,
      phoneNumberId: phoneNumberId(),
      webhook: 'chat.migrizo.com/api/whatsapp/webhook-meta',
      check,
    },
    interakt: { keySet: !!process.env.INTERAKT_API_KEY },
  });
}

export async function POST(req: Request) {
  const who = await member();
  if ('error' in who) return who.error;
  if (who.role !== 'admin') return NextResponse.json({ ok: false, error: 'Only an admin can change the WhatsApp provider.' }, { status: 403 });

  let body: { mode?: string; testPhones?: unknown } = {};
  try { body = await req.json(); } catch { /* handled below */ }
  const mode = body.mode === 'meta' ? 'meta' : body.mode === 'interakt' ? 'interakt' : null;
  if (!mode) return NextResponse.json({ ok: false, error: 'mode must be interakt or meta.' }, { status: 400 });
  if (mode === 'meta' && !metaReady()) {
    return NextResponse.json({ ok: false, error: 'Add META_ACCESS_TOKEN in Netlify first. Staying on Interakt.' }, { status: 400 });
  }

  const phones = (Array.isArray(body.testPhones) ? body.testPhones : [])
    .map((p) => toE164(String(p)))
    .filter((p): p is string => !!p)
    .slice(0, 10);
  const setting = parseSetting({ mode, testPhones: phones, changedAt: new Date().toISOString(), changedBy: who.user.email || who.user.id });

  const admin = createAdminClient();
  if (!admin) return NextResponse.json({ ok: false, error: 'Database not configured.' }, { status: 500 });
  const { error } = await admin.from('relay_settings').upsert(
    { workspace_id: who.ws, key: PROVIDER_KEY, value: JSON.stringify(setting), updated_at: new Date().toISOString() },
    { onConflict: 'workspace_id,key' },
  );
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  clearProviderCache();
  return NextResponse.json({ ok: true, setting });
}
