/**
 * S6 쓰기·읽기 실측 집계(EL 실행). 서버 요청 로그(한 줄 JSON, `stage=request`)의 `fs_writes`·`fs_reads`를
 * KST 날짜 × 사용자(로그의 uid 해시 8자)로 모아 설계서 §3 예산과 대조한 표를 낸다. 저장소의 시험은 고정 로그로 이 함수들만 부른다.
 *
 * 실행: npx tsx spikes/s6/write-budget-report.ts <로그 파일...>   (파일을 안 주면 표준 입력)
 * 종료 코드: 0 = 모든 사용자·날짜가 예산(최악 64건 + 허용분) 안, 1 = 하나라도 넘음, 2 = 입력 오류
 *
 * 집계 규칙
 *  - `/api/*` 요청 중 uid가 실린 줄은 그 사용자 몫이다(세션·계정 로더가 uid를 남긴다. 로그에는 해시 8자만 있다).
 *  - `/internal/*` 요청(강의·복기·발송·미디어 잡)은 사용자를 남기지 않으므로 그날 활성 사용자(uid가 찍힌 사용자) 수로 똑같이 나눈 추정 몫을 더한다.
 *  - uid 없는 `/api/*` 줄(로그인 전 세션 등)은 날짜 합계에만 넣는다.
 *  - 허용분(설계서 §3 「재생성·코치 승인 시 추가」): 성공(2xx)한 강의 재생성 요청(`/api/lectures/:date/regenerate`)의 쓰기 전부 + 코치 승인 성공
 *    (`/api/coach/changes/:changeId/approve` 2xx) 1건당 2건. 채팅 안 빠른 승인(`/api/coach/chat`)은 로그로 가릴 수 없어 허용분에 넣지 않는다(보수적 판정).
 *  - 판정: (쓰기 − 허용분) ≤ 60 `ok`, ≤ 64 `worst`, 그 밖 `over`. 날짜 합계는 Spark 일일 한도(쓰기 2만·읽기 5만)와 비교한다.
 *  - 통화 WebSocket(`/ws/call`) 안의 쓰기(상태 전이·하트비트·종료)는 요청 계측 밖이라 로그에 수가 없다. 그날 끝난 통화 수(`stage=call_end`)를
 *    `ws_calls`로 따로 세어 「계측 밖 쓰기가 있다」는 사실만 표에 남긴다(추정치를 지어내지 않는다).
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { kstDate } from '../../server/lib/kstDate.js';

/** 설계서 §3: 일일 1인 표준 사용(통화 1 + 강의 1) 60건 이하, 최악 64건. */
export const WRITE_BUDGET_STANDARD = 60;
export const WRITE_BUDGET_WORST = 64;
/** 설계서 §3: 코치 승인은 건당 2건 추가. */
export const COACH_APPROVAL_WRITES = 2;
/** Spark 일일 한도(설계서 §3 [1]). */
export const SPARK_DAILY_WRITES = 20_000;
export const SPARK_DAILY_READS = 50_000;

const REGENERATE_PATH = '/api/lectures/:date/regenerate';
const COACH_APPROVE_PATH = '/api/coach/changes/:changeId/approve';

export interface MeteredLine {
  date: string;
  uid: string | null;
  path: string;
  status: string;
  fs_reads: number;
  fs_writes: number;
}

export interface ParsedLog {
  lines: MeteredLine[];
  /** 날짜별 WebSocket 통화 종료 줄 수(쓰기 계측 밖). */
  wsCalls: Map<string, number>;
  /** JSON이 아니거나 필요한 필드가 없어 건너뛴 줄 수(빈 줄 제외). */
  skipped: number;
}

export type Verdict = 'ok' | 'worst' | 'over';

export interface UserDayRow {
  date: string;
  uid: string;
  requests: number;
  api_writes: number;
  api_reads: number;
  internal_writes_share: number;
  internal_reads_share: number;
  writes: number;
  reads: number;
  allowance: number;
  verdict: Verdict;
}

export interface DayRow {
  date: string;
  active_users: number;
  api_writes: number;
  api_reads: number;
  internal_writes: number;
  internal_reads: number;
  anonymous_writes: number;
  anonymous_reads: number;
  total_writes: number;
  total_reads: number;
  ws_calls: number;
  within_spark: boolean;
}

