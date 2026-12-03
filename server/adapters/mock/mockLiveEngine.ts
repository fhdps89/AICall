import type { EndReason } from '../../../shared/types/entities.js';
import type { Clock } from '../clock.js';
import {
  LiveEngineCore,
  type LiveEngineCoreDeps,
  type LiveSetup,
  type LiveSocket,
  type LiveSocketHandlers,
  type LiveTransport,
} from '../live/liveCore.js';
import type { BuiltInstruction, LiveEngine, LiveEvent, LiveSessionInfo, LiveStreamHandle, LiveUsageTotal } from '../liveEngine.js';

/** 연결 한 번(소켓 하나)의 대본. 비어 있으면 성공하는 빈 연결이다. */
export interface MockConnectionScript {
  /** true면 이 연결의 `init`이 실패한다(연결 실패). */
  fail?: boolean;
  /** 이 소켓에서 `playTurn()`이 차례로 재생할 턴. */
  turns?: MockTurn[];
}

export interface MockTurn {
  /** 이 턴 usage의 promptTokenCount. null이면 값이 오지 않은 경우. */
  prompt_token_count: number | null;
  /** 모델이 내보낸 출력 토큰(기본 20). */
  output_tokens?: number;
  ai_text?: string;
  user_text?: string;
  /** 모델 오디오 바이트 수(24kHz 16-bit mono, 기본 4800 = 0.1초). 0이면 오디오 없음. */
  audio_bytes?: number;
  /** true면 이 턴 도중에 goAway를 보낸다(엔진은 턴 끝에서 재개해야 한다). */
  go_away?: boolean;
  /** 이 턴이 끝날 때 보낼 resume handle(기본 `mock-handle-<소켓>-<턴>`). null이면 보내지 않는다. */
  resume_handle?: string | null;
  /** usageMetadata를 통째로 지정한다(토큰 분해 시험용). 없으면 위 필드로 만든다. */
  usage_metadata?: Record<string, unknown>;
}

export interface MockSocketRecord {
  id: number;
  /** 이 소켓의 `init`이 받은 resume handle(없으면 새 세션). */
  resume_handle: string | undefined;
  /** `init(setup)` 호출 횟수. 소켓당 정확히 1이어야 한다. */
  init_count: number;
  instruction_text: string | undefined;
  failed: boolean;
  closed: boolean;
  audio_frames: number;
  texts: string[];
}

export interface MockLiveEngineOptions {
  clock: Clock;
  connections?: MockConnectionScript[];
  coreOptions?: Partial<Pick<LiveEngineCoreDeps, 'rates' | 'backoff'>>;
}

class MockSocket implements LiveSocket {
  private turnIndex = 0;

  constructor(
    readonly record: MockSocketRecord,
    private readonly script: MockConnectionScript,
    readonly handlers: LiveSocketHandlers,
  ) {}

  init(setup: LiveSetup): Promise<void> {
    this.record.init_count += 1;
    this.record.resume_handle = setup.resume_handle;
    this.record.instruction_text = setup.instruction_text;
    if (this.script.fail) {
      this.record.failed = true;
      return Promise.reject(new Error('mock connection failure'));
    }
    return Promise.resolve();
  }

  sendAudio(_pcm16k: Uint8Array): void {
    this.record.audio_frames += 1;
  }

  sendText(text: string): void {
    this.record.texts.push(text);
  }

  close(): void {
    this.record.closed = true;
  }

  nextScriptedTurn(): MockTurn | undefined {
    return this.script.turns?.[this.turnIndex++];
  }

  /** 서버가 보낸 것처럼 한 턴을 재생한다(자막 → 오디오 → usage → goAway → resume handle → turnComplete). */
  deliver(turn: MockTurn, turnNo: number): void {
    const h = this.handlers;
    if (turn.user_text) h.onTranscript('user', turn.user_text);
    if (turn.ai_text) h.onTranscript('ai', turn.ai_text);
    const audioBytes = turn.audio_bytes ?? 4800;
    if (audioBytes > 0) h.onAudio(new Uint8Array(audioBytes));
    const output = turn.output_tokens ?? 20;
    h.onUsage(
      turn.usage_metadata ?? {
        ...(turn.prompt_token_count !== null ? { promptTokenCount: turn.prompt_token_count } : {}),
        responseTokenCount: output,
        totalTokenCount: (turn.prompt_token_count ?? 0) + output,
        responseTokensDetails: [{ modality: 'AUDIO', tokenCount: output }],
      },
    );
    if (turn.go_away) h.onGoAway();
    if (turn.resume_handle !== null) h.onResumeHandle(turn.resume_handle ?? `mock-handle-${this.record.id}-${turnNo}`);
    h.onTurnComplete();
  }
}

