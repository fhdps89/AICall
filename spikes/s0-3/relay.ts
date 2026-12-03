import type { Express, Request, Response } from 'express';
import type http from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { Clock } from '../../server/adapters/clock.js';
import { safeSecretEqual } from '../../server/lib/crypto.js';
import type { SpikeLogger } from '../s0-1/logger.js';

export const LIVE_RELAY_WS_PATH = '/internal/spike/live';
export const LIVE_RELAY_REPORT_PATH = '/internal/spike/live/report';

export const MAX_PENDING_AUDIO_FRAMES = 500;
export const MAX_CONSECUTIVE_RECONNECTS = 3;

export interface LiveRelayConnectOptions {
  callId: string;
  resumeHandle?: string;
  onAudio: (pcm24k: Uint8Array) => void;
  onTurnComplete: (offsetMs: number) => void;
  onGoAway: (info: { timeLeft?: string; resumeHandle?: string }) => void;
  onResumeHandle?: (handle: string) => void;
  onUsage: (usage: { promptTokenCount: number | null; totalTokens?: number }) => void;
  onError: (err: { code: string; detail: string }) => void;
  onClose?: () => void;
}

export interface LiveRelayConnection {
  sendAudio(pcm16k: Uint8Array, seq: number): void;
  injectText(turn: { kind: 'nudge' | 'wrap_up'; text: string }): Promise<void>;
  close(): Promise<void> | void;
}

export type ConnectLiveFn = (opts: LiveRelayConnectOptions) => Promise<LiveRelayConnection>;

export interface LiveRelayDeps {
  connectLive: ConnectLiveFn;
  clock: Clock;
  logger: SpikeLogger;
  internalSecret: string;
  /**
   * How long a session whose last client socket closed abnormally (e.g. proxy cut, close 1006;
   * anything but 1000) waits for the client to re-attach with the same call_id before the Live
   * session is torn down. A last socket closing with 1000 ends the session immediately.
   */
  detachGraceMs?: number;
}

export const DEFAULT_DETACH_GRACE_MS = 30_000;

/** Ended call_ids remembered so a late init cannot resurrect them (oldest evicted first). */
const MAX_ENDED_CALLS = 200;

/** Class the client reports with `attach_class` right after its socket became current (promote). */
export type AttachClass = 'initial' | 'rollover' | 'reconnect';

function parseAttachClass(value: unknown): AttachClass | null {
  return value === 'initial' || value === 'rollover' || value === 'reconnect' ? value : null;
}

export interface LiveRelayResumeRecord {
  attempt: number;
  started_at: string;
  completed_at: string;
  duration_ms: number;
  used_resume_handle: boolean;
  ok: boolean;
  error_class: string | null;
}

export interface LiveRelayTextInjectionRecord {
  at: string;
  kind: 'nudge' | 'wrap_up';
  ok: boolean;
  error_class: string | null;
}

export interface LiveRelayEvent {
  ts: string;
  type:
    | 'session_init'
    | 'live_connected'
    | 'usage_received'
    | 'go_away_received'
    | 'turn_complete'
    | 'reconnect_started'
    | 'reconnect_completed'
    | 'reconnect_failed'
    | 'audio_queue_overflow'
    | 'text_injection'
    | 'live_error'
    | 'client_socket_attached'
    | 'client_socket_classified'
    | 'client_socket_detached'
    | 'session_ended';
  meta?: Record<string, unknown>;
}

