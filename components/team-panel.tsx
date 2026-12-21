'use client';

// =============================================================================
// THE TEAM PAGE (Shailen, 16 Dec 2026).
// One screen for the eight agents: the scoreboard, who is working on what
// (hover a card: done today / lined up), the team channel where they hand work
// to each other, the task counts, and what only Shailen can do. The plan, the
// switches and the Coach's report sit underneath.
// =============================================================================
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, CalendarCheck, CheckCircle2, ChevronDown, IndianRupee, MessageSquare, PhoneCall, UserRoundCheck, Users } from 'lucide-react';
import { api, Btn, Note, fmtWhen, num } from './broadcast-ui';
import { Toggle } from './ai-panel';
import { PlannerPanel } from './planner-panel';

interface Line { at: string; text: string; leadId?: string | null }
interface Agent { id: string; name: string; role: string; does: string; on: boolean; now: string; stat: string; done: Line[]; next: Line[]; note?: string }
interface Msg { at: string; from: string; to?: string; text: string; leadId?: string | null }
interface Need { name: string; what: string; leadId: string | null; from: string; at: string; meetingId?: string; conv?: string; canReply?: boolean }
interface Board {
  isAdmin: boolean; at: string;
  score: { bookedToday: number; bookedWeek: number; heldToday: number; heldWeek: number; noShowWeek: number; showUp: number | null; wonWeek: number; wonValue: string | null; aheadWeek?: number; aheadGood?: number };
  agents: Agent[]; channel: Msg[];
  tasks: { todo: number; doing: number; done: number };
  needs: Need[];
  learned: { id: string; at: string; name: string; situation: string; answer: string }[];
  riyaAuto: { enabled: boolean; cap: number; exists: boolean; today: number };
}

/** One colour per teammate, readable in light and dark. */
const HUE: Record<string, number> = { Oliver: 222, Riya: 330, James: 168, George: 28, Harriet: 268, Emily: 345, Arthur: 200, Lucy: 142, Charlotte: 300, Shailen: 45, Team: 200, 'Booking page': 210 };
const tint = (name: string) => ({ background: `hsla(${HUE[name] ?? 210}, 70%, 50%, .16)`, color: `hsl(${HUE[name] ?? 210}, 68%, 56%)` });
const clock = (iso: string) => (iso ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(iso)) : '');

function Face({ name, size = 34 }: { name: string; size?: number }) {
  return <span style={{ width: size, height: size, borderRadius: size / 2.6, display: 'grid', placeItems: 'center', fontSize: size * 0.42, fontWeight: 780, flex: 'none', ...tint(name) }}>{name[0]}</span>;
}

function Score({ icon, label, value, sub, good }: { icon: React.ReactNode; label: string; value: string; sub: string; good?: boolean }) {
  return (
    <div style={{ background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 14, padding: '12px 14px', minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 650, color: 'var(--muted)' }}>{icon}{label}</div>
      <div style={{ fontSize: 26, fontWeight: 800, color: 'var(--ink)', letterSpacing: '-.02em', lineHeight: 1.25 }}>{value}</div>
      <div style={{ fontSize: 11.5, color: good ? 'var(--green)' : 'var(--muted)', fontWeight: 600 }}>{sub}</div>
    </div>
  );
}

