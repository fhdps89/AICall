import { Timestamp } from 'firebase-admin/firestore';
import type { GenerateJsonRequest } from '../../server/adapters/mock/mockLlm.js';
import { MockLlm } from '../../server/adapters/mock/mockLlm.js';
import { MockDriveStore } from '../../server/adapters/mock/mockDriveStore.js';
import { MockTts } from '../../server/adapters/mock/mockTts.js';
import { LECTURE_SEGMENT_GAP_MS } from '../../server/config/caps.js';
import { createValidated } from '../../server/lib/firestore.js';
import { kstAt } from '../../server/lib/kstDate.js';
import { LectureJobSchema, MistakeSchema, UsageDailySchema } from '../../server/lib/schema/index.js';
import { segmentScript } from '../../server/modules/lecture/tts.js';
import { newLectureJob } from '../../server/modules/lecture/jobCreate.js';
import type { LectureJob, Mistake, MistakeEvent } from '../../shared/types/entities.js';
import type { TestEnv } from './createTestEnv.js';

/** 프롬프트 끝의 `## 입력` JSON을 꺼낸다. */
export function promptInput(prompt: string): Record<string, unknown> {
  const match = /## 입력\s*```json\n([\s\S]*?)\n```/.exec(prompt);
  if (!match) throw new Error('prompt has no input block');
  return JSON.parse(match[1] as string) as Record<string, unknown>;
}

type InputItem = { mistake_id: string; natural_phrase: string };

/** 입력 항목마다 정상 형식의 대본 응답(항상 2세트, 서버가 1개 재료일 때만 2세트를 쓴다). */
export function scriptResponse(prompt: string, extra: { greeting?: string } = {}): unknown {
  const input = promptInput(prompt) as { items: InputItem[] };
  return {
    greeting_ko: extra.greeting ?? '좋은 아침이에요. 오늘도 짧게 영어 한 편 같이 들어 볼게요.',
    items: input.items.map((item) => ({
      mistake_id: item.mistake_id,
      why_ko: '원래 표현은 뜻은 통하지만 원어민에게는 조금 어색하게 들려요. 이 상황에서는 알맞은 표현이 더 자연스러워요.',
      dialogues: [
        [
          { speaker: 'Partner', text: 'Hi, how can I help you today?' },
          { speaker: 'Coach', text: item.natural_phrase },
        ],
        [
          { speaker: 'Partner', text: 'Is there anything else you need?' },
          { speaker: 'Coach', text: item.natural_phrase },
        ],
      ],
      repeat_en: [[item.natural_phrase, 'Could you say that again?'], [item.natural_phrase]],
    })),
    closing_ko: '오늘 강의는 여기까지예요. 다음 통화에서 꼭 써 보세요.',
  };
}

export function quizResponse(prompt: string): unknown {
  const input = promptInput(prompt) as { items: InputItem[]; max_items: number };
  return { items: input.items.slice(0, input.max_items).map((item) => ({ mistake_id: item.mistake_id, prompt_ko: '이 상황에서 영어로 어떻게 말할까요?' })) };
}

export function defaultLectureGenerate(req: GenerateJsonRequest): { data: unknown; cost_usd: number } {
  if (req.role === 'lecture_script') return { data: scriptResponse(req.prompt), cost_usd: 0.001 };
  if (req.role === 'lecture_quiz') return { data: quizResponse(req.prompt), cost_usd: 0.0005 };
  throw new Error(`lecture llm not scripted for role ${req.role}`);
}

export function makeLectureLlm(): MockLlm {
  return new MockLlm({ generateJson: defaultLectureGenerate });
}

/**
 * 모의 TTS 길이를 맞춘다: 잡 문서의 지금 대본을 조각으로 나눠, 조각 합 + 300ms 무음이 `totalSec(job)`가 되도록 글자 수에 비례해 나눠 준다.
 * `totalSec`는 잡 문서(합성 시점)를 받아 이번 합성의 총 길이(초)를 돌려준다(예: stage_attempts로 1차·2차를 가른다).
 */