export interface BudgetReport {
  users: UserDayRow[];
  days: DayRow[];
  skipped: number;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function dateOf(ts: unknown): string | null {
  if (typeof ts !== 'string') return null;
  const at = new Date(ts);
  return Number.isFinite(at.getTime()) ? kstDate(at) : null;
}

/** 로그 본문을 읽는다. 계측 줄(`stage=request`, 정수 `fs_reads`·`fs_writes`)과 통화 종료 줄만 쓴다. */
export function parseLog(text: string): ParsedLog {
  const parsed: ParsedLog = { lines: [], wsCalls: new Map(), skipped: 0 };
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    let record: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        parsed.skipped += 1;
        continue;
      }
      record = value as Record<string, unknown>;
    } catch {
      parsed.skipped += 1;
      continue;
    }
    const date = dateOf(record.ts);
    if (date === null) {
      parsed.skipped += 1;
      continue;
    }
    if (record.stage === 'call_end' && record.status !== 'error') {
      parsed.wsCalls.set(date, (parsed.wsCalls.get(date) ?? 0) + 1);
      continue;
    }
    if (record.stage !== 'request') {
      continue; // 계측 수가 없는 다른 단계 로그
    }
    if (!isCount(record.fs_reads) || !isCount(record.fs_writes) || typeof record.path !== 'string') {
      parsed.skipped += 1;
      continue;
    }
    parsed.lines.push({
      date,
      uid: typeof record.uid === 'string' && record.uid.length > 0 ? record.uid : null,
      path: record.path,
      status: typeof record.status === 'string' ? record.status : '',
      fs_reads: record.fs_reads,
      fs_writes: record.fs_writes,
    });
  }
  return parsed;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function verdictOf(writes: number, allowance: number): Verdict {
  const counted = writes - allowance;
  if (counted <= WRITE_BUDGET_STANDARD) return 'ok';
  if (counted <= WRITE_BUDGET_WORST) return 'worst';
  return 'over';
}

const is2xx = (status: string): boolean => /^2\d\d$/.test(status);

/** 날짜 × 사용자 표와 날짜 합계 표를 만든다(정렬: 날짜, uid). */
export function aggregate(parsed: ParsedLog): BudgetReport {
  interface UserAcc { requests: number; writes: number; reads: number; allowance: number }
  interface DayAcc { users: Map<string, UserAcc>; internalW: number; internalR: number; anonW: number; anonR: number }
  const days = new Map<string, DayAcc>();
  const dayOf = (date: string): DayAcc => {
    let acc = days.get(date);
    if (!acc) {
      acc = { users: new Map(), internalW: 0, internalR: 0, anonW: 0, anonR: 0 };
      days.set(date, acc);
    }
    return acc;
  };

  for (const line of parsed.lines) {
    const day = dayOf(line.date);
    if (line.path.startsWith('/internal')) {
      day.internalW += line.fs_writes;
      day.internalR += line.fs_reads;
      continue;
    }
    if (line.uid === null) {
      day.anonW += line.fs_writes;
      day.anonR += line.fs_reads;
      continue;
    }
    let user = day.users.get(line.uid);
    if (!user) {
      user = { requests: 0, writes: 0, reads: 0, allowance: 0 };
      day.users.set(line.uid, user);
    }
    user.requests += 1;
    user.writes += line.fs_writes;
    user.reads += line.fs_reads;
    if (line.path === REGENERATE_PATH && is2xx(line.status)) user.allowance += line.fs_writes;
    if (line.path === COACH_APPROVE_PATH && is2xx(line.status)) user.allowance += COACH_APPROVAL_WRITES;
  }
  for (const date of parsed.wsCalls.keys()) dayOf(date);

  const report: BudgetReport = { users: [], days: [], skipped: parsed.skipped };
  for (const date of [...days.keys()].sort()) {
    const day = days.get(date) as DayAcc;
    const active = day.users.size;
    const shareW = active > 0 ? day.internalW / active : 0;
    const shareR = active > 0 ? day.internalR / active : 0;
    let apiW = 0;
    let apiR = 0;
    for (const uid of [...day.users.keys()].sort()) {
      const user = day.users.get(uid) as UserAcc;
      apiW += user.writes;
      apiR += user.reads;
      const writes = round1(user.writes + shareW);
      report.users.push({
        date,
        uid,
        requests: user.requests,
        api_writes: user.writes,
        api_reads: user.reads,
        internal_writes_share: round1(shareW),
        internal_reads_share: round1(shareR),
        writes,
        reads: round1(user.reads + shareR),
        allowance: user.allowance,
        verdict: verdictOf(writes, user.allowance),
      });
    }
    const totalW = apiW + day.internalW + day.anonW;
    const totalR = apiR + day.internalR + day.anonR;
    report.days.push({
      date,
      active_users: active,
      api_writes: apiW,
      api_reads: apiR,
      internal_writes: day.internalW,
      internal_reads: day.internalR,
      anonymous_writes: day.anonW,
      anonymous_reads: day.anonR,
      total_writes: totalW,
      total_reads: totalR,
      ws_calls: parsed.wsCalls.get(date) ?? 0,
      within_spark: totalW <= SPARK_DAILY_WRITES && totalR <= SPARK_DAILY_READS,
    });
  }
  return report;
}