export function TeamPanel({ isMobile, onOpenChat }: { isMobile: boolean; onOpenChat: (key: string) => void }) {
  const [b, setB] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);      // the card whose details are showing
  const [pinned, setPinned] = useState(false);                  // opened by a click/tap rather than hover
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    const r = await api<Board>('/api/team/overview');
    if (r.ok) { setB(r); setError(null); } else setError(r.error || 'Could not load the team.');
  }, []);
  // Refreshes every 45 s, and only while the page is actually on screen.
  useEffect(() => { load(); const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 45_000); return () => clearInterval(t); }, [load]);

  const hover = (id: string | null) => {
    if (pinned || isMobile) return;
    if (closeTimer.current) clearTimeout(closeTimer.current);
    if (id) setOpen(id); else closeTimer.current = setTimeout(() => setOpen(null), 160);
  };
  const click = (id: string) => {
    if (open === id && pinned) { setOpen(null); setPinned(false); } else { setOpen(id); setPinned(true); }
  };
  const riyaSwitch = async (enabled: boolean) => {
    setBusy(true);
    const r = await api('/api/team/overview', { method: 'POST', body: JSON.stringify({ action: 'riya_auto', enabled }) });
    setBusy(false);
    if (!r.ok) setError(r.error || 'That did not save.');
    await load();
  };

  if (!b) return <div style={{ flex: 1, padding: 22, color: 'var(--muted)', fontSize: 13 }}>{error ? <Note tone="error">{error}</Note> : 'Gathering the team…'}</div>;
  const cols = isMobile ? 2 : 4;
  const s = b.score;
  const working = b.agents.filter((a) => a.on).length;

  return (
    <div style={{ flex: 1, minWidth: 0, overflowY: 'auto', background: 'var(--bg)' }} onClick={() => { if (pinned) { setOpen(null); setPinned(false); } }}>
      <style>{'@keyframes team-pulse{0%{box-shadow:0 0 0 0 rgba(34,197,94,.55)}70%{box-shadow:0 0 0 7px rgba(34,197,94,0)}100%{box-shadow:0 0 0 0 rgba(34,197,94,0)}}@keyframes team-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}'}</style>
      <div style={{ maxWidth: 1060, margin: '0 auto', padding: isMobile ? '14px 12px 90px' : '22px 22px 40px', display: 'grid', gap: 14, gridTemplateColumns: 'minmax(0,1fr)' }}>

        {/* ── header ── */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ width: 42, height: 42, borderRadius: 13, background: 'var(--teal)', color: '#fff', display: 'grid', placeItems: 'center', flex: 'none' }}><Users size={22} /></span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: 19, fontWeight: 800, color: 'var(--ink)', letterSpacing: '-.01em' }}>Migrizo sales team</h2>
            <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 1 }}>{working} of {b.agents.length} at work · one goal: quality calls booked, then revenue</div>
          </div>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 11.5, fontWeight: 700, color: 'var(--green)', background: 'var(--green-bg)', padding: '5px 11px', borderRadius: 99, flex: 'none' }}>
            <span style={{ width: 7, height: 7, borderRadius: 99, background: 'var(--green)', animation: 'team-pulse 2s infinite' }} />Live · {clock(b.at)}
          </span>
        </div>
        {error && <Note tone="error">{error}</Note>}

        {/* ── scoreboard ── */}
        <div style={{ display: 'grid', gap: 10, gridTemplateColumns: `repeat(${isMobile ? 2 : 5}, minmax(0,1fr))` }}>
          <Score icon={<CalendarCheck size={13} />} label="Calls booked today" value={num(s.bookedToday)} sub={`${num(s.bookedWeek)} in the last 7 days`} good={s.bookedToday > 0} />
          <Score icon={<UserRoundCheck size={13} />} label="Show-up rate" value={s.showUp === null ? '—' : `${s.showUp}%`} sub={`${num(s.noShowWeek)} no-shows this week`} good={(s.showUp ?? 0) >= 80} />
          <Score icon={<PhoneCall size={13} />} label="Calls held today" value={num(s.heldToday)} sub={`${num(s.heldWeek)} in the last 7 days`} good={s.heldToday > 0} />
          <Score icon={<CheckCircle2 size={13} />} label="Quality calls ahead" value={s.aheadWeek ? `${num(s.aheadGood || 0)}/${num(s.aheadWeek)}` : '—'} sub="next 7 days, profile seen" good={!!s.aheadWeek && (s.aheadGood || 0) / s.aheadWeek >= 0.8} />
          <Score icon={<IndianRupee size={13} />} label="Won this week" value={s.wonValue || num(s.wonWeek)} sub={`${num(s.wonWeek)} client${s.wonWeek === 1 ? '' : 's'}`} good={s.wonWeek > 0} />
        </div>

        {/* ── the team ── */}
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ fontSize: 13.5, fontWeight: 780, color: 'var(--ink)', whiteSpace: 'nowrap' }}>The team</div>
          <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{isMobile ? 'Tap a card' : 'Point at a card'} to see what they did today and what is lined up</div>
        </div>
        <div style={{ display: 'grid', gap: 10, gridTemplateColumns: `repeat(${cols}, minmax(0,1fr))` }}>
          {b.agents.map((a, i) => {
            const isOpen = open === a.id;
            const right = i % cols >= cols / 2;
            return (
              <div key={a.id} style={{ position: 'relative', display: 'grid', zIndex: isOpen ? 40 : undefined }} onMouseEnter={() => hover(a.id)} onMouseLeave={() => hover(null)}>
                <button type="button" onClick={(e) => { e.stopPropagation(); click(a.id); }} aria-expanded={isOpen}
                  style={{ width: '100%', height: '100%', alignContent: 'start', textAlign: 'left', fontFamily: 'inherit', cursor: 'pointer', background: 'var(--surface)', border: `1px solid ${isOpen ? 'var(--teal)' : 'var(--line)'}`, borderRadius: 14, padding: '12px 12px 11px', display: 'grid', gap: 7, opacity: a.on ? 1 : 0.72, transition: 'border-color .15s, transform .15s', transform: isOpen ? 'translateY(-1px)' : 'none' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                    <Face name={a.name} />
                    <span style={{ minWidth: 0, flex: 1 }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontSize: 14, fontWeight: 780, color: 'var(--ink)' }}>{a.name}</span>
                        <span title={a.on ? 'Working' : 'Off'} style={{ width: 8, height: 8, borderRadius: 99, flex: 'none', background: a.on ? 'var(--green)' : 'var(--line)', animation: a.on ? 'team-pulse 2.4s infinite' : undefined }} />
                      </span>
                      <span style={{ display: 'block', fontSize: 11, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{a.role}</span>
                    </span>
                  </span>
                  <span style={{ fontSize: 12.5, fontWeight: 650, color: a.on ? 'var(--ink)' : 'var(--muted)', lineHeight: 1.35, minHeight: 34 }}>{a.now}</span>
                  <span style={{ fontSize: 11, color: 'var(--muted)' }}>{a.stat}</span>
                </button>

                {isOpen && (
                  <div onClick={(e) => e.stopPropagation()}
                    style={{ position: 'absolute', top: 'calc(100% + 6px)', [right ? 'right' : 'left']: 0, zIndex: 30, width: isMobile ? 'calc(200% + 10px)' : 430, maxWidth: '92vw', background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 14, boxShadow: '0 14px 40px rgba(0,0,0,.22)', padding: 14, animation: 'team-in .14s ease' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 4 }}>
                      <Face name={a.name} size={28} />
                      <div style={{ minWidth: 0 }}><div style={{ fontSize: 13.5, fontWeight: 780, color: 'var(--ink)' }}>{a.name} · {a.role}</div><div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{a.does}</div></div>
                    </div>
                    {a.note && <div style={{ fontSize: 11.5, color: 'var(--teal-ink)', background: 'var(--teal-bg)', borderRadius: 8, padding: '5px 8px', margin: '6px 0 2px' }}>{a.note}</div>}
                    <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0,1fr)' : 'minmax(0,1fr) minmax(0,1fr)', gap: 12, marginTop: 8 }}>
                      {([['Done today', a.done, 'Nothing yet today.'], ['Lined up', a.next, 'Nothing waiting.']] as const).map(([title, list, empty]) => (
                        <div key={title} style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 10.5, fontWeight: 800, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--muted)', marginBottom: 5 }}>{title} · {list.length}</div>
                          {list.length === 0 ? <div style={{ fontSize: 12, color: 'var(--muted)' }}>{empty}</div> : (
                            <div style={{ display: 'grid', gap: 6 }}>
                              {list.map((l, k) => (
                                <div key={k} style={{ display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 12, color: 'var(--ink-2)', lineHeight: 1.4 }}>
                                  <span style={{ flex: 1, minWidth: 0 }}>{l.text}{l.at && title === 'Done today' ? <span style={{ color: 'var(--muted)' }}> · {clock(l.at)}</span> : null}</span>
                                  {l.leadId && <button type="button" title="Open chat" onClick={() => onOpenChat(l.leadId!)} style={{ border: 0, background: 'transparent', color: 'var(--teal-ink)', cursor: 'pointer', padding: 0, flex: 'none' }}><MessageSquare size={13} /></button>}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* ── channel + tasks + needs Shailen ── */}
        <div style={{ display: 'grid', gap: 12, gridTemplateColumns: isMobile ? 'minmax(0,1fr)' : 'minmax(0,1.65fr) minmax(0,1fr)', alignItems: 'start' }}>
          <section style={{ background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 14, padding: '14px 14px 8px', minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
              <MessageSquare size={15} style={{ color: 'var(--teal)' }} />
              <div style={{ fontSize: 13.5, fontWeight: 780, color: 'var(--ink)', flex: 1 }}>Team channel</div>
              <span style={{ fontSize: 11, color: 'var(--muted)' }}>who handed what to whom, and why</span>
            </div>
            {b.channel.length === 0 ? <div style={{ fontSize: 13, color: 'var(--muted)', padding: '10px 0 14px' }}>Quiet so far today. Messages appear here as the team works.</div> : (
              <div style={{ maxHeight: 520, overflowY: 'auto', margin: '0 -4px', padding: '0 4px' }}>
                {b.channel.map((m, i) => (
                  <div key={i} style={{ display: 'flex', gap: 9, alignItems: 'flex-start', padding: '9px 0', borderTop: i ? '1px solid var(--line)' : 0 }}>
                    <Face name={m.from} size={26} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', fontSize: 12.5 }}>
                        <b style={{ color: 'var(--ink)', fontWeight: 750 }}>{m.from}</b>
                        {m.to && <><ArrowRight size={12} style={{ color: 'var(--muted)' }} /><span style={{ fontSize: 11, fontWeight: 750, padding: '1px 8px', borderRadius: 99, ...tint(m.to) }}>{m.to}</span></>}
                        <span style={{ fontSize: 11, color: 'var(--muted)', marginLeft: 'auto', flex: 'none' }}>{fmtWhen(m.at)}</span>
                      </div>
                      <div style={{ fontSize: 12.5, color: 'var(--ink-2)', lineHeight: 1.45, marginTop: 1 }}>{m.text}</div>
                    </div>
                    {m.leadId && <button type="button" title="Open chat" onClick={() => onOpenChat(m.leadId!)} style={{ border: 0, background: 'transparent', color: 'var(--teal-ink)', cursor: 'pointer', padding: 2, flex: 'none' }}><MessageSquare size={14} /></button>}
                  </div>
                ))}
              </div>
            )}
          </section>

          <div style={{ display: 'grid', gap: 12, minWidth: 0 }}>
            <section style={{ background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 14, padding: 14 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 9 }}><CheckCircle2 size={15} style={{ color: 'var(--teal)' }} /><div style={{ fontSize: 13.5, fontWeight: 780, color: 'var(--ink)' }}>Tasks</div></div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0,1fr))', gap: 8, textAlign: 'center' }}>
                {([['Suggested', b.tasks.todo, 'Steps Oliver says are due'], ['Lined up', b.tasks.doing, 'Queued with an agent'], ['Done today', b.tasks.done, 'Actions taken today']] as const).map(([l, v, t]) => (
                  <div key={l} title={t} style={{ background: 'var(--surface-3)', borderRadius: 10, padding: '8px 4px' }}>
                    <div style={{ fontSize: 19, fontWeight: 800, color: 'var(--ink)' }}>{num(v)}</div>
                    <div style={{ fontSize: 11, color: 'var(--muted)' }}>{l}</div>
                  </div>
                ))}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12, paddingTop: 11, borderTop: '1px solid var(--line)' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 720, color: 'var(--ink)' }}>Let the team hand calls to Riya</div>
                  <div style={{ fontSize: 11.5, color: 'var(--muted)', lineHeight: 1.45 }}>Oliver and George can put eligible leads with Indian numbers in her queue. Up to {num(b.riyaAuto.cap)} a day ({num(b.riyaAuto.today)} today). Off: they only suggest.</div>
                </div>
                <Toggle on={b.riyaAuto.enabled} disabled={!b.isAdmin || !b.riyaAuto.exists || busy} label="Hand calls to Riya" onClick={() => riyaSwitch(!b.riyaAuto.enabled)} />
              </div>
            </section>

            <section style={{ background: 'var(--amber-bg)', border: '1px solid var(--amber)', borderRadius: 14, padding: 14 }}>
              <div style={{ fontSize: 13.5, fontWeight: 780, color: 'var(--amber)', marginBottom: 6 }}>Needs Shailen · {num(b.needs.length)}</div>
              {b.needs.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--ink-2)' }}>Nothing is waiting for you.</div> : (
                <div style={{ display: 'grid', maxHeight: 520, overflowY: 'auto' }}>
                  {b.needs.map((n, i) => <NeedRow key={`${n.conv || n.leadId}-${i}`} n={n} first={i === 0} isAdmin={b.isAdmin} onOpenChat={onOpenChat} onDone={load} />)}
                </div>
              )}
              {b.learned.length > 0 && <Learned list={b.learned} isAdmin={b.isAdmin} onChange={load} />}
            </section>
          </div>
        </div>

        {/* ── the plan, the switches and the Coach's report ── */}
        <div>
          <Btn kind="soft" onClick={() => setDetails((v) => !v)}><ChevronDown size={14} style={{ transform: details ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }} /> {details ? 'Hide' : 'Show'} switches, Oliver’s plan and Arthur’s report</Btn>
        </div>
        {details && <PlannerPanel embedded isMobile={isMobile} onOpenChat={onOpenChat} />}
      </div>
    </div>
  );
}

/**
 * Who has this lead right now — a quiet line under the name in the chat header,
 * next to the phone number: a small coloured initial, the agent, what they are
 * doing. It shortens itself when space is tight and never pushes the name out.
 * Hover for the full reason. Nothing is shown until an agent actually has the lead.
 */
export function OwnerTag({ conversationId, compact }: { conversationId: string | null; compact?: boolean }) {
  const [o, setO] = useState<{ owner: string | null; text: string | null; reason?: string } | null>(null);
  useEffect(() => {
    setO(null);
    if (!conversationId) return;
    let live = true;
    const load = async () => {
      const r = await api<{ owner: string | null; text: string | null; reason?: string }>(`/api/team/overview?conversation=${conversationId}`);
      if (live) setO(r.ok && r.owner ? { owner: r.owner, text: r.text, reason: r.reason } : null);
    };
    load();
    const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 300_000);
    return () => { live = false; clearInterval(t); };
  }, [conversationId]);
  if (!o?.owner) return null;
  const c = tint(o.owner);
  return (
    <span title={`${o.owner}${o.text ? ` — ${o.text}` : ''}${o.reason ? `\n${o.reason}` : ''}`}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, overflow: 'hidden', cursor: 'default' }}>
      <span aria-hidden style={{ width: 3, height: 3, borderRadius: 99, background: 'var(--muted)', opacity: 0.6, flex: 'none' }} />
      <span aria-hidden style={{ width: 16, height: 16, borderRadius: 5, display: 'grid', placeItems: 'center', fontSize: 9.5, fontWeight: 800, flex: 'none', ...c }}>{o.owner[0]}</span>
      {!compact && (
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <span style={{ fontWeight: 700, color: c.color }}>{o.owner}</span>
          {o.text ? <span style={{ color: 'var(--muted)' }}> · {o.text}</span> : null}
        </span>
      )}
    </span>
  );
}

/**
 * One item on "Needs Shailen". Items James handed over get "Answer and teach":
 * the answer can go to the customer (while WhatsApp still allows a typed reply),
 * it becomes a lesson James reads on every chat, and the chat goes back to him.
 */
function NeedRow({ n, first, isAdmin, onOpenChat, onDone }: { n: Need; first: boolean; isAdmin: boolean; onOpenChat: (key: string) => void; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [send, setSend] = useState(!!n.canReply);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const fname = n.name.split(' ')[0];
  const teach = async () => {
    if (text.trim().length < 2) { setMsg({ tone: 'error', text: 'Write your answer first.' }); return; }
    setBusy(true); setMsg(null);
    const r = await api<{ sent: string; sendError: string | null }>('/api/team/overview', { method: 'POST', body: JSON.stringify({ action: 'teach', conversationId: n.conv, answer: text.trim(), send: send && n.canReply }) });
    setBusy(false);
    if (!r.ok) { setMsg({ tone: 'error', text: r.error || 'That did not save.' }); return; }
    setMsg({ tone: r.sendError ? 'error' : 'ok', text: r.sent === 'sent' ? `Sent to ${fname}. James has learned it.` : r.sendError ? `Not sent (${r.sendError}), but James has learned it.` : 'James has learned it. Nothing was sent.' });
    setTimeout(onDone, 1400);
  };
  return (
    <div style={{ padding: '8px 0', borderTop: first ? 0 : '1px solid rgba(128,128,128,.25)' }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 12.5, fontWeight: 720, color: 'var(--ink)' }}>{n.name} <span style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--muted)' }}>· from {n.from}</span></div>
          <div style={{ fontSize: 12, color: 'var(--ink-2)', lineHeight: 1.4 }}>{n.what}</div>
        </div>
        {n.leadId && <button type="button" title="Open chat" onClick={() => onOpenChat(n.leadId!)} style={{ border: 0, background: 'transparent', color: 'var(--amber)', cursor: 'pointer', padding: 2, flex: 'none' }}><MessageSquare size={14} /></button>}
      </div>
      {n.conv && isAdmin && !open && (
        <button type="button" onClick={() => setOpen(true)} style={{ marginTop: 6, border: '1px solid var(--amber)', background: 'transparent', color: 'var(--amber)', borderRadius: 99, fontSize: 11.5, fontWeight: 750, padding: '4px 11px', cursor: 'pointer', fontFamily: 'inherit' }}>Answer and teach</button>
      )}
      {open && (
        <div style={{ marginTop: 8, display: 'grid', gap: 7 }}>
          <textarea value={text} onChange={(e) => { setText(e.target.value); setMsg(null); }} rows={3} autoFocus
            placeholder={`How should we answer ${fname}? James will answer cases like this the same way from now on.`}
            style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', fontFamily: 'inherit', fontSize: 12.5, lineHeight: 1.45, padding: '8px 10px', borderRadius: 10, border: '1px solid var(--line)', background: 'var(--surface)', color: 'var(--ink)' }} />
          {n.canReply ? (
            <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: 'var(--ink-2)', cursor: 'pointer' }}>
              <input type="checkbox" checked={send} onChange={(e) => setSend(e.target.checked)} /> Also send this to {fname} on WhatsApp now
            </label>
          ) : (
            <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{fname} last wrote over a day ago, so WhatsApp only allows templates now. This teaches James; nothing is sent.</div>
          )}
          {msg && <div style={{ fontSize: 12, fontWeight: 650, color: msg.tone === 'ok' ? 'var(--green)' : 'var(--red)' }}>{msg.text}</div>}
          <div style={{ display: 'flex', gap: 6 }}>
            <Btn small kind="primary" busy={busy} onClick={teach}>{send && n.canReply ? 'Send and teach' : 'Teach James'}</Btn>
            <Btn small kind="ghost" onClick={() => { setOpen(false); setMsg(null); }}>Cancel</Btn>
          </div>
        </div>
      )}
    </div>
  );
}

/** What James has been taught, newest first; each can be removed. */
function Learned({ list, isAdmin, onChange }: { list: Board['learned']; isAdmin: boolean; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const forget = async (id: string) => {
    setBusy(id);
    await api('/api/team/overview', { method: 'POST', body: JSON.stringify({ action: 'forget', id }) });
    setBusy(null); onChange();
  };
  return (
    <div style={{ marginTop: 10, paddingTop: 9, borderTop: '1px solid rgba(128,128,128,.25)' }}>
      <button type="button" onClick={() => setOpen((v) => !v)} style={{ border: 0, background: 'transparent', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, fontWeight: 750, color: 'var(--ink-2)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
        <ChevronDown size={13} style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }} /> What James has learned from you · {num(list.length)}
      </button>
      {open && (
        <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
          {list.map((l) => (
            <div key={l.id} style={{ background: 'var(--surface)', borderRadius: 10, padding: '8px 10px', fontSize: 12, lineHeight: 1.45 }}>
              <div style={{ color: 'var(--muted)' }}>{fmtWhen(l.at)} · from {l.name}'s chat</div>
              <div style={{ color: 'var(--ink-2)' }}><b style={{ color: 'var(--ink)' }}>When:</b> {l.situation}</div>
              <div style={{ color: 'var(--ink-2)' }}><b style={{ color: 'var(--ink)' }}>Your answer:</b> {l.answer}</div>
              {isAdmin && <div style={{ marginTop: 4 }}><Btn small kind="ghost" busy={busy === l.id} onClick={() => forget(l.id)}>Remove</Btn></div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
