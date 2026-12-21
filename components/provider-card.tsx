'use client';

// Settings → WhatsApp provider. Admins choose who sends: Interakt or Meta
// directly. Test phones go through Meta even while everyone else stays on
// Interakt, so the new path is proved on our own phones first.

import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';

interface ProviderState {
  setting: { mode: 'interakt' | 'meta'; testPhones: string[]; changedAt?: string | null; changedBy?: string | null };
  meta: { tokenSet: boolean; appSecretSet: boolean; phoneNumberId: string; webhook: string; check: { ok: boolean; detail: string; number?: string; quality?: string } | null };
  interakt: { keySet: boolean };
}

const btn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 12px', borderRadius: 8,
  border: '1px solid var(--line)', background: 'var(--surface-2)', fontSize: 11.5, fontWeight: 600, cursor: 'pointer',
};

export function ProviderCard({ isAdmin }: { isAdmin: boolean }) {
  const [state, setState] = useState<ProviderState | null>(null);
  const [phones, setPhones] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function load(check = false) {
    setBusy(true);
    try {
      const r = await fetch(`/api/whatsapp/provider${check ? '?check=1' : ''}`);
      const j = await r.json();
      if (j.ok) { setState(j); setPhones((j.setting.testPhones || []).join(', ')); }
      else setMsg(j.error || 'Could not load.');
    } catch { setMsg('Could not load.'); }
    finally { setBusy(false); }
  }
  useEffect(() => { load(true); }, []);

  async function save(mode: 'interakt' | 'meta') {
    if (mode === 'meta' && !window.confirm('Send ALL WhatsApp messages through Meta directly from now on?\n\nYou can switch back to Interakt here at any time.')) return;
    setBusy(true); setMsg(null);
    try {
      const r = await fetch('/api/whatsapp/provider', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, testPhones: phones.split(/[,\s]+/).filter(Boolean) }),
      });
      const j = await r.json();
      setMsg(j.ok ? `Saved. ${j.setting.mode === 'meta' ? 'Everyone' : 'Everyone except the test phones'} now goes through ${j.setting.mode === 'meta' ? 'Meta' : 'Interakt'} (within 30 seconds).` : j.error);
      await load(false);
    } catch { setMsg('Could not save.'); }
    finally { setBusy(false); }
  }

  const s = state?.setting;
  const check = state?.meta.check;
  const row = (label: string, value: React.ReactNode) => (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, padding: '7px 0', borderTop: '1px solid var(--line-2)' }}>
      <span style={{ fontSize: 13, color: 'var(--muted)', flex: 'none' }}>{label}</span>
      <span style={{ fontSize: 13, color: 'var(--ink-2)', textAlign: 'right', wordBreak: 'break-word' }}>{value}</span>
    </div>
  );

  return (
    <section style={{ background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 13, padding: '16px 18px', marginBottom: 16, boxShadow: 'var(--shadow)' }}>
      <div style={{ fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', color: 'var(--muted)', marginBottom: 9 }}>WhatsApp provider</div>
      {row('Sending through', s ? <strong>{s.mode === 'meta' ? 'Meta (direct)' : 'Interakt'}</strong> : '…')}
      {row('Test phones on Meta', s?.testPhones.length ? s.testPhones.join(', ') : <span style={{ color: 'var(--muted)' }}>none</span>)}
      {row('Meta connection', !state ? '…' : !state.meta.tokenSet ? <span style={{ color: 'var(--amber)' }}>META_ACCESS_TOKEN not set</span>
        : check ? (check.ok ? `${check.detail} ${check.number || ''}${check.quality ? ` · quality ${check.quality}` : ''}` : <span style={{ color: 'var(--amber)' }}>{check.detail}</span>) : 'not checked')}
      {row('Meta webhook', state ? (state.meta.appSecretSet ? state.meta.webhook : <span style={{ color: 'var(--amber)' }}>META_APP_SECRET not set</span>) : '…')}
      {s?.changedAt && row('Last changed', `${new Date(s.changedAt).toLocaleString('en-GB')}${s.changedBy ? ` · ${s.changedBy}` : ''}`)}

      {isAdmin && (
        <div style={{ paddingTop: 10, display: 'grid', gap: 8 }}>
          <label style={{ fontSize: 12, color: 'var(--muted)' }}>
            Test phones (go through Meta while everyone else stays on Interakt), e.g. +447700900123
            <input value={phones} onChange={(e) => setPhones(e.target.value)} placeholder="+91…, +44…"
              style={{ width: '100%', marginTop: 4, padding: '7px 9px', borderRadius: 8, border: '1px solid var(--line)', background: 'var(--surface-2)', fontSize: 12.5 }} />
          </label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button style={btn} disabled={busy} onClick={() => save('interakt')}>Use Interakt (save test phones)</button>
            <button style={{ ...btn, borderColor: 'var(--teal)' }} disabled={busy || !state?.meta.tokenSet} onClick={() => save('meta')}>Use Meta for everyone</button>
            <button style={btn} disabled={busy} onClick={() => load(true)}><RefreshCw size={12} /> Check Meta</button>
          </div>
        </div>
      )}
      {msg && <div style={{ fontSize: 11.5, color: 'var(--ink-2)', lineHeight: 1.5, paddingTop: 8 }}>{msg}</div>}
    </section>
  );
}
