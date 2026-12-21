'use client';

import { useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { LogOut, Moon, Sun, RefreshCw } from 'lucide-react';
import type { RelayUser, Workspace } from '@/lib/types';
import { NotificationPanel } from './notification-panel';
import { AutomationCenter } from './automation-center';
import { ProviderCard } from './provider-card';

/**
 * Phase 1 settings double as a diagnostics page: whether the shared database is
 * actually live, how many leads came through, which project we are pointed at.
 * That is what you want visible while testing, so it is here on purpose.
 */
export function SettingsPanel({
  user,
  workspace,
  role,
  leadCount,
  live,
  theme,
  onToggleTheme,
  onOpenChat,
}: {
  user: RelayUser;
  workspace: Workspace;
  role: 'admin' | 'member';
  leadCount: number;
  live: boolean;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  /** Opens a lead's chat from the Automation lists. */
  onOpenChat?: (key: string) => void;
}) {
  const [signingOut, setSigningOut] = useState(false);
  // General settings, or the Automation section. Remembered on this browser
  // only — a convenience, never anything that matters if it is lost.
  const [section, setSection] = useState<'general' | 'automation'>('general');
  useEffect(() => {
    try { if (localStorage.getItem('relay.settings.section') === 'automation') setSection('automation'); } catch { /* private window */ }
  }, []);
  const pickSection = (s: 'general' | 'automation') => {
    setSection(s);
    try { localStorage.setItem('relay.settings.section', s); } catch { /* private window */ }
  };
  const [log, setLog] = useState<WebhookLogRow[] | null>(null);
  const [interakt, setInterakt] = useState<InteraktState | null>(null);
  const [testing, setTesting] = useState(false);
  const [logErr, setLogErr] = useState<string | null>(null);
  const supabaseRef = useMemo(() => createClient(), []);

  // Every call Interakt makes — accepted or rejected — so "did the provider
  // even reach us?" is answerable here instead of in hosting logs.
  const loadLog = useMemo(
    () => async () => {
      const { data, error } = await supabaseRef
        .from('relay_webhook_log')
        .select('*')
        .order('received_at', { ascending: false })
        .limit(200);
      if (error) { setLogErr(error.message); setLog([]); return; }
      setLogErr(null);
      setLog((data || []) as WebhookLogRow[]);
    },
    [supabaseRef]
  );

  useEffect(() => { loadLog(); }, [loadLog]);

  // Proves the API key works without messaging anybody — see the route.
  async function testInterakt() {
    setTesting(true);
    try {
      const r = await fetch('/api/whatsapp/test-connection');
      setInterakt(await r.json());
    } catch {
      setInterakt({ ok: false, state: 'unreachable', detail: 'Could not run the test.' });
    } finally {
      setTesting(false);
    }
  }
  useEffect(() => { testInterakt(); }, []);

  async function signOut() {
    setSigningOut(true);
    const supabase = createClient();
    await supabase.auth.signOut();
    window.location.href = '/login';
  }

  const projectRef = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace('https://', '').split('.')[0];
  const wabaNumber = process.env.NEXT_PUBLIC_WABA_NUMBER || '';

  return (
    <div style={{ flex: 1, overflowY: 'auto', background: 'var(--bg)' }}>
      <div style={{ maxWidth: section === 'automation' ? 860 : 620, margin: '0 auto', padding: '32px 16px 60px' }}>
        <h1 style={{ fontSize: 20, fontWeight: 700, margin: '0 0 4px' }}>Settings</h1>
        <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 18px' }}>Migrizo WhatsApp</p>

        <div role="tablist" style={{ display: 'inline-flex', gap: 2, padding: 3, borderRadius: 11, background: 'var(--surface-3)', marginBottom: 22 }}>
          {(['general', 'automation'] as const).map((id) => (
            <button
              key={id}
              role="tab"
              aria-selected={section === id}
              onClick={() => pickSection(id)}
              style={{
                padding: '7px 16px', borderRadius: 9, border: 0, cursor: 'pointer', fontSize: 13, fontWeight: 600,
                background: section === id ? 'var(--surface)' : 'transparent',
                color: section === id ? 'var(--ink)' : 'var(--muted)',
                boxShadow: section === id ? 'var(--shadow-sm)' : 'none',
              }}
            >
              {id === 'general' ? 'General' : 'Automation'}
            </button>
          ))}
        </div>

        {section === 'automation' ? <AutomationCenter onOpenChat={onOpenChat} /> : (<>

        <Card title="Connection">
          <Row label="Database" value={<Status ok={true} text="Connected" />} />
          <Row label="Live updates" value={<Status ok={live} text={live ? 'Subscribed' : 'Connecting…'} />} />
          <Row label="Supabase project" value={<Mono>{projectRef || 'not set'}</Mono>} />
          <Row label="Leads loaded" value={<strong>{leadCount.toLocaleString('en-IN')}</strong>} />
          <Row
            label="WhatsApp number"
            value={wabaNumber ? <strong>{wabaNumber}</strong> : <span style={{ color: 'var(--muted)' }}>set NEXT_PUBLIC_WABA_NUMBER</span>}
          />
          <Row
            label="Interakt API"
            value={
              interakt
                ? <Status ok={!!interakt.ok} text={interakt.ok ? 'Connected' : interakt.state === 'unauthorized' ? 'Bad API key' : interakt.state} />
                : <Status ok={false} text={testing ? 'Testing…' : '—'} />
            }
          />
          <Row
            label="Webhook URL"
            value={<Mono>chat.migrizo.com/api/whatsapp/webhook</Mono>}
          />
          {interakt && !interakt.ok && (
            <div style={{ fontSize: 11.5, color: 'var(--amber)', lineHeight: 1.5, paddingTop: 6 }}>
              {interakt.detail}
            </div>
          )}
          <div style={{ paddingTop: 9 }}>
            <button
              onClick={testInterakt}
              disabled={testing}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 12px', borderRadius: 8, border: '1px solid var(--line)', background: 'var(--surface-2)', fontSize: 11.5, fontWeight: 600, cursor: 'pointer' }}
            >
              <RefreshCw size={12} /> {testing ? 'Testing…' : 'Test Interakt connection'}
            </button>
          </div>
        </Card>

        <ProviderCard isAdmin={role === 'admin'} />

        {/* Answers "why are my ticks not blue?" without anyone reading logs:
            if Interakt never sends a read event, no UI can show a read tick. */}
        <NotificationPanel />

        <Card title="Delivery receipts">
          {(() => {
            const rows = log || [];
            const count = (suffix: string) => rows.filter((r) => (r.event_type || '').endsWith(suffix)).length;
            const sent = count('_sent'), delivered = count('_delivered'), read = count('_read'), failed = count('_failed');
            const received = rows.filter((r) => r.event_type === 'message_received').length;
            const anyStatus = sent + delivered + read + failed;
            return (
              <>
                <Row label="Inbound messages seen" value={<strong>{received}</strong>} />
                <Row label="Sent receipts" value={<strong>{sent}</strong>} />
                <Row label="Delivered receipts" value={<strong>{delivered}</strong>} />
                <Row label="Read receipts" value={<strong style={{ color: read > 0 ? '#34B7F1' : 'var(--muted)' }}>{read}</strong>} />
                {failed > 0 && <Row label="Failed" value={<strong style={{ color: 'var(--red)' }}>{failed}</strong>} />}
                <div style={{ fontSize: 11.8, color: 'var(--muted)', lineHeight: 1.6, paddingTop: 9 }}>
                  {rows.length === 0
                    ? 'No webhook traffic recorded yet.'
                    : anyStatus === 0
                    ? 'Interakt has sent NO delivery or read receipts — only incoming messages. Blue ticks are impossible until it does. Interakt documents receipts for template messages; ask their support to enable them for session messages on your plan.'
                    : read === 0
                    ? 'Delivery receipts are arriving but no READ receipts yet. Either nobody has opened a message, or their WhatsApp has read receipts switched off.'
                    : 'Read receipts are arriving — blue ticks will show as recipients open your messages.'}
                </div>
                <div style={{ fontSize: 11, color: 'var(--muted)', paddingTop: 6 }}>
                  Based on the last {rows.length} webhook events.
                </div>
              </>
            );
          })()}
        </Card>

        <Card title="Webhook activity">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>
              The 15 most recent calls from Interakt.
            </span>
            <button
              onClick={loadLog}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '5px 10px', borderRadius: 8, border: '1px solid var(--line)', background: 'var(--surface-2)', fontSize: 11.5, fontWeight: 600, cursor: 'pointer' }}
            >
              <RefreshCw size={12} /> Refresh
            </button>
          </div>

          {logErr && (
            <div style={{ fontSize: 12, color: 'var(--amber)', lineHeight: 1.55, padding: '8px 0' }}>
              Could not read the log ({logErr}). Run migration <code>101_relay_webhook_log.sql</code> in Supabase.
            </div>
          )}

          {log && log.length === 0 && !logErr && (
            <div style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.6, padding: '10px 0' }}>
              <strong style={{ color: 'var(--ink-2)' }}>Interakt has never called this endpoint.</strong>
              <br />
              Not a signature problem — nothing is arriving at all. Check that the webhook URL is
              saved in Interakt, that incoming-message events are switched on, and that your
              Interakt plan includes webhooks (Growth or Advanced — Starter does not).
            </div>
          )}

          {log && log.slice(0, 15).map((r) => (
            <div key={r.id} style={{ display: 'flex', gap: 9, alignItems: 'flex-start', padding: '7px 0', borderTop: '1px solid var(--line-2)' }}>
              <span style={{ width: 7, height: 7, borderRadius: 99, background: r.ok ? 'var(--teal)' : 'var(--red)', marginTop: 5, flex: 'none' }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ink-2)' }}>
                  {r.event_type || r.reason}
                  {r.phone && <span style={{ fontWeight: 400, color: 'var(--muted)' }}> · {r.phone}</span>}
                </div>
                <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 1 }}>
                  {new Date(r.received_at).toLocaleString('en-IN')} · {r.ok ? (r.handled || r.reason) : r.reason}
                  {!r.sig_present && ' · no signature header'}
                </div>
              </div>
            </div>
          ))}
        </Card>

        <Card title="Account">
          <Row label="Signed in as" value={user.email} />
          <Row label="Name" value={user.name} />
          <Row label="Workspace" value={workspace.name} />
          <Row label="Role" value={role === 'admin' ? 'Admin' : 'Member'} />
        </Card>

        <Card title="Appearance">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '9px 0' }}>
            <span style={{ fontSize: 13, color: 'var(--ink-2)' }}>Theme</span>
            <button
              onClick={onToggleTheme}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 7,
                padding: '7px 13px',
                borderRadius: 9,
                border: '1px solid var(--line)',
                background: 'var(--surface-2)',
                fontSize: 12.5,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
              {theme === 'dark' ? 'Light' : 'Dark'}
            </button>
          </div>
        </Card>

        <button
          onClick={signOut}
          disabled={signingOut}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 8,
            padding: '10px 17px',
            borderRadius: 9,
            border: '1px solid var(--line)',
            background: 'var(--surface)',
            color: 'var(--red)',
            fontSize: 13,
            fontWeight: 600,
            cursor: 'pointer',
            marginTop: 8,
          }}
        >
          <LogOut size={15} />
          {signingOut ? 'Signing out…' : 'Sign out'}
        </button>
        </>)}
      </div>
    </div>
  );
}