export function fitTtsLength(env: TestEnv, uid: string, date: string, totalSec: number | ((job: LectureJob) => number)): void {
  env.tts.configure({
    ...env.tts.settings,
    durationFor: (call) => {
      const job = env.store.peek(`lecture_jobs/${uid}_${date}`) as unknown as LectureJob;
      const segments = segmentScript(job.script_text ?? '');
      const chars = segments.reduce((sum, segment) => sum + Array.from(segment.text).length, 0);
      const total = typeof totalSec === 'function' ? totalSec(job) : totalSec;
      const speech = total - ((segments.length - 1) * LECTURE_SEGMENT_GAP_MS) / 1000;
      return (Array.from(call.req.text).length / chars) * speech;
    },
  });
}

let ulidCounter = 0;
/** 시험용 ULID(26자 Crockford). */
export function testUlid(): string {
  ulidCounter += 1;
  return `01J${String(ulidCounter).padStart(23, '0')}`;
}

export interface SeedMistakeOptions {
  id?: string;
  status?: Mistake['status'];
  origin?: Mistake['origin'];
  createdAt?: Date;
  events?: Array<{ trigger: MistakeEvent['trigger']; from: MistakeEvent['from']; to: MistakeEvent['to']; at: Date }>;
  user_phrase?: string;
  natural_phrase?: string;
  repeat_count?: number;
}

export async function seedMistake(env: TestEnv, uid: string, options: SeedMistakeOptions = {}): Promise<Mistake> {
  const id = options.id ?? testUlid();
  const created = Timestamp.fromDate(options.createdAt ?? env.clock.now());
  const mistake: Mistake = {
    mistake_id: id,
    uid,
    category: 'grammar',
    user_phrase: options.user_phrase ?? `I want go airport ${id.slice(-4)}`,
    natural_phrase: options.natural_phrase ?? `I'd like to go to the airport ${id.slice(-4)}.`,
    reason_ko: '동사 뒤에 to가 빠졌어요.',
    origin: options.origin ?? 'normal_call',
    status: options.status ?? 'due_lecture',
    unaided_retry: false,
    repeat_count: options.repeat_count ?? 0,
    source_call_id: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
    last_tested_call_id: null,
    last_tested_at: null,
    last_recurred_at: null,
    graduated_at: null,
    last_lecture_date: null,
    recent_events: (options.events ?? [{ trigger: 'review_new', from: null, to: 'due_lecture', at: options.createdAt ?? env.clock.now() }]).map((event) => ({
      at: Timestamp.fromDate(event.at),
      trigger: event.trigger,
      from: event.from,
      to: event.to,
      call_id: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
    })),
    created_at: created,
    updated_at: created,
  };
  await createValidated(env.store, MistakeSchema, `accounts/${uid}/mistakes/${id}`, mistake);
  return mistake;
}

/** 잡을 바로 심는다(04:00 생성 경로를 거치지 않는 시험용). */
export async function seedJob(env: TestEnv, uid: string, date: string, mistakeIds: string[], overrides: Partial<LectureJob> = {}): Promise<LectureJob> {
  const job = { ...newLectureJob(uid, date, mistakeIds, env.clock.now()), ...overrides };
  await createValidated(env.store, LectureJobSchema, `lecture_jobs/${uid}_${date}`, job);
  return job;
}

export function jobDoc(env: TestEnv, uid: string, date: string): LectureJob {
  return env.store.peek(`lecture_jobs/${uid}_${date}`) as unknown as LectureJob;
}

export function lectureDoc(env: TestEnv, uid: string, date: string): Record<string, unknown> | null {
  return (env.store.peek(`accounts/${uid}/lectures/${date}`) as Record<string, unknown> | undefined) ?? null;
}

