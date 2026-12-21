// The 24-hour WhatsApp window. Its own file, with no imports, because the chat
// screen (a browser component) needs it and must not load the send code.

export const WINDOW_MS = 24 * 60 * 60 * 1000;

export interface WindowState {
  open: boolean;
  expiresAt: string | null;
  msLeft: number;
}

/** Derived from the last inbound message, never stored — it cannot go stale. */
export function windowState(lastInboundAt: string | null | undefined): WindowState {
  if (!lastInboundAt) return { open: false, expiresAt: null, msLeft: 0 };
  const started = new Date(lastInboundAt).getTime();
  if (Number.isNaN(started)) return { open: false, expiresAt: null, msLeft: 0 };
  const expires = started + WINDOW_MS;
  const msLeft = expires - Date.now();
  return {
    open: msLeft > 0,
    expiresAt: new Date(expires).toISOString(),
    msLeft: Math.max(0, msLeft),
  };
}

/** "6h 12m left" — the countdown shown in the composer. */
export function formatWindow(msLeft: number): string {
  if (msLeft <= 0) return 'closed';
  const mins = Math.floor(msLeft / 60000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0) return `${h}h ${m}m left`;
  return `${m}m left`;
}

