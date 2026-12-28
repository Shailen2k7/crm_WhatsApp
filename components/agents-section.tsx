'use client';

// =============================================================================
// THE AGENTS ON THE PLANNER PAGE — phase 2 (16 Dec 2026).
// Shailen's to-dos (promised callbacks from call notes, unanswered messages),
// the Show-up & After-call and Nurture switches, the Coach's daily report, and
// what the agents did.
// =============================================================================
import { useCallback, useEffect, useState } from 'react';
import { Check, GraduationCap, MessageSquare, RefreshCw, Sparkles } from 'lucide-react';
import { api, Btn, Note, SectionCard, fmtWhen, num } from './broadcast-ui';
import { Toggle } from './ai-panel';

interface Rule { key: string; exists: boolean; enabled: boolean; cap: number; today: number }
interface Todo { leadId: string; conv: string | null; name: string; what: string; meetingId: string; at: string }
interface Act { at: string; agent: string; name: string; conv: string | null; leadId: string | null; note: string }
interface Coach {
  at: string; day: string; headline: string; story: string; wins: string[];
  leaks: { problem: string; evidence: string; fix: string; owner: string }[];
  templates: string[]; focus: string[]; numbers: Record<string, number | string>;
}
interface Data {
  isAdmin: boolean; rules: Rule[]; todo: Todo[]; activity: Act[];
  nurture: { day: string; built: number; sent: number; left: number; sample: { name: string; template: string; reason: string }[] } | null;
  coach: Coach | null; notesRead: number;
  usage: { calls: number; input: number; output: number; cached: number } | null;
  costs: { today: { assistant: number; agents: number; oliver: number; total: number }; days: { day: string; total: number }[] } | null;
}

const AGENT_LABEL: Record<string, string> = { showup: 'No-show rescue', aftercall: 'After-call', nurture: 'Nurture', coach: 'Coach' };