export function usageDoc(env: TestEnv, uid: string, date: string): Record<string, unknown> | null {
  return (env.store.peek(`usage_daily/${uid}_${date}`) as Record<string, unknown> | undefined) ?? null;
}

/** 그날 KST 시각으로 시계를 맞춘다. */
export function setKst(env: TestEnv, date: string, hhmm: string, plusSec = 0): Date {
  const at = new Date(kstAt(date, hhmm).getTime() + plusSec * 1000);
  env.clock.set(at);
  return at;
}

export { MockTts };

/** API-40을 부른다. 응답 본문과 상태를 돌려준다. */
export async function postLecturesRun(env: TestEnv): Promise<{ status: number; json: Record<string, unknown> }> {
  const client = await env.anonymousRequest();
  try {
    const response = await client.post('/internal/jobs/lectures/run', {}, { headers: { 'X-Internal-Secret': env.internalSecret } });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  } finally {
    await client.close();
  }
}

/** API-24를 부른다. */
export async function postRegenerate(env: TestEnv, uid: string, date: string, body: unknown = { confirm: true }): Promise<{ status: number; json: Record<string, unknown> }> {
  const client = await env.authedRequest(uid);
  try {
    const response = await client.post(`/api/lectures/${date}/regenerate`, body);
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  } finally {
    await client.close();
  }
}

/** 전날 밤 복기된 정상 통화 실수 n개를 심는다. */
export async function seedMaterials(env: TestEnv, uid: string, count: number, date: string): Promise<Mistake[]> {
  const out: Mistake[] = [];
  const day = new Date(kstAt(date, '00:00').getTime() - 3 * 3600_000);
  for (let i = 0; i < count; i += 1) {
    out.push(await seedMistake(env, uid, { createdAt: new Date(day.getTime() + i * 60_000) }));
  }
  return out;
}

/** 업로드를 정한 횟수만큼 실패시키는 모의 드라이브. */
export class FlakyUploadDrive extends MockDriveStore {
  uploadFailures = 0;

  override async uploadResumable(
    localPath: string,
    meta: { name: string; parentId: string; description: string; mime: 'audio/mpeg' },
  ): Promise<{ id: string; size: number }> {
    if (this.uploadFailures > 0) {
      this.uploadFailures -= 1;
      throw new Error('mock upload failure');
    }
    return super.uploadResumable(localPath, meta);
  }
}

export function opsAlertDocs(env: TestEnv, code: string): Array<Record<string, unknown>> {
  return env.store
    .paths()
    .filter((p) => p.startsWith('ops_alerts/'))
    .map((p) => env.store.peek(p) as Record<string, unknown>)
    .filter((doc) => doc.code === code);
}

/** 그날 사용량 문서를 심는다. */
export async function seedUsage(
  env: TestEnv,
  uid: string,
  date: string,
  kind: 'real' | 'test',
  fields: Partial<Record<'lecture_success' | 'tts_sec_success' | 'tts_sec_failed', number>>,
): Promise<void> {
  await createValidated(env.store, UsageDailySchema, `usage_daily/${uid}_${date}`, {
    uid,
    date,
    account_kind: kind,
    call_sec_used: 0,
    call_sec_refunded: 0,
    call_starts: 0,
    lecture_success: 0,
    tts_sec_success: 0,
    tts_sec_failed: 0,
    coach_msgs: 0,
    coach_cost_usd: 0,
    cap_429_count: 0,
    updated_at: Timestamp.fromDate(env.clock.now()),
    ...fields,
  });
}

/** 트랜잭션마다 실제로 반영된 쓰기 경로를 모은다. */
export function recordTransactions(env: TestEnv): string[][] {
  const batches: string[][] = [];
  const original = env.store.runTransaction.bind(env.store);
  env.store.runTransaction = async (fn) => {
    const before = env.store.writes.length;
    const result = await original(fn);
    batches.push(env.store.writes.slice(before).map((write) => write.path));
    return result;
  };
  return batches;
}
