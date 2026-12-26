'use client';

import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Search, X, Check, CheckCheck, Star, Clock, AlertCircle } from 'lucide-react';
import { getStageMeta, getVisaMeta } from '@/lib/types';
import { initialsOf, avatarTint, formatPhone, matchKey } from '@/lib/phone';
import type { Contact } from '@/lib/contacts';
import { readableBody } from '@/lib/readable';

type Filter = 'all' | 'unread' | 'hot' | 'cold' | 'spotlight' | 'won' | 'notcrm';

// Chats mode is the inbox: smart tags, exactly as requested.
const CHAT_FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'unread', label: 'Unread' },
  { key: 'hot', label: 'Hot' },
  { key: 'cold', label: 'Cold' },
  { key: 'spotlight', label: '★ Spotlight' },
  { key: 'notcrm', label: 'Not in CRM' },
];
// Contacts mode is the phonebook for STARTING a chat with any lead.
const CONTACT_FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'hot', label: 'Hot' },
  { key: 'cold', label: 'Cold' },
  { key: 'won', label: 'Won' },
  { key: 'notcrm', label: 'Not in CRM' },
];

/**
 * The real delivery state of the last message, not decoration.
 *
 * WhatsApp blue (#34B7F1) for read is deliberate: everyone already knows what
 * it means, so no one has to learn a new colour. Grey single = sent, grey
 * double = delivered, blue double = they read it.
 */
function RowTicks({ status }: { status: string | null }) {
  if (status === 'queued') return <Clock size={12} style={{ flex: 'none', opacity: 0.6 }} />;
  if (status === 'failed') return <AlertCircle size={12} style={{ flex: 'none', color: 'var(--red)' }} />;
  if (status === 'read') return <CheckCheck size={13} style={{ flex: 'none', color: '#34B7F1' }} />;
  if (status === 'delivered') return <CheckCheck size={12} style={{ flex: 'none', opacity: 0.55 }} />;
  if (status === 'sent') return <Check size={12} style={{ flex: 'none', opacity: 0.55 }} />;
  // NULL = migration 104 has not run yet, so the column holds nothing. Showing
  // a single tick here would be a lie (it reads as "sent, not delivered"), so
  // fall back to the neutral double tick until real status is available.
  return <CheckCheck size={12} style={{ flex: 'none', opacity: 0.45 }} />;
}

/** A readable list preview: a paperclip for media, the text otherwise. */
function previewText(p: string | null): string {
  if (!p || p === '[media]') return '📎 Attachment';
  return readableBody(p);
}

