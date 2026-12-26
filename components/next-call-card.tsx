'use client';

// THE NEXT CALL, inside the chat (26 Dec 2026): when it is, and one place to cancel it.
import { useEffect, useState } from 'react';
import { CalendarClock, Loader2 } from 'lucide-react';

interface Call { id: string; startsAt: string; meetLink: string | null }
const when = (iso: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(iso));

export function NextCallCard({ leadId, phone, firstName }: { leadId: string | null; phone: string | null; firstName: string }) {
  const [call, setCall] = useState<Call | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState<'offer' | 'only' | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let gone = false;
    setCall(null); setAsking(false); setMsg(null); setBusy(null);
    if (!leadId && !phone) return;
    fetch(`/api/meetings/call?lead=${encodeURIComponent(leadId || '')}&phone=${encodeURIComponent(phone || '')}`, { cache: 'no-store' })
      .then((r) => r.json()).then((j) => { if (!gone && j?.ok) setCall(j.call); }).catch(() => undefined);
    return () => { gone = true; };
  }, [leadId, phone]);

  if (!call && !msg) return null;

  async function cancel(offer: boolean) {
    if (!call) return;
    setBusy(offer ? 'offer' : 'only'); setMsg(null);
    try {
      const res = await fetch('/api/meetings/call', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ meetingId: call.id, offer }) });
      const j = await res.json();
      if (j.ok) { setCall(null); setAsking(false); setMsg({ ok: true, text: j.emailed ? `Call cancelled. ${firstName} has been emailed.` : `Call cancelled. The email did not go, so please tell ${firstName}.` }); }
      else setMsg({ ok: false, text: j.error || 'Could not cancel. Please try again.' });
    } catch { setMsg({ ok: false, text: 'No answer from the server. Refresh and check before trying again.' }); }
    finally { setBusy(null); }
  }

  const btn = (bg: string, fg: string, border = 'transparent') => ({ width: '100%', minHeight: 40, borderRadius: 9, border: `1px solid ${border}`, background: bg, color: fg, fontSize: 12.5, fontWeight: 700, cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.7 : 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 } as const);
  const spin = <Loader2 size={13} style={{ animation: 'spin .8s linear infinite' }} />;

  return (
    <div style={{ margin: '12px 16px 0', border: '1px solid var(--line)', borderRadius: 12, padding: '10px 12px', background: 'var(--surface-2)' }}>
      {call && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <CalendarClock size={16} style={{ color: 'var(--teal)', flex: 'none' }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>Next call</div>
            <div style={{ fontSize: 12.8, fontWeight: 700, color: 'var(--ink)', lineHeight: 1.4 }}>{when(call.startsAt)}</div>
          </div>
          {!asking && <button onClick={() => { setAsking(true); setMsg(null); }} style={{ minHeight: 36, padding: '0 12px', borderRadius: 9, border: '1px solid var(--line)', background: 'var(--surface)', color: 'var(--red, #b91c1c)', fontSize: 12, fontWeight: 700, cursor: 'pointer', flex: 'none' }}>Cancel</button>}
        </div>
      )}
      {asking && call && (
        <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 7 }}>
          <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>{firstName} is told by email, and here if they wrote in the last 24 hours.</div>
          <button disabled={!!busy} onClick={() => void cancel(true)} style={btn('var(--teal)', '#fff')}>{busy === 'offer' && spin}Cancel and offer a new time</button>
          <button disabled={!!busy} onClick={() => void cancel(false)} style={btn('var(--surface)', 'var(--red, #b91c1c)', 'var(--line)')}>{busy === 'only' && spin}Cancel only</button>
          <button disabled={!!busy} onClick={() => setAsking(false)} style={btn('transparent', 'var(--muted)')}>Keep the call</button>
        </div>
      )}
      {msg && <div role="status" style={{ marginTop: call ? 8 : 0, fontSize: 12.3, fontWeight: 600, lineHeight: 1.45, color: msg.ok ? 'var(--ink-2)' : 'var(--red, #b91c1c)' }}>{msg.text}</div>}
    </div>
  );
}