export function AgentsSection({ onOpenChat }: { onOpenChat: (key: string) => void }) {
  const [d, setD] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await api<Data>('/api/agents/overview');
    if (r.ok) { setD(r); setError(null); } else setError(r.error || 'Could not load the agents.');
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 30_000); return () => clearInterval(t); }, [load]);

  const post = async (tag: string, body: Record<string, unknown>, url = '/api/agents/overview') => {
    setBusy(tag);
    const r = await api(url, { method: 'POST', body: JSON.stringify(body) });
    setBusy(null);
    if (!r.ok) setError(r.error || 'That did not work.');
    await load();
  };

  if (!d) return error ? <Note tone="error">{error}</Note> : null;
  const rule = (k: string) => d.rules.find((r) => r.key === k);
  const sw = (k: string, label: string, what: string) => {
    const r = rule(k);
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 0', borderTop: '1px solid var(--line)' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>{label}</div>
          <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>{what}</div>
          <div style={{ fontSize: 11.5, color: 'var(--ink-2)', marginTop: 2 }}>Today {num(r?.today || 0)} of {num(r?.cap || 30)}</div>
        </div>
        <Toggle on={!!r?.enabled} disabled={!d.isAdmin || !r?.exists || busy === k} label={label} onClick={() => post(k, { action: 'switch', key: k, enabled: !r?.enabled })} />
      </div>
    );
  };
  const c = d.coach;

  return (
    <>
      {error && <Note tone="error">{error}</Note>}

      <SectionCard title={`Your to-dos · ${num(d.todo.length)}`} hint="Promises made on calls (read from the call notes) and messages nobody answered after a call. Only you can do these.">
        {d.todo.length === 0 ? <div style={{ fontSize: 13, color: 'var(--muted)' }}>Nothing waiting for you.</div> : (
          <div style={{ display: 'grid' }}>
            {d.todo.slice(0, 40).map((t, i) => (
              <div key={`${t.meetingId}-${i}`} style={{ display: 'flex', alignItems: 'center', gap: 8, borderTop: i ? '1px solid var(--line)' : 0, padding: '8px 0' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>{t.name}</div>
                  <div style={{ fontSize: 12.5, color: 'var(--ink-2)', lineHeight: 1.45 }}>{t.what}</div>
                </div>
                <button type="button" title="Open chat" onClick={() => onOpenChat(t.leadId)} style={{ border: 0, background: 'transparent', color: 'var(--teal-ink)', cursor: 'pointer', padding: 4 }}><MessageSquare size={15} /></button>
                <Btn small kind="ghost" busy={busy === `done${i}`} onClick={() => post(`done${i}`, { action: 'done', meetingId: t.meetingId, what: t.what })} title="Done"><Check size={13} /></Btn>
              </div>
            ))}
          </div>
        )}
      </SectionCard>

      <SectionCard title="George · show-up and after-call" hint="Rescues missed calls and follows up after held calls. Every message is re-checked just before it goes: a reply, STOP, a new booking, a closed stage or the team stepping in stops it. 10am–7pm IST.">
        {sw('agent_noshow', 'No-show rescue', 'A call marked “no show” in the last 7 days: cbre from an hour after the call, cr1 two days later if no answer. The Assistant rebooks when they reply.')}
        {sw('agent_aftercall', 'After-call follow-up', `Held GTV calls of the last 30 days: Claude reads the call notes first (${num(d.notesRead)} read) — junk, not interested or another visa get nothing, promised callbacks become your to-dos. Then gf1 two days after the chat goes quiet, gf2 three days later, gf3 five days after that.`)}
      </SectionCard>

      <SectionCard title="Oliver · revenue manager" hint="Reads a lead only when something changed (they wrote, a team comment, a call, a new verdict) and saves what comes next, so quiet leads cost nothing (form answers, CV, LinkedIn, the chat, your comments, call notes, Riya's calls) and sorts them: A eligible with no call, B after the call and deciding, C good field but no CV, D missed their call. Each gets one step for the right teammate.">
        {sw('agent_oliver', 'Revenue manager acts', 'On: his due steps are carried out, 10am–7pm IST: James chases eligible people for a call, Oliver sends one fitting template (never one they had in 30 days), Riya calls no-CV leads in tech, research or arts to ask about their work and books only if they fit (needs Riya hand-overs on too). The usual checks run before every message. Off = trial mode: the Team page shows what he would do. Daily limit = his template sends.')}
      </SectionCard>

      <SectionCard title="Lucy · Australia journey" hint="Australia leads only. James teaches them their route, fee (AUD 4,000 in three phases) and timeline on WhatsApp with the guide pictures, and tags the lead: 189/190, 190 or 858 (at least 50% eligible), not yet, or not a fit. GTV and IFV leads are never touched.">
        {sw('agent_australia', 'Australia journey', 'Quiet for 3 hours in an open chat: they are asked for a call time in the chat, with the meeting link (and for their CV or LinkedIn if we have neither). Fit leads get auseligible189190 or auseligible858 with the brochure PDF, then one message a day until they book: cbr1aus, gtveligible2 (the meeting link), a2 (CV or LinkedIn, only if we have neither), cbr2aus, cbr3aus; still silent, Riya calls them with her Australia script (needs Riya hand-overs on). Not-yet leads and finished chases get ausn1–ausn3, one every 14 days. 10am–7pm IST, the usual checks before every message. Off = trial mode: the Team page shows what Lucy would send. Daily limit = her sends.')}
        {sw('aus_email', 'Brochure email', 'Fit Australia leads with an email address get the brochure for their visa by email from the CRM, and a reminder to book the call two days later if they have not booked. Off = no emails.')}
      </SectionCard>

      <SectionCard title="Charlotte · call screener" hint="Checks every booked call, whether they booked it themselves or James or Riya did. Never touches people you added by hand, paying clients, or anyone who already had a call with you. People checked as eligible and spotlight people are asked for their CV, but their call is never cancelled. Eligible only because of the ad form does not count.">
        {sw('agent_screener', 'Call screener', 'No CV or LinkedIn: we ask right after the booking (James in the chat, or sc1), sc2 reminds 6 hours and again 3 hours before. 2 hours before the call Claude decides with the campaign (GTV, Innovator Founder or Australian PR): keep, cancel (no profile, rated not eligible, work that clearly does not fit, wants a sponsored job or another visa; sc3 and an email are sent) or ask you. Off = trial mode: it shows on the Team page what it would do and sends nothing. It waits for templates sc1, sc2 and sc3.')}
      </SectionCard>

      <SectionCard title="Emily · nurture" hint="Eligible and highly eligible GTV leads who went quiet for 14+ days after their chases ended: one message every 14 days, at most 8, chosen by Claude for that person from the nurture templates they have never had, favouring the ones that get replies. She also wakes people up: quiet for 7 days (Cold, Not responding or Hot), a short personal line, cr1 if they ever talked to us, sl1 if not, even when they had every other message. Once a month each, up to 50 a day, one every 5 minutes. Replaces the old Hot & Spotlight nurture and Cold chase (keep those off).">
        {sw('agent_offers', 'Offers', 'About 50 a day, one every 10 minutes: the £1,000 offer until 31 December (again where Meta refused it, Hot and Spotlight leads whose chases ended, Not responding), the 50-50 offer to every eligible Cold lead who never had an offer or a call, and the Australia 189/190 message to the people whose CV qualifies. One offer per person, never to clients.')}
        {sw('agent_nurture', 'Nurture', d.nurture ? `Today: ${num(d.nurture.built)} picked, ${num(d.nurture.sent)} sent, ${num(d.nurture.left)} to go.` : 'The day’s list is made from 10am when it is on.')}
        {d.nurture?.sample?.length ? (
          <div style={{ marginTop: 6, fontSize: 12, color: 'var(--ink-2)', lineHeight: 1.6 }}>
            {d.nurture.sample.slice(0, 6).map((s, i) => <div key={i}><b>{s.name}</b> · {s.template} — {s.reason}</div>)}
          </div>
        ) : null}
        {d.isAdmin && <div style={{ marginTop: 8 }}><Btn small kind="ghost" busy={busy === 'nb'} onClick={() => post('nb', { only: 'nurture_build' }, '/api/agents/run')} title="Make today's list now (sends nothing)"><Sparkles size={13} /> Make today’s list now</Btn></div>}
        {sw('meta_block_email', 'WhatsApp-blocked email', 'When Meta refuses our WhatsApp messages to someone ("healthy ecosystem") and nothing of ours has reached them since, Emily emails them once from the CRM: WhatsApp is not delivering our messages, please send us "Hi" on WhatsApp. A picture of the block is in the email. Only leads with an email, not closed, not unsubscribed, no STOP. Once they message us, James takes over. 9am–9pm IST. Off = no emails.')}
      </SectionCard>

      <SectionCard
        title="Arthur · coach"
        right={d.isAdmin ? <Btn small kind="ghost" busy={busy === 'coach'} onClick={() => post('coach', { only: 'coach' }, '/api/agents/run')} title="Write today's report now"><RefreshCw size={13} /> Write now</Btn> : undefined}
        hint="Every evening after 8pm IST it reads the week's numbers, template reply rates and conversations that went silent, and writes what to fix. It sends nothing to customers."
      >
        {!c ? <div style={{ fontSize: 13, color: 'var(--muted)' }}>The first report comes tonight after 8pm, or press Write now.</div> : (
          <div style={{ display: 'grid', gap: 10, fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.55 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
              <GraduationCap size={18} style={{ color: 'var(--teal)', flex: 'none', marginTop: 2 }} />
              <div><div style={{ fontWeight: 750, color: 'var(--ink)' }}>{c.headline}</div><div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{fmtWhen(c.at)}</div></div>
            </div>
            <div>{c.story}</div>
            {c.focus.length > 0 && <div><b style={{ color: 'var(--ink)' }}>Tomorrow</b><ol style={{ margin: '4px 0 0', paddingLeft: 18 }}>{c.focus.map((x, i) => <li key={i}>{x}</li>)}</ol></div>}
            {c.leaks.length > 0 && (
              <div><b style={{ color: 'var(--ink)' }}>Biggest leaks</b>
                {c.leaks.map((l, i) => (
                  <div key={i} style={{ marginTop: 6, padding: '8px 10px', borderRadius: 10, background: 'var(--surface-3)' }}>
                    <div style={{ fontWeight: 700, color: 'var(--ink)' }}>{l.problem} <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--teal-ink)' }}>· {l.owner}</span></div>
                    <div style={{ fontSize: 12.5 }}>{l.evidence}</div>
                    <div style={{ fontSize: 12.5 }}><b>Fix:</b> {l.fix}</div>
                  </div>
                ))}
              </div>
            )}
            {c.wins.length > 0 && <div><b style={{ color: 'var(--ink)' }}>What worked</b><ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{c.wins.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
            {c.templates.length > 0 && <div><b style={{ color: 'var(--ink)' }}>Templates</b><ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{c.templates.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
          </div>
        )}
      </SectionCard>

      <SectionCard title="What the agents did" hint={d.costs ? `Claude today: $${d.costs.today.total.toFixed(2)} (Assistant $${d.costs.today.assistant.toFixed(2)} · Oliver $${d.costs.today.oliver.toFixed(2)} · other agents $${d.costs.today.agents.toFixed(2)})${d.costs.days.length ? ` · before: ${d.costs.days.map((x) => `${x.day.slice(8)}/${x.day.slice(5, 7)} $${x.total.toFixed(2)}`).join(', ')}` : ''}` : undefined}>
        {d.activity.length === 0 ? <div style={{ fontSize: 13, color: 'var(--muted)' }}>Nothing yet.</div> : (
          <div style={{ display: 'grid' }}>
            {d.activity.slice(0, 40).map((a, i) => (
              <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'baseline', borderTop: i ? '1px solid var(--line)' : 0, padding: '7px 0', fontSize: 12.5 }}>
                <span style={{ fontSize: 10.5, fontWeight: 750, padding: '2px 7px', borderRadius: 99, background: 'var(--teal-bg)', color: 'var(--teal-ink)', flex: 'none' }}>{AGENT_LABEL[a.agent] || a.agent}</span>
                <span style={{ flex: 1, minWidth: 0, color: 'var(--ink-2)' }}><b style={{ color: 'var(--ink)' }}>{a.name}</b> — {a.note}</span>
                <span style={{ fontSize: 11, color: 'var(--muted)', flex: 'none' }}>{fmtWhen(a.at)}</span>
                {a.leadId && <button type="button" title="Open chat" onClick={() => onOpenChat(a.leadId!)} style={{ border: 0, background: 'transparent', color: 'var(--teal-ink)', cursor: 'pointer', padding: 0, flex: 'none' }}><MessageSquare size={14} /></button>}
              </div>
            ))}
          </div>
        )}
      </SectionCard>
    </>
  );
}
