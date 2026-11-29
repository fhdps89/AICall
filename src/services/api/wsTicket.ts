import { authFetch } from "./authFetch";

const DEFAULT_TICKET_TIMEOUT_MS = 5000;

/**
 * Asks the server for a one-time WebSocket ticket (POST /api/ws-ticket, 30 s, single use) so the socket URL
 * carries `?ticket=` instead of the Firebase ID token (CL-11). Ask again for every (re)connection: a used
 * ticket is gone. Resolves null on any failure; callers then use the old `?token=` URL, which the server
 * still accepts during the transition. Never logs the ticket.
 */
export async function fetchWsTicket(
  opts: { timeoutMs?: number; fetcher?: typeof authFetch } = {}
): Promise<string | null> {
  const timeoutMs = Math.max(0, opts.timeoutMs ?? DEFAULT_TICKET_TIMEOUT_MS);
  const fetcher = opts.fetcher ?? authFetch;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const res = await Promise.race([
      fetcher("/api/ws-ticket", { method: "POST", signal: abort.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new Error("ws ticket timeout"));
        }, timeoutMs);
      }),
    ]);
    if (!res.ok) return null;
    const json = await res.json();
    const ticket = json?.ok === true ? json.ticket : null;
    return typeof ticket === "string" && ticket.length > 0 ? ticket : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
