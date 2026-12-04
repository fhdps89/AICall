import { useEffect, useRef, useState } from 'react';
import type { EndReason } from '../../../shared/types/entities';
import { CALL_WS_CLOSE, CALL_WS_PATH, type ClientWsEvent } from '../../../shared/types/ws';
import type { CallDetailResponse, EndCallResponse } from '../../../shared/types/api';
import { ApiRequestError, api, readCsrfToken } from '../lib/api';
import { navigate } from '../lib/router';
import { finalizeCall, type FrameStore } from './chunkBackup';
import { createIndexedDbFrameStore } from './chunkBackupIdb';
import { MIC_CONSTRAINTS, startAudioCapture, type AudioCapture } from './audioCapture';
import { createAudioPlayback, type AudioPlayback } from './audioPlayback';
import { encodeAudioFrame } from './downsample';
import { createEchoGate, onAiAudio, onTurnComplete, setMuted, shouldSendMic } from './echoGate';
import { MIC_PERMISSION_DENIED_KO, MIC_PERMISSION_NOTICE_KO, requestMicWithNotice } from './micPermission';

// 통화 화면(/call). 서버 프록시 WS 단일 경로만 쓴다(직접 연결·폴백 없음). 통화 중 WebSpeech는 쓰지 않는다.
// 순서: 버튼(마이크 권한 요청을 함께 시작, 8초 안에 안 끝나면 안내) → POST /api/calls → WS /ws/call(쿼리 문자열 없음, 인증은 세션 쿠키) → init → ready 뒤 마이크 캡처 → 1000으로 닫으면 끊기.

// 통화가 끝나면 브라우저 백업을 올리고(API-13) 종료 처리를 요청한다(API-12). 서버 상태를 확인한 뒤에만 백업을 지운다.
const backupTransport = {
  async postChunk(callId: string, batch: { seq: number; frameBytes: number; body: Uint8Array }): Promise<void> {
    const response = await fetch(`/api/calls/${callId}/chunks`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-CSRF-Token': readCsrfToken(),
        'X-Chunk-Seq': String(batch.seq),
        'X-Chunk-Frame-Bytes': String(batch.frameBytes),
      },
      body: new Blob([batch.body as BlobPart]),
    });
    if (!response.ok) throw new Error(`chunk ${response.status}`);
  },
  endCall: (callId: string) => api<EndCallResponse>(`/api/calls/${callId}/end`, { method: 'POST', body: { reason: 'user_hangup' } }),
  getDetail: (callId: string) => api<CallDetailResponse>(`/api/calls/${callId}`),
};

type Phase = 'idle' | 'starting' | 'live' | 'ended';

const END_REASON_KO: Record<EndReason, string> = {
  user_hangup: '통화를 마쳤어요.',
  limit_reached: '오늘 통화 시간을 다 썼어요.',
  network_drop: '연결이 끊겼어요.',
  server_restart: '서버 문제로 통화가 끊겼어요. 쓴 시간은 돌려드려요.',
  engine_error: '통화 연결에 문제가 생겼어요. 쓴 시간은 돌려드려요.',
  instruction_missing: '통화 준비에 문제가 생겼어요. 쓴 시간은 돌려드려요.',
  reconnect_exhausted: '다시 연결하지 못해 통화가 끊겼어요.',
};

const CLOSE_CODE_KO: Record<number, string> = {
  [CALL_WS_CLOSE.FORBIDDEN]: '통화를 시작할 수 없어요. 녹음 동의를 확인해 주세요.',
  [CALL_WS_CLOSE.NOT_FOUND]: '통화를 찾지 못했어요. 다시 걸어 주세요.',
  [CALL_WS_CLOSE.CONFLICT]: '이미 진행 중인 통화가 있어요.',
  [CALL_WS_CLOSE.LIMIT]: '오늘 통화할 수 있는 시간이 1분도 남지 않았어요.',
  [CALL_WS_CLOSE.ENGINE_UNAVAILABLE]: '통화 연결을 준비하지 못했어요. 잠시 뒤 다시 걸어 주세요.',
};