export interface LiveRelayReport {
  call_id: string | null;
  status: 'idle' | 'active' | 'resuming' | 'ended';
  first_turn_prompt_token_count: number | null;
  first_turn_prompt_token_received: boolean;
  go_away_count: number;
  /**
   * Every client<->server socket attached to an existing session by the same call_id, counted at
   * attach time. Distinct from Gemini goAway resumes; not required to equal rollovers + reconnects.
   */
  client_socket_attaches: number;
  /**
   * Sockets the client promoted as a proactive rollover (current never lost before the promote),
   * counted when its `attach_class: 'rollover'` message arrives.
   */
  client_socket_rollovers: number;
  /**
   * Sockets the client promoted after current was lost, counted when its
   * `attach_class: 'reconnect'` message arrives. `initial` and unknown values count in neither.
   */
  client_socket_reconnects: number;
  ai_audio_chunks: number;
  user_audio_frames: number;
  resumes: LiveRelayResumeRecord[];
  text_injections: LiveRelayTextInjectionRecord[];
  events: LiveRelayEvent[];
}

export interface LiveRelayController {
  getReport(): LiveRelayReport;
  handleConnection(ws: WebSocket): void;
}

export interface LiveRelayAttachment {
  wss: WebSocketServer;
  controller: LiveRelayController;
  getReport: () => LiveRelayReport;
}

function classifyRelayError(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; status?: unknown; name?: unknown };
    if (typeof rec.code === 'string' && rec.code.length > 0) {
      return rec.code;
    }
    if (typeof rec.status === 'number') {
      return `HTTP_${rec.status}`;
    }
    if (typeof rec.name === 'string' && rec.name.length > 0) {
      return rec.name;
    }
  }
  return 'UNKNOWN_ERROR';
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return Buffer.from(data);
}

function sendWsJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Creates stateful in-memory controller for S0-3 Gemini Live relay and reporting.
 * State transitions are driven by WS/Live events. The only timer is the per-session detach grace
 * timer (`detachGraceMs`), armed when the last client socket closes with a code other than 1000. This timer is
 * an exception to the no-internal-timers rule for server code; an injected scheduler is a
 * follow-up.
 */