interface InteraktState {
  ok: boolean;
  state: string;
  detail?: string;
  httpStatus?: number;
}

interface WebhookLogRow {
  id: string;
  received_at: string;
  ok: boolean;
  reason: string;
  event_type: string | null;
  sig_present: boolean;
  phone: string | null;
  handled: string | null;
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section
      style={{
        background: 'var(--surface)',
        border: '1px solid var(--line)',
        borderRadius: 13,
        padding: '16px 18px',
        marginBottom: 16,
        boxShadow: 'var(--shadow)',
      }}
    >
      <div style={{ fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', color: 'var(--muted)', marginBottom: 9 }}>
        {title}
      </div>
      {children}
    </section>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, padding: '7px 0', borderTop: '1px solid var(--line-2)' }}>
      <span style={{ fontSize: 13, color: 'var(--muted)', flex: 'none' }}>{label}</span>
      <span style={{ fontSize: 13, color: 'var(--ink-2)', textAlign: 'right', wordBreak: 'break-word' }}>{value}</span>
    </div>
  );
}

function Status({ ok, text }: { ok: boolean; text: string }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
      <span
        style={{
          width: 7,
          height: 7,
          borderRadius: 99,
          background: ok ? 'var(--teal)' : 'var(--amber)',
          animation: ok ? undefined : 'pulseDot 1.6s ease-in-out infinite',
        }}
      />
      {text}
    </span>
  );
}

function Mono({ children }: { children: React.ReactNode }) {
  return <code style={{ fontSize: 12, fontFamily: 'ui-monospace, SFMono-Regular, monospace' }}>{children}</code>;
}
