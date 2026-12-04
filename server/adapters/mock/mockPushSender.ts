import type { PushPayload, PushSendOptions, PushSender, PushTarget } from '../pushSender.js';

export interface MockPushCall {
  endpoint: string;
  payload: PushPayload;
  opts: PushSendOptions;
}

/** 응답 규칙: 숫자는 그 HTTP 상태, `'throw'`는 네트워크 오류. */
export type MockPushResponse = number | 'throw';

/**
 * 모의 PushSender(네트워크 없음). 기본 응답은 201. 구독 주소별로 응답을 정하거나(`respond`), 순서대로 쓸 응답 목록을 줄 수 있다(`queue`).
 * 받은 호출은 `calls`에 남는다. 실제 푸시 서비스로는 아무것도 보내지 않는다.
 */
export class MockPushSender implements PushSender {
  readonly calls: MockPushCall[] = [];
  private readonly fixed = new Map<string, MockPushResponse>();
  private readonly queued = new Map<string, MockPushResponse[]>();
  private defaultStatus: MockPushResponse = 201;
  /** 발송 도중에 끼워 넣을 동작(재생성 같은 경합 시험). 호출 직전에 한 번 실행된다. */
  beforeSend: ((endpoint: string) => Promise<void> | void) | null = null;

  respond(endpoint: string, response: MockPushResponse): this {
    this.fixed.set(endpoint, response);
    return this;
  }

  queue(endpoint: string, ...responses: MockPushResponse[]): this {
    this.queued.set(endpoint, [...(this.queued.get(endpoint) ?? []), ...responses]);
    return this;
  }

  setDefault(response: MockPushResponse): this {
    this.defaultStatus = response;
    return this;
  }

  reset(): void {
    this.calls.length = 0;
    this.fixed.clear();
    this.queued.clear();
    this.defaultStatus = 201;
    this.beforeSend = null;
  }

  callsFor(endpoint: string): MockPushCall[] {
    return this.calls.filter((call) => call.endpoint === endpoint);
  }

  async send(sub: PushTarget, payload: PushPayload, opts: PushSendOptions): Promise<{ status: number }> {
    if (this.beforeSend) await this.beforeSend(sub.endpoint);
    this.calls.push({ endpoint: sub.endpoint, payload: { ...payload }, opts: { ...opts } });
    const queue = this.queued.get(sub.endpoint);
    const response = queue && queue.length > 0 ? (queue.shift() as MockPushResponse) : (this.fixed.get(sub.endpoint) ?? this.defaultStatus);
    if (response === 'throw') throw new Error('mock push network error');
    return { status: response };
  }
}
