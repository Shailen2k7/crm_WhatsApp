'use client';

// =============================================================================
// THE PLANNER PAGE — phase 1 (16 Dec 2026).
// The Sales Planner in shadow mode: its next step for every open lead, and what
// actually happened since, so Shailen can compare it with the current rules.
// Plus the Qualifier (the 3 quick questions to people who never sent a CV).
// =============================================================================
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Compass, MessageSquare, Play, RefreshCw } from 'lucide-react';
import { api, Btn, Note, SectionCard, fmtWhen, num } from './broadcast-ui';
import { Tile, Toggle } from './ai-panel';
import { AgentsSection } from './agents-section';

interface Decision {
  leadId: string; convId: string; openKey: string; name: string;
  action: string; template: string; inDays: number; priority: 'high' | 'medium' | 'low';
  stage: string; reason: string; rulesCover: string; at: string; since: string[];
}
interface Run { at: string; ms: number; pool: number; due: number; decided: number; errors: string[] }
interface Overview {
  isAdmin: boolean; total: number; counts: Record<string, number>; byPriority: Record<string, number>; sameAsRules: number;
  lastRun: Run | null; runs: Run[]; usage: { day: string; calls: number; input: number; output: number; cached: number } | null;
  decisions: Decision[];
  qualifier: { exists: boolean; enabled: boolean; template: string; cap: number; templateReady: boolean; today: { day: string; built: number; sent: number; left: number } | null; totalAsked: number };
}

const ACTION_LABEL: Record<string, string> = {
  send_template: 'Send template', chase: 'Call-booking chase', qualify: 'Quick questions', ai_call: 'AI call', reply_now: 'Reply now',
  team: 'Team / Shailen', nurture: 'Nurture', wait: 'Wait', stop: 'Stop',
};
const ACTION_TONE: Record<string, [string, string]> = {
  reply_now: ['var(--amber-bg)', 'var(--amber)'], team: ['var(--amber-bg)', 'var(--amber)'],
  ai_call: ['var(--green-bg)', 'var(--green)'], chase: ['var(--green-bg)', 'var(--green)'], send_template: ['var(--teal-bg)', 'var(--teal-ink)'],
  qualify: ['var(--teal-bg)', 'var(--teal-ink)'], nurture: ['var(--surface-3)', 'var(--ink-2)'],
  wait: ['var(--surface-3)', 'var(--muted)'], stop: ['var(--surface-3)', 'var(--muted)'],
};
const PRIORITY_DOT: Record<string, string> = { high: 'var(--red)', medium: 'var(--amber)', low: 'var(--line)' };
const FILTERS = ['all', 'high', 'reply_now', 'team', 'ai_call', 'chase', 'send_template', 'qualify', 'nurture', 'wait', 'stop'];

const when = (d: Decision) => (d.inDays === 0 ? 'now' : `in ${d.inDays} day${d.inDays === 1 ? '' : 's'}`);

/** The page's own frame, or nothing at all when the plan is shown inside the Team page. */
function Shell({ embedded, isMobile, children }: { embedded?: boolean; isMobile: boolean; children: ReactNode }) {
  if (embedded) return <div style={{ display: 'grid', gap: 14, gridTemplateColumns: 'minmax(0,1fr)' }}>{children}</div>;
  return (
    <div style={{ flex: 1, minWidth: 0, overflowY: 'auto', background: 'var(--bg)' }}>
      <div style={{ maxWidth: 940, margin: '0 auto', padding: isMobile ? '14px 12px 90px' : '22px 22px 40px', display: 'grid', gap: 14, gridTemplateColumns: 'minmax(0,1fr)' }}>{children}</div>
    </div>
  );
}

