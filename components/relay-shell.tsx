'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { openLiveChannel } from '@/lib/live';
import type { Lead, RelayUser, Workspace } from '@/lib/types';
import { LEAD_COLUMNS } from '@/lib/types';
import type { RelayConversation, RelayMessage, QuickReply, RelayTemplate } from '@/lib/messages';
import { mergeContacts, type Contact } from '@/lib/contacts';
import { playRingtone, unlockAudio } from '@/lib/chime';
import { enablePush, registerServiceWorker } from '@/lib/push-client';
import { Rail, type RailKey } from './rail';
import { ConversationList } from './conversation-list';
import { ChatPanel } from './chat-panel';
import { CrmPanel } from './crm-panel';
import { SettingsPanel } from './settings-panel';
import { QuickRepliesManager } from './quick-replies';
import { TemplatesPanel } from './templates-panel';
import { FilesPanel } from './files-panel';
import { BroadcastPanel } from './broadcast-panel';
import { AiPanel } from './ai-panel';
import { TeamPanel } from './team-panel';
import { MobileTabs, MobileHeader } from './mobile-tabs';
import { BellRing, X } from 'lucide-react';

interface Member {
  user_id: string;
  full_name: string | null;
  email: string | null;
}

export function RelayShell({
  user,
  workspace,
  role,
  initialLeads,
}: {
  user: RelayUser;
  workspace: Workspace;
  role: 'admin' | 'member';
  initialLeads: Lead[];
  children?: React.ReactNode;
}) {
  const supabase = useMemo(() => createClient(), []);

  // Refs so the long-lived realtime subscription always sees current values
  // without being torn down and rebuilt on every render.
  const openConvRef = useRef<string | null>(null);
  const markReadRef = useRef<((id: string) => void) | null>(null);

  const [leads, setLeads] = useState<Lead[]>(initialLeads);
  const [conversations, setConversations] = useState<RelayConversation[]>([]);
  const [quickReplies, setQuickReplies] = useState<QuickReply[]>([]);
  const [templates, setTemplates] = useState<RelayTemplate[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [nav, setNav] = useState<RailKey>('chat');
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [crmOpen, setCrmOpen] = useState(true);
  const [isMobile, setIsMobile] = useState(false);
  const [live, setLive] = useState(false);
  const [railHover, setRailHover] = useState(false);
  const [pushBanner, setPushBanner] = useState(false);

  // ---- theme ---------------------------------------------------------------
  useEffect(() => {
    const stored = (localStorage.getItem('relay-theme') as 'light' | 'dark' | null) ??
      (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    setTheme(stored);
    document.documentElement.setAttribute('data-theme', stored);
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('relay-theme', next); } catch { /* private mode */ }
      return next;
    });
  }, []);

  // ---- PWA + notifications -------------------------------------------------
  useEffect(() => {
    registerServiceWorker();

    // Audio needs a user gesture to start. It ALSO gets suspended by iOS every
    // time the app goes to the background, so unlocking once is not enough —
    // it is re-armed on every interaction and every return to the foreground.
    const unlock = () => unlockAudio();
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock);
    window.addEventListener('focus', unlock);
    const onVis = () => { if (!document.hidden) unlockAudio(); };
    document.addEventListener('visibilitychange', onVis);

    // The service worker asks the page to play the call when a push lands while
    // Relay is backgrounded-but-alive — the common case on a phone. Without
    // this listener that push would be silent except for the OS sound.
    const onSwMessage = (e: MessageEvent) => {
      if (e.data?.type === 'relay-push' && e.data?.play) {
        unlockAudio();
        playRingtone();
      }
    };
    navigator.serviceWorker?.addEventListener('message', onSwMessage);

    if ('Notification' in window && Notification.permission === 'default') setPushBanner(true);
    // Already granted: silently refresh the subscription. Push endpoints expire,
    // and an expired one fails silently — which reads as "notifications stopped
    // working for no reason".
    if ('Notification' in window && Notification.permission === 'granted') enablePush();

    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
      window.removeEventListener('focus', unlock);
      document.removeEventListener('visibilitychange', onVis);
      navigator.serviceWorker?.removeEventListener('message', onSwMessage);
    };
  }, []);

  // ---- responsive ----------------------------------------------------------
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 900px)');
    const apply = () => {
      setIsMobile(mq.matches);
      if (mq.matches) setCrmOpen(false);
    };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, []);

  // ---- a link straight to one chat (?chat=<id>, from Taskorra; 26 Dec 2026) --
  // Taken off the address at once. The chat and its lead are fetched by id, so an
  // old chat opens without waiting for the whole list.
  const [linkChat, setLinkChat] = useState<string | null>(null);
  const listReady = conversations.length > 0;
  useEffect(() => {
    const url = new URL(window.location.href);
    const id = url.searchParams.get('chat');
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return;
    url.searchParams.delete('chat');
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    setNav('chat');
    setLinkChat(id);
  }, []);
  useEffect(() => {
    if (!linkChat || !listReady) return;
    let cancelled = false;
    (async () => {
      const { data: conv } = await supabase.from('relay_conversations').select('*').eq('id', linkChat).maybeSingle();
      if (cancelled) return;
      if (!conv) { setLinkChat(null); return; }
      const leadId = (conv as RelayConversation).lead_id;
      if (leadId) {
        const { data: lead } = await supabase.from('leads').select('*').eq('id', leadId).maybeSingle();
        if (cancelled) return;
        if (lead) setLeads((prev) => (prev.some((l) => l.id === leadId) ? prev : [lead as Lead, ...prev]));
      }
      setConversations((prev) => (prev.some((c) => c.id === linkChat) ? prev : [...prev, conv as RelayConversation]));
    })();
    return () => { cancelled = true; };
  }, [supabase, linkChat, listReady]);

  // ---- member names --------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data } = await supabase.rpc('list_workspace_members', { p_workspace_id: workspace.id });
      if (!cancelled && Array.isArray(data)) setMembers(data as Member[]);
    })();
    return () => { cancelled = true; };
  }, [supabase, workspace.id]);

  const memberName = useCallback(
    (id: string | null) => {
      if (!id) return 'Unassigned';
      if (id === user.id) return `${user.name} (you)`;
      const m = members.find((x) => x.user_id === id);
      return m?.full_name || m?.email || 'Unknown';
    },
    [members, user.id, user.name]
  );

  // ---- quick replies + templates: loaded ONCE for the whole app ------------
  // These used to be fetched inside the chat panel on every chat open — two
  // needless queries per open, part of why switching chats felt slow.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [qr, tpl] = await Promise.all([
        supabase.from('relay_quick_replies').select('*').eq('workspace_id', workspace.id).order('sort_order').order('title'),
        supabase.from('relay_templates').select('*').eq('workspace_id', workspace.id).order('sort_order').order('name'),
      ]);
      if (cancelled) return;
      if (qr.data) setQuickReplies(qr.data as QuickReply[]);
      if (tpl.data) setTemplates(tpl.data as RelayTemplate[]);
    })();

    const reloadQr = async () => {
      const { data } = await supabase.from('relay_quick_replies').select('*').eq('workspace_id', workspace.id).order('sort_order').order('title');
      if (data) setQuickReplies(data as QuickReply[]);
    };
    const reloadTpl = async () => {
      const { data } = await supabase.from('relay_templates').select('*').eq('workspace_id', workspace.id).order('sort_order').order('name');
      if (data) setTemplates(data as RelayTemplate[]);
    };
    const close = openLiveChannel(
      supabase,
      'relay-qr-tpl-' + workspace.id,
      (ch) => ch
        .on('postgres_changes', { event: '*', schema: 'public', table: 'relay_quick_replies', filter: `workspace_id=eq.${workspace.id}` }, reloadQr)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'relay_templates', filter: `workspace_id=eq.${workspace.id}` }, reloadTpl),
      () => { reloadQr(); reloadTpl(); },
    );
    return () => { cancelled = true; close(); };
  }, [supabase, workspace.id]);

  // ---- the REST of the leads, fetched in the background --------------------
  // The server sends the first 1000 so the app paints immediately; the rest
  // arrive here, a page at a time, without blocking anything. Doing this on the
  // server was what timed the function out and returned a 502.
  useEffect(() => {
    if (initialLeads.length < 1000) return; // there is no second page
    let cancelled = false;

    /** Wait for a moment the browser is not busy — never fetch mid-scroll. */
    const idle = () => new Promise<void>((resolve) => {
      const ric = (window as unknown as {
        requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
      }).requestIdleCallback;
      if (ric) ric(() => resolve(), { timeout: 3000 });
      else setTimeout(resolve, 600);
    });

    (async () => {
      // THREE THINGS KEEP THIS OFF THE USER'S SCROLL:
      //
      // 1. Only the columns the chat list actually reads. The full row carries
      //    `last_note` free text and a dozen other fields; over ~2,500 leads
      //    that is megabytes of JSON, and every JSON.parse blocks the main
      //    thread. The CRM panel fetches the complete lead on demand anyway.
      // 2. Each page waits for an idle moment first, so a fetch never lands
      //    while a finger is on the list.
      // 3. One setState at the end, not one per page — otherwise the shell
      //    re-renders (and re-merges thousands of contacts) up to 40 times.
      const LIST_COLUMNS = 'id, workspace_id, full_name, phone, stage, visa_type, updated_at, created_at, is_sample';

      const collected: Lead[] = [];
      for (let page = 1; page < 40 && !cancelled; page++) {
        await idle();
        if (cancelled) return;

        const { data, error } = await supabase
          .from('leads')
          .select(LIST_COLUMNS)
          .not('phone', 'is', null)
          .order('updated_at', { ascending: false })
          .range(page * 1000, page * 1000 + 999);

        if (error || !data || data.length === 0) break;
        collected.push(...(data as unknown as Lead[]));
        if (data.length < 1000) break;
      }

      if (cancelled || collected.length === 0) return;
      setLeads((prev) => {
        const seen = new Set(prev.map((l) => l.id));
        const fresh = collected.filter((l) => !seen.has(l.id));
        return fresh.length ? [...prev, ...fresh] : prev;
      });
    })();

    return () => { cancelled = true; };
  }, [supabase, initialLeads.length]);

  // ---- conversations + live updates ----------------------------------------
  useEffect(() => {
    let cancelled = false;
    // The database hands back at most 1000 rows per request, so a single
    // query silently dropped every chat older than the newest 1000 (about ten
    // days of chats). Load ALL of them: newest page first so the inbox shows
    // at once, then the older pages behind it.
    const PAGE = 1000;
    const page = (from: number) => supabase
      .from('relay_conversations')
      .select('*')
      .eq('workspace_id', workspace.id)
      .order('last_message_at', { ascending: false, nullsFirst: false })
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    const loadAllConversations = async () => {
      // Newest page straight away, so the inbox appears at once.
      const { data: first } = await page(0);
      if (cancelled || !first) return;
      setConversations(first as RelayConversation[]);
      if (first.length < PAGE) return;

      // Older pages behind it, the same way the leads list loads: each page
      // waits for an idle moment, and ONE state update at the end so the list
      // is not re-merged per page under the user's finger.
      const idle = () => new Promise<void>((resolve) => {
        const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
        if (ric) ric(() => resolve(), { timeout: 3000 });
        else setTimeout(resolve, 600);
      });
      const older: RelayConversation[] = [];
      for (let from = PAGE; from < 40 * PAGE; from += PAGE) {
        await idle();
        if (cancelled) return;
        const { data, error } = await page(from);
        if (error || !data || data.length === 0) break;
        older.push(...(data as RelayConversation[]));
        if (data.length < PAGE) break;
      }
      if (cancelled || older.length === 0) return;
      // Anything already in the list (newest page, or live updates since) wins.
      setConversations((prev) => {
        const seen = new Set(prev.map((c) => c.id));
        const fresh = older.filter((c) => !seen.has(c.id));
        return fresh.length ? [...prev, ...fresh] : prev;
      });
    };
    // Catch-up after a realtime gap: events missed while a phone slept are
    // gone, so refetch to bring unread counts and previews back to the truth.
    // Only the newest page can have changed while we were away, so refresh
    // that and keep the older chats as they are.
    const refreshRecent = async () => {
      const { data } = await page(0);
      if (cancelled || !data) return;
      const fresh = data as RelayConversation[];
      setConversations((prev) => {
        const seen = new Set(fresh.map((c) => c.id));
        return [...fresh, ...prev.filter((c) => !seen.has(c.id))];
      });
    };
    loadAllConversations();

    const close = openLiveChannel(
      supabase,
      'relay-convs-' + workspace.id,
      (ch) => ch.on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'relay_conversations', filter: `workspace_id=eq.${workspace.id}` },
        (payload) => {
          if (payload.eventType === 'DELETE') {
            const gone = (payload.old as { id?: string })?.id;
            if (gone) setConversations((prev) => prev.filter((c) => c.id !== gone));
            return;
          }
          const row = payload.new as RelayConversation;
          if (!row?.id) return;
          setConversations((prev) => {
            const i = prev.findIndex((c) => c.id === row.id);
            if (i === -1) return [row, ...prev];
            const copy = [...prev];
            copy[i] = row;
            return copy;
          });
        }
      ),
      refreshRecent,
    );

    return () => { cancelled = true; close(); };
  }, [supabase, workspace.id]);

  // ---- THE RINGTONE: any inbound message, any conversation -----------------
  // The chat panel has its own per-thread subscription for rendering; this one
  // exists solely so a message in a thread you are NOT looking at still rings.
  useEffect(() => {
    const close = openLiveChannel(
      supabase,
      'relay-inbound-' + workspace.id,
      (ch) => ch.on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'relay_messages', filter: `workspace_id=eq.${workspace.id}` },
        (payload) => {
          const row = payload.new as RelayMessage;
          // Internal notes are ours; they must never ring.
          if (row?.direction === 'in' && !row.is_internal) {
            playRingtone();
            // Already looking at this thread? Then it is read on arrival.
            if (openConvRef.current && row.conversation_id === openConvRef.current) {
              markReadRef.current?.(row.conversation_id);
            }
            // Title flash so a background tab shows it too.
            if (document.hidden) {
              const original = document.title;
              document.title = '🟢 New message — Migrizo';
              const back = () => { document.title = original; document.removeEventListener('visibilitychange', back); };
              document.addEventListener('visibilitychange', back);
            }
          }
        }
      ),
      // A ringtone cannot be replayed for a missed message, and the
      // conversations catch-up already restores the unread badges.
    );
    return close;
  }, [supabase, workspace.id]);

  // ---- leads live ----------------------------------------------------------
  useEffect(() => {
    const close = openLiveChannel(
      supabase,
      'relay-leads-' + workspace.id,
      (ch) => ch.on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'leads', filter: `workspace_id=eq.${workspace.id}` },
        (payload) => {
          setLeads((prev) => {
            if (payload.eventType === 'DELETE') {
              const gone = (payload.old as { id?: string })?.id;
              return gone ? prev.filter((l) => l.id !== gone) : prev;
            }
            const row = payload.new as Lead;
            if (!row?.id) return prev;
            if (!row.phone) return prev.filter((l) => l.id !== row.id);
            const idx = prev.findIndex((l) => l.id === row.id);
            if (idx === -1) return [row, ...prev];
            const copy = [...prev];
            copy[idx] = { ...copy[idx], ...row };
            return copy;
          });
        }
      ),
      // Catch-up: only what changed while we were away — the full list is
      // thousands of rows and must never be refetched on a wake-up.
      async () => {
        const since = new Date(Date.now() - 6 * 3_600_000).toISOString();
        const { data } = await supabase
          .from('leads')
          .select('id, workspace_id, full_name, phone, stage, visa_type, updated_at, created_at, is_sample')
          .eq('workspace_id', workspace.id)
          .gte('updated_at', since)
          .order('updated_at', { ascending: false })
          .limit(500);
        if (!data?.length) return;
        setLeads((prev) => {
          const byId = new Map(prev.map((l) => [l.id, l]));
          for (const row of data as unknown as Lead[]) {
            byId.set(row.id, { ...(byId.get(row.id) || {}), ...row } as Lead);
          }
          return [...byId.values()];
        });
      },
      (up) => setLive(up),
    );
    return close;
  }, [supabase, workspace.id]);

  // ---- the lists -----------------------------------------------------------
  const contacts = useMemo(() => mergeContacts(leads, conversations), [leads, conversations]);

  // Chats nav shows ONLY real conversations — the inbox, not the database.
  // (Spotlight is a filter chip inside the list itself, not a separate page.)
  const chatContacts = useMemo(() => contacts.filter((c) => c.lastMessageAt || c.conversationId), [contacts]);

  const selected: Contact | null = useMemo(
    () => contacts.find((c) => c.key === selectedKey) ?? null,
    [contacts, selectedKey]
  );

  useEffect(() => {
    if (!linkChat) return;
    const hit = contacts.find((c) => c.conversationId === linkChat);
    if (hit) { setSelectedKey(hit.key); setLinkChat(null); }
  }, [contacts, linkChat]);

  /**
   * Clearing the unread badge.
   *
   * Two things happen, deliberately, and in this order:
   *   1. the local conversation row is zeroed IMMEDIATELY, so the badge in the
   *      list and on the rail disappears the moment you open the chat rather
   *      than after a database round-trip;
   *   2. the write goes to Postgres, and realtime confirms it for every other
   *      device the team has open.
   *
   * The write is a plain UPDATE rather than the RPC: it runs under the same RLS
   * policy as everything else here, so there is one permission path to reason
   * about instead of two.
   */
  const markRead = useCallback(
    async (conversationId: string) => {
      setConversations((prev) =>
        prev.map((c) => (c.id === conversationId && c.unread_count !== 0 ? { ...c, unread_count: 0 } : c))
      );
      const { error } = await supabase
        .from('relay_conversations')
        .update({ unread_count: 0 })
        .eq('id', conversationId);
      if (error) console.error('[relay] could not mark read', error.message);
    },
    [supabase]
  );

  // Opening a chat reads it. So does coming back to the tab with one open.
  useEffect(() => {
    if (selected?.conversationId && selected.unread > 0) markRead(selected.conversationId);
  }, [selected?.conversationId, selected?.unread, markRead]);

  useEffect(() => {
    const onFocus = () => { if (selected?.conversationId) markRead(selected.conversationId); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [selected?.conversationId, markRead]);
  const totalUnread = useMemo(() => contacts.reduce((n, c) => n + c.unread, 0), [contacts]);

  useEffect(() => { openConvRef.current = selected?.conversationId ?? null; }, [selected?.conversationId]);
  useEffect(() => { markReadRef.current = markRead; }, [markRead]);

  const showList = !isMobile || !selected;
  const showChat = !isMobile || !!selected;

  const isChatNav = nav === 'chat' || nav === 'contacts';
  const listForNav = nav === 'contacts' ? contacts : chatContacts;

  async function turnOnPush() {
    setPushBanner(false);
    const r = await enablePush();
    if (r === 'denied') alert('Notifications were blocked. Enable them for chat.migrizo.com in your browser settings.');
  }

  return (
    // `height: 100dvh` alone is not enough on a phone: the value can lag behind
    // the browser chrome collapsing, leaving the app taller than what you can
    // actually see — which pushed the composer up into mid-screen with dead
    // space beneath it. Pinning to the viewport with position:fixed makes the
    // app exactly as tall as the visible area, always.
    <div
      style={{
        position: 'fixed',
        inset: 0,
        height: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        background: 'var(--bg)',
      }}
    >
      {pushBanner && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            // The notch/Dynamic Island sits ON TOP of the viewport. Without this
            // inset the banner rendered underneath it and the "Turn on" button
            // was physically unreachable on a Pro Max.
            padding: '10px 14px',
            paddingTop: 'calc(10px + env(safe-area-inset-top))',
            background: 'var(--teal)',
            color: '#fff',
            fontSize: 12.5,
            fontWeight: 600,
            flex: 'none',
            flexWrap: 'wrap',
          }}
        >
          <BellRing size={15} style={{ flex: 'none' }} />
          <span style={{ flex: 1, minWidth: 150, lineHeight: 1.4 }}>Turn on notifications so a client message rings on this device.</span>
          <button
            onClick={turnOnPush}
            style={{ background: '#fff', color: 'var(--teal-2)', border: 0, borderRadius: 8, padding: '8px 16px', fontSize: 13, fontWeight: 700, cursor: 'pointer', flex: 'none', minHeight: 36 }}
          >
            Turn on
          </button>
          <button onClick={() => setPushBanner(false)} aria-label="Dismiss" style={{ background: 'transparent', border: 0, color: '#fff', cursor: 'pointer', display: 'flex', flex: 'none', padding: 6 }}>
            <X size={16} />
          </button>
        </div>
      )}

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {/* On a phone the list needs its own title bar, or the status bar
            (clock, battery) renders straight on top of the search field. */}
        {isMobile && showList && (
          <MobileHeader
            title={NAV_TITLES[nav] || 'Relay'}
            theme={theme}
            onToggleTheme={toggleTheme}
            userName={user.name}
          />
        )}

      <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
        {/* Desktop only. The rail floats over the list while merely hovered, so
            this spacer holds its 62px of layout and nothing lurches sideways.
            A phone gets a bottom tab bar instead — see below. */}
        {!isMobile && (
          <div style={{ position: 'relative', width: 62, flex: 'none' }}>
            <Rail
              active={nav}
              onSelect={setNav}
              theme={theme}
              onToggleTheme={toggleTheme}
              userName={user.name}
              unread={totalUnread}
              isMobile={false}
              onHoverChange={setRailHover}
              hovering={railHover}
              showBroadcast={role === 'admin'}
            />
          </div>
        )}

        {isChatNav ? (
          <>
            {showList && (
              <ConversationList
                contacts={listForNav}
                mode={nav === 'contacts' ? 'contacts' : 'chats'}
                selectedKey={selectedKey}
                onSelect={(c) => setSelectedKey(c.key)}
                isMobile={isMobile}
              />
            )}
            {showChat && (
              <ChatPanel
                contact={selected}
                workspaceId={workspace.id}
                role={role}
                quickReplies={quickReplies}
                templates={templates}
                crmOpen={crmOpen}
                onToggleCrm={() => setCrmOpen((v) => !v)}
                onBack={() => setSelectedKey(null)}
                onDeleted={() => setSelectedKey(null)}
                isMobile={isMobile}
              />
            )}
            {selected && crmOpen && !isMobile && <CrmPanel contact={selected} memberName={memberName} />}
            {selected && crmOpen && isMobile && (
              <div onClick={() => setCrmOpen(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', zIndex: 40 }}>
                <div onClick={(e) => e.stopPropagation()} className="animate-fade-in" style={{ position: 'absolute', top: 0, right: 0, bottom: 0, display: 'flex' }}>
                  <CrmPanel contact={selected} memberName={memberName} onClose={() => setCrmOpen(false)} />
                </div>
              </div>
            )}
          </>
        ) : nav === 'quickreplies' ? (
          <QuickRepliesManager workspaceId={workspace.id} />
        ) : nav === 'templates' ? (
          <TemplatesPanel workspaceId={workspace.id} />
        ) : nav === 'files' ? (
          <FilesPanel workspaceId={workspace.id} contacts={contacts} isAdmin={role === 'admin'} onOpenChat={(key) => { setNav('chat'); setSelectedKey(key); }} />
        ) : nav === 'broadcast' ? (
          <BroadcastPanel isMobile={isMobile} isAdmin={role === 'admin'} onOpenChat={(leadId) => { setNav('chat'); setSelectedKey(leadId); }} />
        ) : nav === 'assistant' ? (
          <AiPanel isMobile={isMobile} onOpenChat={(key) => { setNav('chat'); setSelectedKey(key); }} />
        ) : nav === 'team' ? (
          <TeamPanel isMobile={isMobile} onOpenChat={(key) => { setNav('chat'); setSelectedKey(key); }} />
        ) : (
          <SettingsPanel
            user={user}
            workspace={workspace}
            role={role}
            leadCount={leads.length}
            live={live}
            theme={theme}
            onToggleTheme={toggleTheme}
            onOpenChat={(key) => { setNav('chat'); setSelectedKey(key); }}
          />
        )}
      </div>

        {/* Bottom tabs: thumb-reachable, and hidden while a chat is open so the
            conversation owns the whole screen. */}
        {isMobile && !selected && (
          <MobileTabs active={nav} onSelect={(k) => { setNav(k); setSelectedKey(null); }} unread={totalUnread} showBroadcast={role === 'admin'} />
        )}
      </div>
    </div>
  );
}

const NAV_TITLES: Partial<Record<RailKey, string>> = {
  chat: 'Chats',
  contacts: 'Contacts',
  files: 'Files',
  quickreplies: 'Quick replies',
  templates: 'Templates',
  broadcast: 'Broadcast',
  assistant: 'Assistant',
  settings: 'Settings',
};