function wsUrl(): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${window.location.host}${CALL_WS_PATH}`;
}

function formatSec(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function CallScreen() {
  const [phase, setPhase] = useState<Phase>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [remainingSec, setRemainingSec] = useState<number | null>(null);
  const [muted, setMutedState] = useState(false);
  const [micNotice, setMicNotice] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const captureRef = useRef<AudioCapture | null>(null);
  const playbackRef = useRef<AudioPlayback | null>(null);
  const gateRef = useRef(createEchoGate());
  const seqRef = useRef(0);
  const endedRef = useRef(false);
  const backupRef = useRef<FrameStore | null>(null);
  const callIdRef = useRef<string | null>(null);
  const micRef = useRef<Promise<MediaStream> | null>(null);
  const micAbortRef = useRef<AbortController | null>(null);

  /** 마이크 요청을 끊고(8초 안내 타이머 해제) 받아 둔 스트림을 닫는다. 늦게 허용돼도 그 트랙을 닫는다. 두 번 불러도 된다. */
  const releaseMic = (): void => {
    micAbortRef.current?.abort();
    micAbortRef.current = null;
    const pending = micRef.current;
    micRef.current = null;
    void pending?.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => undefined);
  };

  const cleanup = (): void => {
    const capture = captureRef.current;
    captureRef.current = null;
    void capture?.stop();
    const playback = playbackRef.current;
    playbackRef.current = null;
    void playback?.close();
    releaseMic();
    setMicNotice(false);
  };

  useEffect(
    () => () => {
      wsRef.current?.close(CALL_WS_CLOSE.NORMAL, 'leave');
      cleanup();
    },
    [],
  );

  const startMic = async (ws: WebSocket): Promise<void> => {
    const pending = micRef.current;
    // 권한을 기다리는 사이 통화가 끝났거나(소켓 닫힘·화면 떠남) 새 통화가 시작됐으면 캡처를 열지 않는다.
    const stale = (): boolean => wsRef.current !== ws || ws.readyState !== WebSocket.OPEN || micRef.current !== pending;
    try {
      const stream = await (pending ?? Promise.reject(new Error('mic_not_requested')));
      if (stale()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const capture = await startAudioCapture({
        stream,
        isGateOpen: () => shouldSendMic(gateRef.current, performance.now(), ws.readyState === WebSocket.OPEN),
        onFrame: (pcm16) => {
          ws.send(encodeAudioFrame(seqRef.current, pcm16));
          const id = callIdRef.current;
          if (id !== null) void backupRef.current?.put(id, seqRef.current, new Uint8Array(pcm16.buffer.slice(pcm16.byteOffset, pcm16.byteOffset + pcm16.byteLength))).catch(() => undefined);
          seqRef.current = (seqRef.current + 1) >>> 0;
        },
      });
      if (stale()) {
        void capture.stop();
        return;
      }
      captureRef.current = capture;
    } catch {
      if (stale()) return;
      setMessage(MIC_PERMISSION_DENIED_KO);
      ws.close(CALL_WS_CLOSE.NORMAL, 'mic_unavailable');
    }
  };

  const onEvent = (ws: WebSocket, event: ClientWsEvent): void => {
    switch (event.type) {
      case 'ready':
        setPhase('live');
        void startMic(ws);
        break;
      case 'turn_complete':
        onTurnComplete(gateRef.current, performance.now(), playbackRef.current?.remainingPlayMs() ?? 0);
        break;
      case 'remaining_sec':
        setRemainingSec(event.value);
        break;
      case 'ended':
        endedRef.current = true;
        setMessage(END_REASON_KO[event.end_reason]);
        break;
      default:
        break;
    }
  };

  const start = async (): Promise<void> => {
    setPhase('starting');
    setMessage(null);
    endedRef.current = false;
    seqRef.current = 0;
    backupRef.current ??= createIndexedDbFrameStore();
    gateRef.current = createEchoGate();
    // 사용자 동작 안에서, 네트워크 대기 전에 재생 컨텍스트를 만든다(자동 재생 정책).
    playbackRef.current = createAudioPlayback();
    // S5-2: 마이크 권한 요청을 서버 연결과 겹친다. 8초 안에 허용·거부가 없으면 안내를 띄운다.
    setMicNotice(false);
    releaseMic();
    const abort = new AbortController();
    micAbortRef.current = abort;
    const mic = requestMicWithNotice(() => navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS), {
      onSlow: () => setMicNotice(true),
      onSettled: () => setMicNotice(false),
      signal: abort.signal,
    });
    mic.catch(() => undefined);
    micRef.current = mic;
    let callId: string;
    try {
      callId = (await api<{ call_id: string }>('/api/calls', { method: 'POST', body: {} })).call_id;
    } catch (error) {
      void playbackRef.current.close();
      playbackRef.current = null;
      releaseMic();
      setMicNotice(false);
      setPhase('idle');
      if (error instanceof ApiRequestError && error.status === 401) {
        navigate('/login');
        return;
      }
      setMessage(error instanceof ApiRequestError ? error.messageKo : '통화를 시작하지 못했어요.');
      return;
    }

    callIdRef.current = callId;
    const ws = new WebSocket(wsUrl());
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'init', call_id: callId }));
    ws.onmessage = (msg: MessageEvent<string | ArrayBuffer>) => {
      if (typeof msg.data === 'string') {
        onEvent(ws, JSON.parse(msg.data) as ClientWsEvent);
        return;
      }
      onAiAudio(gateRef.current);
      playbackRef.current?.play(new Uint8Array(msg.data));
    };
    ws.onclose = (close) => {
      wsRef.current = null;
      cleanup();
      setPhase('ended');
      const store = backupRef.current;
      if (store !== null) void finalizeCall(callId, store, backupTransport).catch(() => undefined);
      if (!endedRef.current) {
        setMessage(CLOSE_CODE_KO[close.code] ?? END_REASON_KO.network_drop);
      }
    };
  };

  const hangUp = (): void => {
    wsRef.current?.close(CALL_WS_CLOSE.NORMAL, 'hangup');
  };

  const toggleMute = (): void => {
    const next = !muted;
    setMuted(gateRef.current, next);
    setMutedState(next);
  };

  return (
    <main>
      <h1>통화</h1>
      {remainingSec !== null && <p>오늘 남은 통화 시간 {formatSec(remainingSec)}</p>}
      {message !== null && <p role="status">{message}</p>}
      {micNotice && <p role="alert">{MIC_PERMISSION_NOTICE_KO}</p>}
      {phase === 'idle' || phase === 'ended' ? (
        <button type="button" onClick={() => void start()}>
          {phase === 'ended' ? '다시 걸기' : '통화 시작'}
        </button>
      ) : phase === 'starting' ? (
        <p>연결하는 중…</p>
      ) : (
        <>
          <button type="button" onClick={toggleMute}>
            {muted ? '음소거 해제' : '음소거'}
          </button>
          <button type="button" onClick={hangUp}>
            끊기
          </button>
        </>
      )}
      <p>
        <a href="/" onClick={(event) => { event.preventDefault(); navigate('/'); }}>홈으로</a>
      </p>
    </main>
  );
}
