import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { CALL_WS_CLOSE, CALL_WS_PATH, CALL_WS_SEQ_BYTES, type ClientWsEvent } from '../../../shared/types/ws.js';
import { AuthVerificationError, type AuthAdapter } from '../../adapters/auth.js';
import type { Clock } from '../../adapters/clock.js';
import { SESSION_CHECK_REVOKED, SESSION_COOKIE_NAME } from '../../config/session.js';
import type { Db } from '../../lib/firestore.js';
import { isUlid } from '../../lib/ulid.js';
import { log, type LogOptions } from '../../logger.js';
import { hasConsent } from '../account/consent.js';
import { loadAccount } from '../account/load.js';
import type { CallChannel, CallRuntime, CallService } from './callService.js';
import { CallStartError } from './errors.js';

/**
 * API-11 `WS /ws/call`. 서버 프록시 단일 경로(직접 연결·폴백 경로는 없다).
 * 업그레이드 때: 경로 일치 → 쿼리 문자열 없음(토큰을 URL로 받지 않는다) → Origin 허용 목록 → 세션 쿠키(401) → 계정·동의(403).
 * 연결 뒤: 첫 텍스트 프레임 `{type:'init', call_id}` 1회. 발급되지 않은·남의 call_id, 두 번째 init은 거절하고 소켓을 닫는다.
 * 이후 바이너리 `[4B uint32BE seq + 16kHz 16-bit mono PCM]`만 받는다. 서버 → 클라이언트는 `ClientWsEvent` 텍스트와 24kHz PCM 바이너리.
 */

export interface CallWsDeps {
  auth: AuthAdapter;
  db: Db;
  clock: Clock;
  allowedOrigins: readonly string[];
  sink?: LogOptions['sink'];
}

