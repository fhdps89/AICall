/**
 * One-time WebSocket tickets (CL-11). Browsers cannot set headers on a WebSocket, so the Firebase ID token
 * used to ride in the `?token=` query, where proxy and platform access logs can keep a one-hour token.
 * The app now POSTs /api/ws-ticket with its Bearer token and opens the socket with `?ticket=` instead:
 * a random value that lives 30 seconds, is bound to the uid it was issued for, and is deleted the moment
 * the upgrade consumes it. Memory only; a server restart just makes the client ask for a new one.
 * The ID token stays on the server side of the ticket so the upgrade can still load the user's key.
 */
import crypto from 'crypto';

export const WS_TICKET_TTL_MS = 30_000;
/** Outstanding tickets kept at most; the oldest go first so a flood cannot grow memory. */
export const WS_TICKET_MAX = 200;

interface TicketEntry {
  uid: string;
  idToken: string;
  expiresAt: number;
}

export interface ConsumedWsTicket {
  uid: string;
  idToken: string;
}

const tickets = new Map<string, TicketEntry>();

function purgeExpired(now: number): void {
  for (const [id, t] of tickets) {
    if (t.expiresAt <= now) tickets.delete(id);
  }
}

export function issueWsTicket(uid: string, idToken: string, now = Date.now()): { ticket: string; expiresInSec: number } {
  purgeExpired(now);
  while (tickets.size >= WS_TICKET_MAX) {
    const oldest = tickets.keys().next().value;
    if (oldest === undefined) break;
    tickets.delete(oldest);
  }
  const ticket = crypto.randomBytes(32).toString('base64url');
  tickets.set(ticket, { uid, idToken, expiresAt: now + WS_TICKET_TTL_MS });
  return { ticket, expiresInSec: WS_TICKET_TTL_MS / 1000 };
}

/** Returns the ticket's owner and deletes it right away (one use). Unknown, used or expired: null. */
export function consumeWsTicket(ticket: unknown, now = Date.now()): ConsumedWsTicket | null {
  if (typeof ticket !== 'string' || !ticket) return null;
  const t = tickets.get(ticket);
  if (!t) return null;
  tickets.delete(ticket);
  if (t.expiresAt <= now) return null;
  return { uid: t.uid, idToken: t.idToken };
}

export interface WsUpgradeAuthDeps {
  verifyIdToken: (token: string) => Promise<{ uid: string }>;
  now?: number;
}

/**
 * Auth for a WebSocket upgrade URL. `?ticket=` wins: it is consumed on the spot and a bad one is final
 * (no silent fall-through to a token that rides along). The old `?token=` Firebase ID token is still
 * accepted only while clients roll over to tickets.
 * TODO(CL-11): remove the `?token=` branch one release after the ticket client has shipped.
 */
export async function authenticateWsUpgrade(
  requestUrl: string,
  deps: WsUpgradeAuthDeps
): Promise<ConsumedWsTicket> {
  const params = new URL(requestUrl || '/', 'http://localhost').searchParams;
  const ticket = params.get('ticket');
  if (ticket !== null) {
    const t = consumeWsTicket(ticket, deps.now);
    if (!t) throw new Error('invalid ws ticket');
    return t;
  }
  const idToken = params.get('token') || '';
  const user = await deps.verifyIdToken(idToken);
  return { uid: user.uid, idToken };
}

export function wsTicketCountForTest(): number {
  return tickets.size;
}

export function resetWsTicketsForTest(): void {
  tickets.clear();
}