class MockTransport implements LiveTransport {
  readonly sockets: MockSocket[] = [];
  readonly queue: MockConnectionScript[];

  constructor(connections: MockConnectionScript[]) {
    this.queue = [...connections];
  }

  connect(handlers: LiveSocketHandlers): LiveSocket {
    const script = this.queue.shift() ?? {};
    const record: MockSocketRecord = {
      id: this.sockets.length + 1,
      resume_handle: undefined,
      init_count: 0,
      instruction_text: undefined,
      failed: false,
      closed: false,
      audio_frames: 0,
      texts: [],
    };
    const socket = new MockSocket(record, script, handlers);
    this.sockets.push(socket);
    return socket;
  }
}

/**
 * 대본으로 움직이는 모의 Live 엔진. 실제 정책 코어(`LiveEngineCore`)를 그대로 쓰고 소켓만 대본으로 바꾼 것이라,
 * 턴 경계 재개·5회 상한·수신 검증이 운영 어댑터와 같은 코드로 시험된다. 네트워크를 쓰지 않는다.
 *
 * 지시서 토큰은 호출자가 `BuiltInstruction.tokens`(`Llm.countTokens` 결과, 시험은 `MockLlm`)로 넣는다.
 */
export class MockLiveEngine implements LiveEngine {
  readonly events: LiveEvent[] = [];
  private readonly transport: MockTransport;
  private readonly core: LiveEngineCore;
  private turnNo = 0;

  constructor(options: MockLiveEngineOptions) {
    this.transport = new MockTransport(options.connections ?? []);
    this.core = new LiveEngineCore({ transport: this.transport, clock: options.clock, ...options.coreOptions });
    this.core.onEvent((event) => {
      this.events.push(event);
    });
  }

  /** 앞으로 열리는 연결의 대본을 뒤에 덧붙인다. */
  queueConnections(...scripts: MockConnectionScript[]): void {
    this.transport.queue.push(...scripts);
  }

  /** 앞으로 열리는 연결 N개를 실패시킨다. */
  failNextConnections(count: number): void {
    this.transport.queue.push(...Array.from({ length: count }, () => ({ fail: true })));
  }

  /** 지금까지 연 소켓 기록(실패한 연결 포함). */
  get sockets(): readonly MockSocketRecord[] {
    return this.transport.sockets.map((socket) => socket.record);
  }

  get currentSocket(): MockSocketRecord | undefined {
    return this.transport.sockets.at(-1)?.record;
  }

  onEvent(handler: (e: LiveEvent) => void): void {
    this.core.onEvent(handler);
  }

  start(session: LiveSessionInfo, instruction: BuiltInstruction): Promise<LiveStreamHandle> {
    return this.core.start(session, instruction);
  }

  end(reason: EndReason): Promise<{ usage: LiveUsageTotal; end_reason: EndReason; cost_usd: number }> {
    return this.core.end(reason);
  }

  /** 현재 소켓에서 한 턴을 재생하고(대본의 다음 턴 또는 인자) 그 뒤 재연결·판정 처리가 끝날 때까지 기다린다. */
  async playTurn(turn?: MockTurn): Promise<void> {
    const socket = this.transport.sockets.at(-1);
    if (!socket || socket.record.closed) {
      throw new Error('MockLiveEngine.playTurn: no open socket');
    }
    const next = turn ?? socket.nextScriptedTurn();
    if (!next) {
      throw new Error('MockLiveEngine.playTurn: no scripted turn left on this socket');
    }
    this.turnNo += 1;
    socket.deliver(next, this.turnNo);
    await this.core.settled();
  }

  /** 서버·네트워크가 현재 소켓을 닫은 것처럼 만든다. */
  async dropConnection(): Promise<void> {
    const socket = this.transport.sockets.at(-1);
    if (!socket) throw new Error('MockLiveEngine.dropConnection: no socket');
    socket.record.closed = true;
    socket.handlers.onClose();
    await this.core.settled();
  }

  /** 턴 밖(대기 중)에 goAway가 온 것처럼 만든다. 턴이 없으니 엔진은 바로 재개해야 한다. */
  async sendGoAway(): Promise<void> {
    const socket = this.transport.sockets.at(-1);
    if (!socket) throw new Error('MockLiveEngine.sendGoAway: no socket');
    socket.handlers.onGoAway();
    await this.core.settled();
  }

  settled(): Promise<void> {
    return this.core.settled();
  }
}