export function createLiveRelayController(deps: LiveRelayDeps): LiveRelayController {
  const state: LiveRelayReport = {
    call_id: null,
    status: 'idle',
    first_turn_prompt_token_count: null,
    first_turn_prompt_token_received: false,
    go_away_count: 0,
    client_socket_attaches: 0,
    client_socket_rollovers: 0,
    client_socket_reconnects: 0,
    ai_audio_chunks: 0,
    user_audio_frames: 0,
    resumes: [],
    text_injections: [],
    events: [],
  };

  const pushEvent = (type: LiveRelayEvent['type'], meta?: Record<string, unknown>): void => {
    state.events.push({
      ts: deps.clock.now().toISOString(),
      type,
      ...(meta ? { meta } : {}),
    });
  };

  interface RelaySession {
    callId: () => string;
    isEnded: () => boolean;
    attach: (next: WebSocket) => void;
    onMessage: (data: RawData, isBinary: boolean, from: WebSocket) => void;
    onSocketClose: (from: WebSocket, code: number) => void;
  }

  const sessions = new Map<string, RelaySession>();
  const endedCalls = new Map<string, string>(); // call_id -> end_reason, insertion-ordered
  const detachGraceMs = deps.detachGraceMs ?? DEFAULT_DETACH_GRACE_MS;

  const createSession = (initialWs: WebSocket): RelaySession => {
    // `ws` is the socket outbound messages go to. A proxy-forced reconnect swaps it for the new
    // socket; the Gemini Live session, resume handle and counters below survive the swap.
    let ws = initialWs;
    const sockets = new Set<WebSocket>([initialWs]);
    const classifiedSockets = new WeakSet<WebSocket>(); // each socket reports its class once
    let detachTimer: ReturnType<typeof setTimeout> | null = null;
    let readySent = false;
    let initialized = false;
    let sessionEnded = false;
    let callId = '';
    let latestResumeHandle: string | undefined;
    let turnInProgress = false;
    let firstTurnSettled = false;
    let pendingGoAwayReconnect = false;
    let isReconnecting = false;
    let isConnecting = false;
    let closedDuringConnect = false;
    let consecutiveReconnects = 0;
    let currentConn: LiveRelayConnection | null = null;
    let activeToken = 0;
    let aiAudioSeq = 0;
    const pendingAudioQueue: Array<{ pcm16k: Uint8Array; seq: number }> = [];

    const flushPendingAudioQueue = (): void => {
      if (!currentConn || isReconnecting || sessionEnded || pendingAudioQueue.length === 0) {
        return;
      }
      const queuedFrames = pendingAudioQueue.splice(0, pendingAudioQueue.length);
      queuedFrames.sort((a, b) => a.seq - b.seq);
      for (const queued of queuedFrames) {
        if (!currentConn || isReconnecting || sessionEnded) {
          break;
        }
        currentConn.sendAudio(queued.pcm16k, queued.seq);
      }
    };

    const openLiveConnection = async (resumeHandle?: string): Promise<boolean> => {
      const connToken = activeToken + 1;
      activeToken = connToken;
      isConnecting = true;
      closedDuringConnect = false;

      let conn: LiveRelayConnection;
      try {
        conn = await deps.connectLive({
          callId,
          resumeHandle,
          onResumeHandle: (handle) => {
            if (connToken !== activeToken || sessionEnded) return;
            latestResumeHandle = handle;
          },
          onAudio: () => {
            if (connToken !== activeToken || sessionEnded) return;
            turnInProgress = true;
            aiAudioSeq += 1;
            state.ai_audio_chunks += 1;
            sendWsJson(ws, { type: 'audio', seq: aiAudioSeq });
          },
          onUsage: (usage) => {
            if (connToken !== activeToken || sessionEnded) return;
            pushEvent('usage_received', {
              prompt_token_count: usage.promptTokenCount,
            });
            if (
              !firstTurnSettled &&
              !state.first_turn_prompt_token_received &&
              typeof usage.promptTokenCount === 'number'
            ) {
              state.first_turn_prompt_token_count = usage.promptTokenCount;
              state.first_turn_prompt_token_received = true;
            }
          },
          onGoAway: (info) => {
            if (connToken !== activeToken || sessionEnded) return;
            if (info.resumeHandle) {
              latestResumeHandle = info.resumeHandle;
            }
            state.go_away_count += 1;
            pushEvent('go_away_received', {
              turn_in_progress: turnInProgress,
              time_left: info.timeLeft ?? null,
              has_resume_handle: Boolean(latestResumeHandle),
            });
            deps.logger.info('spike_live_go_away', {
              call_id: callId,
              turn_in_progress: turnInProgress,
            });

            if (turnInProgress) {
              // Wait until current turn completes before reconnecting
              pendingGoAwayReconnect = true;
              return;
            }

            void triggerReconnect();
          },
          onTurnComplete: (offsetMs) => {
            if (connToken !== activeToken || sessionEnded) return;
            firstTurnSettled = true;
            turnInProgress = false;
            consecutiveReconnects = 0;
            pushEvent('turn_complete', { offset_ms: offsetMs });

            if (pendingGoAwayReconnect && !isReconnecting) {
              pendingGoAwayReconnect = false;
              void triggerReconnect();
            }
          },
          onError: (err) => {
            if (connToken !== activeToken || sessionEnded) return;
            pushEvent('live_error', { code: err.code });
            deps.logger.warn('spike_live_engine_error', { call_id: callId, code: err.code });
          },
          onClose: () => {
            if (connToken !== activeToken || sessionEnded) return;
            currentConn = null;
            turnInProgress = false;
            pendingGoAwayReconnect = false;
            if (isConnecting) {
              closedDuringConnect = true;
              return;
            }
            void triggerReconnect();
          },
        });
      } finally {
        isConnecting = false;
      }

      if (sessionEnded || connToken !== activeToken) {
        await conn.close();
        return false;
      }

      if (closedDuringConnect) {
        closedDuringConnect = false;
        try {
          await conn.close();
        } catch {
          // Best-effort close when connection closed immediately upon connect
        }
        pushEvent('live_connected', { used_resume_handle: Boolean(resumeHandle) });
        return true;
      }

      currentConn = conn;
      pushEvent('live_connected', { used_resume_handle: Boolean(resumeHandle) });
      flushPendingAudioQueue();
      return false;
    };

    const triggerReconnect = async (): Promise<void> => {
      if (isReconnecting || sessionEnded) {
        return;
      }
      if (consecutiveReconnects >= MAX_CONSECUTIVE_RECONNECTS) {
        pushEvent('reconnect_failed', {
          attempt: state.resumes.length + 1,
          duration_ms: 0,
          error_class: 'MAX_CONSECUTIVE_RECONNECTS',
        });
        deps.logger.error('spike_live_reconnect_exhausted', {
          call_id: callId,
          consecutive_reconnects: consecutiveReconnects,
        });
        await closeSession('engine_error');
        notifyEndedAndCloseAll('engine_error', 1011, 'live_reconnect_exhausted');
        return;
      }
      consecutiveReconnects += 1;
      isReconnecting = true;
      state.status = 'resuming';
      const attempt = state.resumes.length + 1;
      const startedAt = deps.clock.now();
      const startedAtIso = startedAt.toISOString();
      const handleToUse = latestResumeHandle;

      pushEvent('reconnect_started', {
        attempt,
        used_resume_handle: Boolean(handleToUse),
      });
      sendWsJson(ws, { type: 'resuming' });

      // Invalidate old connection callbacks before closing
      const prevConn = currentConn;
      currentConn = null;
      activeToken += 1;
      if (prevConn) {
        try {
          await prevConn.close();
        } catch {
          // Best-effort close before opening resumed session
        }
      }

      try {
        const closedImmediately = await openLiveConnection(handleToUse);
        if (sessionEnded) {
          isReconnecting = false;
          return;
        }
        const completedAt = deps.clock.now();
        const durationMs = Math.max(0, completedAt.getTime() - startedAt.getTime());
        state.resumes.push({
          attempt,
          started_at: startedAtIso,
          completed_at: completedAt.toISOString(),
          duration_ms: durationMs,
          used_resume_handle: Boolean(handleToUse),
          ok: true,
          error_class: null,
        });
        state.status = 'active';
        isReconnecting = false;
        if (!closedImmediately) {
          flushPendingAudioQueue();
        }
        pushEvent('reconnect_completed', { attempt, duration_ms: durationMs });
        deps.logger.info('spike_live_reconnected', {
          call_id: callId,
          attempt,
          duration_ms: durationMs,
          used_resume_handle: Boolean(handleToUse),
        });
        sendWsJson(ws, { type: 'resumed' });
        if (closedImmediately) {
          void triggerReconnect();
        }
      } catch (err) {
        const completedAt = deps.clock.now();
        const durationMs = Math.max(0, completedAt.getTime() - startedAt.getTime());
        const errorClass = classifyRelayError(err);
        state.resumes.push({
          attempt,
          started_at: startedAtIso,
          completed_at: completedAt.toISOString(),
          duration_ms: durationMs,
          used_resume_handle: Boolean(handleToUse),
          ok: false,
          error_class: errorClass,
        });
        isReconnecting = false;
        pushEvent('reconnect_failed', { attempt, duration_ms: durationMs, error_class: errorClass });
        deps.logger.error('spike_live_reconnect_failed', {
          call_id: callId,
          attempt,
          error_class: errorClass,
        });
        if (!sessionEnded) {
          await closeSession('engine_error');
          notifyEndedAndCloseAll('engine_error', 1011, 'live_reconnect_failed');
        }
      }
    };

    const notifyEndedAndCloseAll = (endReason: string, closeCode: number, closeReason: string): void => {
      for (const sock of sockets) {
        sendWsJson(sock, { type: 'ended', end_reason: endReason });
        if (sock.readyState === sock.OPEN) {
          sock.close(closeCode, closeReason);
        }
      }
    };

    const closeSession = async (endReason: string): Promise<void> => {
      if (sessionEnded) {
        return;
      }
      sessionEnded = true;
      if (detachTimer) {
        clearTimeout(detachTimer);
        detachTimer = null;
      }
      if (callId) {
        sessions.delete(callId);
        endedCalls.delete(callId);
        endedCalls.set(callId, endReason);
        if (endedCalls.size > MAX_ENDED_CALLS) {
          endedCalls.delete(endedCalls.keys().next().value as string);
        }
      }
      if (state.call_id === callId) {
        state.status = 'ended';
      }
      pendingAudioQueue.length = 0;
      const conn = currentConn;
      currentConn = null;
      activeToken += 1;
      if (conn) {
        try {
          await conn.close();
        } catch {
          // Ignore close errors during teardown
        }
      }
      pushEvent('session_ended', { end_reason: endReason });
      deps.logger.info('spike_live_ended', { call_id: callId, end_reason: endReason });
    };

    const onMessage = (data: RawData, isBinary: boolean, from: WebSocket): void => {
      if (sessionEnded) {
        return;
      }

      if (isBinary) {
        if (!initialized) {
          return;
        }
        const buf = rawDataToBuffer(data);
        if (buf.byteLength < 4) {
          return;
        }
        const seq = buf.readUInt32BE(0);
        const pcm16k = new Uint8Array(buf.buffer, buf.byteOffset + 4, buf.byteLength - 4);
        state.user_audio_frames += 1;
        if (isReconnecting || !currentConn) {
          if (pendingAudioQueue.length < MAX_PENDING_AUDIO_FRAMES) {
            pendingAudioQueue.push({ pcm16k, seq });
          } else {
            pushEvent('audio_queue_overflow', {
              seq,
              max_frames: MAX_PENDING_AUDIO_FRAMES,
            });
            deps.logger.warn('spike_live_audio_queue_overflow', {
              call_id: callId,
              seq,
              max_frames: MAX_PENDING_AUDIO_FRAMES,
            });
          }
        } else {
          currentConn.sendAudio(pcm16k, seq);
        }
        return;
      }

      const text = rawDataToBuffer(data).toString('utf8');
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }

      const msgType = parsed.type;
      if (msgType === 'init' && !initialized && typeof parsed.call_id === 'string') {
        initialized = true;
        callId = parsed.call_id;
        state.call_id = callId;
        state.status = 'active';
        pushEvent('session_init', { call_id: callId });
        deps.logger.info('spike_live_init', { call_id: callId });

        void openLiveConnection(undefined)
          .then((closedImmediately) => {
            if (!sessionEnded) {
              readySent = true;
              for (const sock of sockets) sendWsJson(sock, { type: 'ready' });
              if (closedImmediately) {
                void triggerReconnect();
              }
            }
          })
          .catch((err: unknown) => {
            const errorClass = classifyRelayError(err);
            pushEvent('live_error', { code: errorClass });
            deps.logger.error('spike_live_connect_failed', { call_id: callId, error_class: errorClass });
            void closeSession('engine_error').then(() => {
              notifyEndedAndCloseAll('engine_error', 1011, 'live_connect_failed');
            });
          });
        return;
      }

      if (msgType === 'attach_class' && initialized) {
        // Sent by the client right after the socket was promoted; the class is its promote-time
        // verdict, so it cannot ride on `init` (which goes out before `ready`).
        const attachClass = parseAttachClass(parsed.attach_reason);
        if (attachClass === null || classifiedSockets.has(from)) return;
        classifiedSockets.add(from);
        if (attachClass === 'rollover') state.client_socket_rollovers += 1;
        else if (attachClass === 'reconnect') state.client_socket_reconnects += 1;
        pushEvent('client_socket_classified', {
          reason: attachClass,
          rollovers: state.client_socket_rollovers,
          reconnects: state.client_socket_reconnects,
        });
        deps.logger.info('spike_live_client_socket_classified', { call_id: callId, reason: attachClass });
        return;
      }

      if (msgType === 'inject_text' && initialized) {
        const kind = parsed.kind === 'wrap_up' ? 'wrap_up' : 'nudge';
        const injectBody = typeof parsed.text === 'string' ? parsed.text : '';
        if (!currentConn || isReconnecting) {
          const at = deps.clock.now().toISOString();
          state.text_injections.push({
            at,
            kind,
            ok: false,
            error_class: 'NOT_CONNECTED',
          });
          pushEvent('text_injection', { kind, ok: false, error_class: 'NOT_CONNECTED' });
          sendWsJson(ws, { type: 'inject_text_result', kind, ok: false });
          return;
        }

        void currentConn
          .injectText({ kind, text: injectBody })
          .then(() => {
            const at = deps.clock.now().toISOString();
            state.text_injections.push({ at, kind, ok: true, error_class: null });
            pushEvent('text_injection', { kind, ok: true });
            deps.logger.info('spike_live_text_injected', { call_id: callId, kind, ok: true });
            sendWsJson(ws, { type: 'inject_text_result', kind, ok: true });
          })
          .catch((err: unknown) => {
            const errorClass = classifyRelayError(err);
            const at = deps.clock.now().toISOString();
            state.text_injections.push({ at, kind, ok: false, error_class: errorClass });
            pushEvent('text_injection', { kind, ok: false, error_class: errorClass });
            deps.logger.warn('spike_live_text_inject_failed', {
              call_id: callId,
              kind,
              error_class: errorClass,
            });
            sendWsJson(ws, { type: 'inject_text_result', kind, ok: false });
          });
        return;
      }

      if (msgType === 'end' && initialized) {
        const endReason = typeof parsed.end_reason === 'string' ? parsed.end_reason : 'user_hangup';
        void closeSession(endReason).then(() => {
          notifyEndedAndCloseAll(endReason, 1000, endReason);
        });
      }
    };

    const attach = (next: WebSocket): void => {
      if (sessionEnded) return;
      if (detachTimer) {
        clearTimeout(detachTimer);
        detachTimer = null;
      }
      sockets.add(next);
      ws = next;
      state.client_socket_attaches += 1;
      pushEvent('client_socket_attached', {
        attach_count: state.client_socket_attaches,
        open_sockets: sockets.size,
      });
      deps.logger.info('spike_live_client_socket_attached', {
        call_id: callId,
        attach_count: state.client_socket_attaches,
      });
      // If Live is not up yet, the init flow broadcasts a single `ready` to every socket instead.
      if (readySent) sendWsJson(next, { type: 'ready', reattached: true });
    };

    const onSocketClose = (from: WebSocket, code: number): void => {
      sockets.delete(from);
      if (sessionEnded) return;
      if (from !== ws) {
        // Superseded socket (client moved to a newer one). Never ends the session.
        pushEvent('client_socket_detached', { superseded: true, open_sockets: sockets.size, close_code: code });
        return;
      }
      const fallback = [...sockets].find((s) => s.readyState === s.OPEN);
      if (fallback) {
        // Other sockets are still open (overlap or the newest one dropped): keep sending on one
        // of them, no grace timer, whatever the close code was.
        ws = fallback;
        pushEvent('client_socket_detached', { superseded: false, open_sockets: sockets.size, close_code: code });
        return;
      }
      pushEvent('client_socket_detached', { superseded: false, open_sockets: 0, close_code: code });
      if (code === 1000) {
        // The last socket closed normally: the client is done, nothing to wait for.
        void closeSession('ws_closed');
        return;
      }
      // Abnormal loss (proxy cut 1006 or any other non-1000 code) of the last socket: hold the
      // Live session for detachGraceMs so the client can re-attach with the same call_id.
      detachTimer = setTimeout(() => {
        detachTimer = null;
        void closeSession('ws_closed');
      }, detachGraceMs);
      detachTimer.unref?.();
    };

    return {
      callId: () => callId,
      isEnded: () => sessionEnded,
      attach,
      onMessage,
      onSocketClose,
    };
  };

  const handleConnection = (socket: WebSocket): void => {
    let bound: RelaySession | null = null;
    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (!bound) {
        if (isBinary) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(rawDataToBuffer(data).toString('utf8')) as Record<string, unknown>;
        } catch {
          return;
        }
        if (parsed.type !== 'init' || typeof parsed.call_id !== 'string' || parsed.call_id.length === 0) return;
        const endedReason = endedCalls.get(parsed.call_id);
        if (endedReason !== undefined) {
          // A finished call must not be resurrected by a late init (e.g. after the grace expired).
          sendWsJson(socket, { type: 'ended', end_reason: endedReason });
          socket.close(1000, 'ended');
          return;
        }
        const existing = sessions.get(parsed.call_id);
        if (existing && !existing.isEnded()) {
          bound = existing;
          existing.attach(socket);
          return;
        }
        bound = createSession(socket);
        sessions.set(parsed.call_id, bound);
      }
      bound.onMessage(data, isBinary, socket);
    });
    socket.on('close', (code: number) => {
      if (bound) {
        bound.onSocketClose(socket, code);
      }
    });
  };

  return {
    getReport: () => ({
      ...state,
      resumes: [...state.resumes],
      text_injections: [...state.text_injections],
      events: [...state.events],
    }),
    handleConnection,
  };
}