/** 마크다운 표 두 개(1인 1일, 날짜 합계)와 예산 기준 한 줄. */
export function formatReport(report: BudgetReport): string {
  const out: string[] = [];
  out.push(`예산(설계서 §3): 1인 하루 쓰기 표준 ${WRITE_BUDGET_STANDARD}건 이하, 최악 ${WRITE_BUDGET_WORST}건(재생성·코치 승인 ${COACH_APPROVAL_WRITES}건/회는 허용분). Spark 하루 쓰기 ${SPARK_DAILY_WRITES}·읽기 ${SPARK_DAILY_READS}.`);
  out.push('');
  out.push('| 날짜(KST) | 사용자 | 요청 | API 쓰기 | API 읽기 | 내부 잡 쓰기 몫 | 내부 잡 읽기 몫 | 쓰기 계 | 읽기 계 | 허용분 | 판정 |');
  out.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const row of report.users) {
    out.push(`| ${row.date} | ${row.uid} | ${row.requests} | ${row.api_writes} | ${row.api_reads} | ${row.internal_writes_share} | ${row.internal_reads_share} | ${row.writes} | ${row.reads} | ${row.allowance} | ${row.verdict} |`);
  }
  out.push('');
  out.push('| 날짜(KST) | 활성 사용자 | API 쓰기 | 내부 잡 쓰기 | 로그인 전 쓰기 | 쓰기 합계 | 읽기 합계 | WS 통화(계측 밖) | Spark 안 |');
  out.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const day of report.days) {
    out.push(`| ${day.date} | ${day.active_users} | ${day.api_writes} | ${day.internal_writes} | ${day.anonymous_writes} | ${day.total_writes} | ${day.total_reads} | ${day.ws_calls} | ${day.within_spark ? 'yes' : 'no'} |`);
  }
  out.push('');
  out.push(`건너뛴 줄: ${report.skipped}. 내부 잡 몫은 그날 활성 사용자 수로 똑같이 나눈 추정치다. WS 통화 안의 쓰기(전이·하트비트·종료)는 위 수에 들어 있지 않다.`);
  return out.join('\n');
}

/** 표와 종료 코드(0 = 모두 예산 안, 1 = 넘은 줄 있음). */
export function runReport(text: string): { output: string; exitCode: 0 | 1 } {
  const report = aggregate(parseLog(text));
  const over = report.users.some((row) => row.verdict === 'over') || report.days.some((day) => !day.within_spark);
  return { output: formatReport(report), exitCode: over ? 1 : 0 };
}

function main(argv: readonly string[]): number {
  let text: string;
  try {
    text = argv.length === 0 ? readFileSync(0, 'utf8') : argv.map((file) => readFileSync(file, 'utf8')).join('\n');
  } catch (error) {
    process.stderr.write(`S6 write-budget-report: cannot read input (${error instanceof Error ? error.name : 'unknown'})\n`);
    return 2;
  }
  const { output, exitCode } = runReport(text);
  process.stdout.write(`${output}\n`);
  return exitCode;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