export function PlannerPanel({ isMobile, onOpenChat, embedded }: { isMobile: boolean; onOpenChat: (key: string) => void; embedded?: boolean }) {
  const [ov, setOv] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('high');
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await api<Overview>(`/api/planner/overview?action=${filter}`);
    if (r.ok) { setOv(r); setError(null); } else setError(r.error || 'Could not load the planner.');
  }, [filter]);
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [load]);

  const runNow = async () => {
    setBusy('run');
    const r = await api<{ decided?: number; skipped?: string }>('/api/planner/run', { method: 'POST' });
    setBusy(null);
    if (!r.ok) setError(r.error || 'The run failed.');
    await load();
  };
  const switchQualifier = async (enabled: boolean) => {
    setBusy('qualifier');
    const r = await api('/api/planner/overview', { method: 'POST', body: JSON.stringify({ action: 'qualifier', enabled }) });
    setBusy(null);
    if (!r.ok) setError(r.error || 'That did not save.');
    await load();
  };

  if (!ov) {
    return <div style={{ flex: embedded ? undefined : 1, padding: embedded ? 0 : 22, color: 'var(--muted)', fontSize: 13 }}>{error ? <Note tone="error">{error}</Note> : 'Loading the plan…'}</div>;
  }
  const q = ov.qualifier;

  return (
    <Shell embedded={embedded} isMobile={isMobile}>
        <div style={{ display: embedded ? 'none' : 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ width: 40, height: 40, borderRadius: 12, background: 'var(--teal)', color: '#fff', display: 'grid', placeItems: 'center', flex: 'none' }}><Compass size={21} /></span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 780, color: 'var(--ink)' }}>Sales Planner <span style={{ fontSize: 11, fontWeight: 750, padding: '2px 8px', borderRadius: 99, background: 'var(--amber-bg)', color: 'var(--amber)', verticalAlign: 'middle' }}>Shadow mode</span></h2>
            <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 2 }}>
              Decides the best next step for every open lead. It sends nothing yet: compare its plan with what actually happened.
            </div>
          </div>
          {ov.isAdmin && <Btn small busy={busy === 'run'} onClick={runNow} title="Look at the changed leads now"><Play size={13} /> Run now</Btn>}
        </div>

        {error && <Note tone="error">{error}</Note>}
        {ov.lastRun?.errors?.length ? <Note tone="warn">Last run had problems: {ov.lastRun.errors.slice(0, 2).join(' · ')}</Note> : null}

        <div style={{ display: 'grid', gap: 10, gridTemplateColumns: `repeat(${isMobile ? 2 : 5}, minmax(0,1fr))` }}>
          <Tile label="Leads planned" value={ov.total} />
          <Tile label="High priority" value={ov.byPriority.high || 0} warn />
          <Tile label="Same step as rules" value={ov.sameAsRules} />
          <Tile label="New steps (no rule)" value={ov.total - ov.sameAsRules} />
          <Tile label="AI calls suggested" value={ov.counts.ai_call || 0} />
        </div>

        <SectionCard title="Harriet · quick questions" hint="Quiet leads whose eligibility nobody knows, and who never sent a CV, get one message (one every 24 minutes) asking their field and role, years of experience and highest qualification. Their answer gets the verdict from the Assistant, and eligible people go on the call-booking chase.">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: 'var(--ink-2)', lineHeight: 1.6 }}>
              Template <b>{q.template}</b>: {q.templateReady ? 'approved and synced' : 'not approved yet — it waits for it'} · up to {num(q.cap)} a day, 10am–7pm IST · asked so far {num(q.totalAsked)}
              {q.today ? ` · today ${num(q.today.sent)} sent, ${num(q.today.left)} in the list` : ''}
            </div>
            <Toggle on={q.enabled} disabled={!ov.isAdmin || busy === 'qualifier'} label="Qualifier" onClick={() => switchQualifier(!q.enabled)} />
          </div>
        </SectionCard>

        <AgentsSection onOpenChat={onOpenChat} />

        <SectionCard
          title="Oliver · the plan"
          right={<span style={{ display: 'inline-flex', gap: 4 }}>{ov.isAdmin && <Btn small kind="ghost" busy={busy === 'run'} onClick={runNow} title="Look at the changed leads now"><Play size={13} /></Btn>}<Btn small kind="ghost" onClick={load} title="Refresh"><RefreshCw size={13} /></Btn></span>}
          hint={ov.lastRun ? `Last run ${fmtWhen(ov.lastRun.at)}: looked at ${num(ov.lastRun.decided)} of ${num(ov.lastRun.due)} changed leads (${num(ov.lastRun.pool)} open). It runs every 10 minutes.` : 'It runs every 10 minutes.'}
        >
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
            {FILTERS.map((f) => (
              <button key={f} type="button" onClick={() => setFilter(f)}
                style={{ fontSize: 11.5, fontWeight: 700, padding: '5px 10px', borderRadius: 99, cursor: 'pointer', fontFamily: 'inherit', border: '1px solid var(--line)', background: filter === f ? 'var(--teal)' : 'var(--surface)', color: filter === f ? '#fff' : 'var(--ink-2)' }}>
                {f === 'all' ? `All · ${num(ov.total)}` : f === 'high' ? `High priority · ${num(ov.byPriority.high || 0)}` : `${ACTION_LABEL[f]} · ${num(ov.counts[f] || 0)}`}
              </button>
            ))}
          </div>
          {ov.decisions.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--muted)', padding: '4px 0' }}>Nothing here yet. The planner fills this in over its first few runs.</div>
          ) : (
            <div style={{ display: 'grid' }}>
              {ov.decisions.map((d, i) => {
                const tone = ACTION_TONE[d.action] || ACTION_TONE.wait;
                return (
                  <div key={d.leadId} style={{ display: 'grid', gap: 4, borderTop: i ? '1px solid var(--line)' : 0, padding: '10px 2px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <span title={`${d.priority} priority`} style={{ width: 8, height: 8, borderRadius: 99, background: PRIORITY_DOT[d.priority], flex: 'none' }} />
                      <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name}</span>
                      <span style={{ fontSize: 10.5, fontWeight: 750, padding: '2px 7px', borderRadius: 99, background: tone[0], color: tone[1], flex: 'none' }}>
                        {ACTION_LABEL[d.action] || d.action}{d.template ? ` · ${d.template}` : ''} · {when(d)}
                      </span>
                      <span style={{ fontSize: 11.5, color: 'var(--muted)', marginLeft: 'auto', flex: 'none' }}>{fmtWhen(d.at)}</span>
                      <button type="button" onClick={() => onOpenChat(d.openKey)} title="Open chat" style={{ border: 0, background: 'transparent', color: 'var(--teal-ink)', cursor: 'pointer', padding: 2, flex: 'none' }}><MessageSquare size={15} /></button>
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--ink-2)', lineHeight: 1.5 }}>{d.reason}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                      {d.stage.replace(/_/g, ' ')} · {d.rulesCover === 'none' ? 'no current rule does this' : `rules already do this (${d.rulesCover})`} · since: {d.since.length ? d.since.join(', ') : 'nothing yet'}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </SectionCard>

        {ov.usage && (
          <div style={{ fontSize: 11.5, color: 'var(--muted)', textAlign: 'center' }}>
            Today: {num(ov.usage.calls)} planner calls · {num(ov.usage.input + ov.usage.cached)} tokens read ({num(ov.usage.cached)} from cache) · {num(ov.usage.output)} written
          </div>
        )}
    </Shell>
  );
}