function ago(iso: string | null): string {
  if (!iso) return '';
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms)) return '';
  const m = Math.floor(ms / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d`;
  const w = Math.floor(d / 7);
  if (w < 5) return `${w}w`;
  return `${Math.floor(d / 30)}mo`;
}

export function ConversationList({
  contacts,
  mode,
  selectedKey,
  onSelect,
  loading,
  isMobile,
}: {
  contacts: Contact[];
  mode: 'chats' | 'contacts';
  selectedKey: string | null;
  onSelect: (c: Contact) => void;
  loading?: boolean;
  isMobile?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const scrollerRef = useRef<HTMLDivElement>(null);

  const FILTERS = mode === 'chats' ? CHAT_FILTERS : CONTACT_FILTERS;

  // Typing filters thousands of contacts; deferring lets the keystroke paint
  // first and the filtering follow, so search never stutters the input.
  const deferredQuery = useDeferredValue(query);

  const visible = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    const qDigits = matchKey(deferredQuery);

    return contacts.filter((c) => {
      if (filter === 'unread' && c.unread === 0) return false;
      if (filter === 'hot' && c.lead?.stage !== 'hot') return false;
      if (filter === 'cold' && c.lead?.stage !== 'cold') return false;
      if (filter === 'won' && c.lead?.stage !== 'won') return false;
      if (filter === 'spotlight' && !c.spotlight) return false;
      if (filter === 'notcrm' && !c.unknown) return false;

      if (!q) return true;
      if (qDigits && matchKey(c.phoneE164) === qDigits) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        (c.phoneE164 || '').toLowerCase().includes(q) ||
        (c.lead?.email || '').toLowerCase().includes(q)
      );
    });
  }, [contacts, deferredQuery, filter]);

  // How many threads have nobody in the CRM behind them — shown on the chip so
  // the team can see at a glance whether anyone still needs adding.
  const notInCrm = useMemo(() => contacts.reduce((n, c) => n + (c.unknown ? 1 : 0), 0), [contacts]);

  // ---- WINDOWED RENDERING — the actual scroll fix --------------------------
  // The list used to mount EVERY contact: with a couple of thousand leads that
  // is tens of thousands of DOM nodes in one scroller. Each wheel frame laid
  // out all of them, and any realtime update re-rendered all of them
  // mid-gesture — the trackpad "sticking" was the main thread busy doing
  // exactly that. WhatsApp itself only ever renders the rows on screen, so now
  // we do too: ~20 mounted rows whatever the list size, measured from the real
  // DOM (never an estimated height that can drift the scrollbar).
  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: () => (isMobile ? 74 : 64),
    overscan: 10,
    getItemKey: (i) => visible[i].key,
  });

  // Switching between Chats and Contacts resets a filter the other mode lacks.
  // This MUST be an effect: setting state inside a useMemo re-renders during
  // render, which is what made the window judder on open.
  useEffect(() => {
    if (!FILTERS.some((f) => f.key === filter)) setFilter('all');
  }, [mode, filter, FILTERS]);

  return (
    <div
      style={{
        width: isMobile ? '100%' : 340,
        flex: isMobile ? 1 : 'none',
        minWidth: 0,
        borderRight: isMobile ? 'none' : '1px solid var(--line)',
        background: 'var(--surface)',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
      }}
    >
      <div style={{ padding: isMobile ? '10px 14px 10px' : '13px 14px 10px', borderBottom: '1px solid var(--line-2)' }}>
        <div style={{ position: 'relative' }}>
          <Search size={15} style={{ position: 'absolute', left: 11, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={mode === 'chats' ? 'Search chats' : 'Search name, phone or email'}
            style={{
              width: '100%',
              padding: '9px 30px 9px 33px',
              borderRadius: 9,
              border: '1px solid var(--line)',
              background: 'var(--surface-2)',
              outline: 'none',
              fontSize: 13,
            }}
          />
          {query && (
            <button
              onClick={() => setQuery('')}
              aria-label="Clear search"
              style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', background: 'transparent', border: 0, cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 3 }}
            >
              <X size={14} />
            </button>
          )}
        </div>

        <div style={{ display: 'flex', gap: 6, marginTop: 10, overflowX: 'auto', paddingBottom: 2, scrollbarWidth: 'none' }}>
          {FILTERS.map((f) => {
            const on = filter === f.key;
            // "Not in CRM" wears the same amber as the row badge, so the chip
            // and the rows it finds read as one thing.
            const amber = f.key === 'notcrm';
            return (
              <button
                key={f.key}
                onClick={() => setFilter(f.key)}
                style={{
                  padding: isMobile ? '7px 14px' : '4px 11px',
                  borderRadius: 99,
                  border: '1px solid ' + (on ? 'transparent' : 'var(--line)'),
                  background: on ? (amber ? 'var(--amber)' : 'var(--teal)') : 'transparent',
                  color: on ? '#fff' : 'var(--ink-2)',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  flex: 'none',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                {f.label}
                {amber && notInCrm > 0 && (
                  <span
                    style={{
                      minWidth: 17,
                      height: 17,
                      padding: '0 5px',
                      borderRadius: 99,
                      background: on ? 'rgba(255,255,255,0.25)' : 'var(--amber-bg)',
                      color: on ? '#fff' : 'var(--amber)',
                      fontSize: 10.5,
                      fontWeight: 800,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {notInCrm > 99 ? '99+' : notInCrm}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      <div style={{ padding: '8px 15px', fontSize: 11.5, color: 'var(--muted)', fontWeight: 600 }}>
        {loading ? 'Loading…' : `${visible.length.toLocaleString('en-IN')} ${mode === 'chats' ? (visible.length === 1 ? 'chat' : 'chats') : (visible.length === 1 ? 'contact' : 'contacts')}`}
        {!loading && visible.length !== contacts.length && (
          <span style={{ fontWeight: 500 }}> of {contacts.length.toLocaleString('en-IN')}</span>
        )}
      </div>

      <div ref={scrollerRef} style={{ flex: 1, overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0 }}>
        {!loading && visible.length === 0 && (
          <div style={{ padding: '38px 24px', textAlign: 'center', color: 'var(--muted)' }}>
            <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--ink-2)', marginBottom: 5 }}>
              {mode === 'chats' && !query && filter === 'all' ? 'No conversations yet' : 'Nothing matches'}
            </div>
            <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>
              {query
                ? <>Nothing matches “{query}”.</>
                : mode === 'chats' && filter === 'all'
                ? 'Start one from the Contacts tab, or wait for a client to message you.'
                : filter === 'notcrm'
                ? 'Everyone here is already in the CRM.'
                : 'Nothing in this filter yet.'}
            </div>
          </div>
        )}

        <div style={{ height: virtualizer.getTotalSize(), width: '100%', position: 'relative' }}>
          {virtualizer.getVirtualItems().map((vi) => {
            const c = visible[vi.index];
            return (
              <div
                key={vi.key}
                data-index={vi.index}
                ref={virtualizer.measureElement}
                style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${vi.start}px)` }}
              >
                <Row c={c} on={selectedKey === c.key} isMobile={!!isMobile} onSelect={onSelect} />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/**
 * ONE ROW, MEMOISED.
 *
 * The list re-renders whenever a message lands, a lead page loads, or a filter
 * changes — and 113 rows each rebuilding avatar tints, stage lookups and date
 * maths is exactly what made scrolling feel like it was catching. React.memo
 * means an untouched row costs nothing on a re-render.
 *
 * content-visibility lets the browser skip layout and paint for rows scrolled
 * out of view, with contain-intrinsic-size reserving their height so the
 * scrollbar never jumps.
 */