/** 업그레이드 단계 거절(HTTP 응답 후 소켓 종료). */
function rejectUpgrade(socket: Duplex, status: 400 | 401 | 403 | 404): void {
  const text = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found' }[status];
  socket.write(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

function sessionCookieOf(request: IncomingMessage): string | undefined {
  const header = request.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === SESSION_COOKIE_NAME) {
      const raw = part.slice(index + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return undefined;
}

export type UpgradeVerdict = { ok: true; uid: string } | { ok: false; status: 400 | 401 | 403 | 404 };

/** 업그레이드 요청 검사(순서 고정). 통과하면 세션의 uid. */
export async function checkUpgrade(request: IncomingMessage, deps: CallWsDeps): Promise<UpgradeVerdict> {
  const url = new URL(request.url ?? '/', 'http://localhost');
  if (url.pathname !== CALL_WS_PATH) {
    return { ok: false, status: 404 };
  }
  if (url.search !== '' || (request.url ?? '').includes('?')) {
    return { ok: false, status: 400 };
  }
  const origin = request.headers.origin;
  if (typeof origin !== 'string' || !deps.allowedOrigins.includes(origin)) {
    return { ok: false, status: 403 };
  }
  const cookie = sessionCookieOf(request);
  if (cookie === undefined || cookie.length === 0) {
    return { ok: false, status: 401 };
  }
  let uid: string;
  try {
    uid = (await deps.auth.verifySessionCookie(cookie, SESSION_CHECK_REVOKED)).uid;
  } catch (error) {
    if (error instanceof AuthVerificationError) {
      return { ok: false, status: 401 };
    }
    throw error;
  }
  const account = await loadAccount(deps.db, uid);
  if (account === null || account.status === 'disabled' || !hasConsent(account)) {
    return { ok: false, status: 403 };
  }
  return { ok: true, uid };
}

/** 바이너리 프레임을 seq와 PCM으로 나눈다. 너무 짧으면 null. */
export function parseAudioFrame(data: Uint8Array): { seq: number; pcm: Uint8Array } | null {
  if (data.byteLength <= CALL_WS_SEQ_BYTES) {
    return null;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { seq: view.getUint32(0, false), pcm: data.subarray(CALL_WS_SEQ_BYTES) };
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function parseInit(text: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (record.type !== 'init' || keys.join(',') !== 'call_id,type' || !isUlid(record.call_id)) return null;
  return record.call_id;
}

class WsChannel implements CallChannel {
  constructor(private readonly ws: WebSocket) {}

  private get open(): boolean {
    return this.ws.readyState === this.ws.OPEN;
  }

  sendJson(event: ClientWsEvent): void {
    if (this.open) this.ws.send(JSON.stringify(event));
  }

  sendAudio(pcm24k: Uint8Array): void {
    if (this.open) this.ws.send(pcm24k, { binary: true });
  }

  close(code: number, reason: string): void {
    if (this.open || this.ws.readyState === this.ws.CONNECTING) this.ws.close(code, reason);
  }
}

/** 소켓 하나의 init 상태기. */
class CallSocket {
  private state: 'awaiting_init' | 'initializing' | 'active' | 'closed' = 'awaiting_init';
  private runtime: CallRuntime | null = null;
  private closeCode: number | null = null;
  private readonly channel: WsChannel;

  constructor(
    private readonly ws: WebSocket,
    private readonly uid: string,
    private readonly calls: CallService,
    private readonly logOptions: LogOptions,
  ) {
    this.channel = new WsChannel(ws);
    ws.on('message', (data, isBinary) => this.onMessage(data, isBinary));
    ws.on('close', (code) => this.onClose(code));
    ws.on('error', () => undefined);
  }

  private reject(code: number, reason: string): void {
    this.channel.close(code, reason);
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    if (this.state === 'closed') return;
    if (!isBinary) {
      if (this.state !== 'awaiting_init') {
        // 두 번째 init(또는 init 뒤의 텍스트)은 거절한다.
        this.reject(CALL_WS_CLOSE.CONFLICT, 'init_already_received');
        return;
      }
      const callId = parseInit(Buffer.from(toBytes(data)).toString('utf8'));
      if (callId === null) {
        this.reject(CALL_WS_CLOSE.BAD_REQUEST, 'bad_init');
        return;
      }
      this.state = 'initializing';
      this.calls.startCall(this.uid, callId, this.channel).then(
        (runtime) => {
          this.runtime = runtime;
          if (this.state === 'closed') {
            runtime.onClientClose(this.closeCode ?? 1006);
          } else {
            this.state = 'active';
          }
        },
        (error: unknown) => {
          if (error instanceof CallStartError) {
            this.reject(error.closeCode, error.reason);
          } else {
            log(
              { stage: 'call_init', status: 'error', extra: { error_name: error instanceof Error ? error.name : 'unknown' } },
              this.logOptions,
            );
            this.reject(CALL_WS_CLOSE.ENGINE_UNAVAILABLE, 'init_failed');
          }
        },
      );
      return;
    }
    if (this.state === 'awaiting_init') {
      this.reject(CALL_WS_CLOSE.BAD_REQUEST, 'init_required');
      return;
    }
    if (this.state !== 'active' || !this.runtime) {
      return; // 엔진 연결 중에 온 오디오는 버린다(클라이언트는 ready 뒤에 보낸다).
    }
    const frame = parseAudioFrame(toBytes(data));
    if (frame) {
      this.runtime.onClientAudio(frame.seq, frame.pcm);
    }
  }

  private onClose(code: number): void {
    if (this.state === 'closed') return;
    const wasActive = this.state === 'active';
    this.state = 'closed';
    this.closeCode = code;
    if (wasActive && this.runtime) {
      this.runtime.onClientClose(code);
    }
  }
}

/** HTTP 서버에 `/ws/call` 업그레이드 처리기를 붙인다. 다른 경로의 업그레이드는 404로 끊는다. */
export function attachCallWebSocket(server: Server, deps: CallWsDeps, calls: CallService): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const logOptions: LogOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    checkUpgrade(request, deps).then(
      (verdict) => {
        if (!verdict.ok) {
          log({ stage: 'call_ws_upgrade', status: String(verdict.status) }, logOptions);
          rejectUpgrade(socket, verdict.status);
          return;
        }
        wss.handleUpgrade(request, socket, head, (ws) => {
          new CallSocket(ws, verdict.uid, calls, logOptions);
        });
      },
      () => {
        log({ stage: 'call_ws_upgrade', status: 'error' }, logOptions);
        socket.destroy();
      },
    );
  });
  return wss;
}