/**
 * Registers read-only GET /internal/spike/live/report endpoint protected by X-Internal-Secret.
 */
export function registerLiveRelayReportRoute(
  app: Express,
  controller: LiveRelayController,
  deps: Pick<LiveRelayDeps, 'internalSecret' | 'logger'>,
): void {
  app.get(LIVE_RELAY_REPORT_PATH, (req: Request, res: Response) => {
    const providedSecret = req.header('x-internal-secret');
    if (!safeSecretEqual(providedSecret, deps.internalSecret)) {
      deps.logger.warn('spike_live_report_auth_rejected', { method: req.method, path: req.path });
      res.status(404).end();
      return;
    }
    res.status(200).json(controller.getReport());
  });
}

/**
 * Attaches WebSocket upgrade handler on /internal/spike/live using S0-1 X-Internal-Secret check.
 */
export function attachLiveRelayWs(
  server: http.Server,
  controller: LiveRelayController,
  deps: Pick<LiveRelayDeps, 'internalSecret' | 'logger'>,
  options: { rejectOtherPaths?: boolean } = {},
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });
  const rejectOtherPaths = options.rejectOtherPaths ?? true;

  wss.on('connection', (ws: WebSocket) => {
    deps.logger.info('spike_live_ws_connected');
    controller.handleConnection(ws);
  });

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (pathname !== LIVE_RELAY_WS_PATH) {
      if (rejectOtherPaths) {
        socket.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        socket.destroy();
      }
      return;
    }

    const headerVal = request.headers['x-internal-secret'];
    const providedSecret = Array.isArray(headerVal) ? headerVal[0] : headerVal;
    if (!safeSecretEqual(providedSecret, deps.internalSecret)) {
      deps.logger.warn('spike_live_ws_auth_rejected', { path: pathname });
      socket.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  return wss;
}

/**
 * Attaches both the Live relay WS endpoint (/internal/spike/live) and read-only report route
 * (/internal/spike/live/report) to an Express app and HTTP server.
 */
export function attachLiveRelay(
  target: { app: Express; server: http.Server },
  deps: LiveRelayDeps,
  options: { rejectOtherPaths?: boolean } = {},
): LiveRelayAttachment {
  const controller = createLiveRelayController(deps);
  registerLiveRelayReportRoute(target.app, controller, deps);
  const wss = attachLiveRelayWs(target.server, controller, deps, options);
  return {
    wss,
    controller,
    getReport: () => controller.getReport(),
  };
}