const Row = memo(function Row({
  c, on, isMobile, onSelect,
}: {
  c: Contact; on: boolean; isMobile: boolean; onSelect: (c: Contact) => void;
}) {
  const stage = c.lead ? getStageMeta(c.lead.stage) : null;
  const visa = getVisaMeta(c.lead?.visa_type);
  const hasThread = !!c.lastMessageAt;

  return (
          <button
            onClick={() => onSelect(c)}
            style={{
              width: '100%',
              display: 'flex',
              gap: 12,
              padding: isMobile ? '13px 15px' : '11px 15px',
              alignItems: 'center',
              border: 0,
              borderBottom: '1px solid var(--line-2)',
              background: on ? 'var(--surface-3)' : 'transparent',
              cursor: 'pointer',
              textAlign: 'left',
            }}
          >
            <div
              style={{
                width: isMobile ? 46 : 40,
                height: isMobile ? 46 : 40,
                borderRadius: 99,
                background: c.unknown ? 'var(--surface-3)' : avatarTint(c.key),
                color: c.unknown ? 'var(--muted)' : '#fff',
                border: c.unknown ? '1px dashed var(--line)' : 'none',
                fontSize: 13,
                fontWeight: 700,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flex: 'none',
              }}
            >
              {c.unknown ? '?' : initialsOf(c.name)}
            </div>

            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 7 }}>
                <span
                  style={{
                    fontSize: isMobile ? 15 : 13.5,
                    fontWeight: c.unread > 0 ? 700 : 600,
                    color: 'var(--ink)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    flex: 1,
                  }}
                >
                  {c.unknown ? formatPhone(c.phoneE164) : c.name}
                </span>
                <span style={{ fontSize: 11, color: c.unread > 0 ? 'var(--teal)' : 'var(--muted)', flex: 'none', fontWeight: c.unread > 0 ? 700 : 400 }}>
                  {ago(c.lastMessageAt || c.lead?.updated_at || null)}
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 3 }}>
                {/* A thread shows its last message; everyone else shows their number. */}
                <span
                  style={{
                    fontSize: isMobile ? 13 : 12,
                    color: c.unread > 0 ? 'var(--ink-2)' : 'var(--muted)',
                    fontWeight: c.unread > 0 ? 600 : 400,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    flex: 1,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                >
                  {hasThread && c.lastDirection === 'out' && <RowTicks status={c.lastStatus} />}
                  {hasThread ? previewText(c.lastPreview) : formatPhone(c.phoneE164)}
                </span>

                {c.spotlight && (
                  <Star size={12} style={{ color: 'var(--amber)', fill: 'var(--amber)', flex: 'none' }} />
                )}
                {c.unread > 0 && (
                  <span
                    style={{
                      minWidth: 18,
                      height: 18,
                      padding: '0 5px',
                      borderRadius: 99,
                      background: 'var(--teal)',
                      color: '#fff',
                      fontSize: 10.5,
                      fontWeight: 800,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flex: 'none',
                    }}
                  >
                    {c.unread > 99 ? '99+' : c.unread}
                  </span>
                )}

                {c.unknown && (
                  <span style={{ fontSize: 9.5, fontWeight: 700, padding: '1px 6px', borderRadius: 4, background: 'var(--amber-bg)', color: 'var(--amber)', flex: 'none' }}>
                    Not in CRM
                  </span>
                )}
                {visa && (
                  <span style={{ fontSize: 9.5, fontWeight: 700, padding: '1px 5px', borderRadius: 4, background: visa.bg, color: visa.fg, flex: 'none' }}>
                    {visa.short}
                  </span>
                )}
                {stage && (
                  <span style={{ fontSize: 9.5, fontWeight: 700, padding: '1px 6px', borderRadius: 4, background: stage.bg, color: stage.fg, flex: 'none' }}>
                    {stage.label}
                  </span>
                )}
              </div>
            </div>
          </button>
        );
});
