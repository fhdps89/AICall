import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SPARK_DAILY_WRITES,
  WRITE_BUDGET_STANDARD,
  WRITE_BUDGET_WORST,
  aggregate,
  formatReport,
  parseLog,
  runReport,
} from '../../../spikes/s6/write-budget-report.js';
import { createTestEnv, type AuthedRequest } from '../../helpers/createTestEnv.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'request-log.jsonl');

// 고정 로그에서 손으로 계산한 기대 표(수용 기준 2).
//  2026-12-03 aaaa1111: API 쓰기 0+2+20+0+1×4+2 = 28, 읽기 1+3+10+4+1×4+5 = 27, 내부 잡(46+4=50, 40+10=50) ÷ 활성 2명 = 25 → 53, 허용분 코치 승인 2 → 51 ≤ 60 ok
//  2026-12-03 bbbb2222: API 쓰기 2+20+27+2+20 = 71, 내부 몫 25 → 96, 허용분 재생성 27 → 69 > 64 over
//  2026-12-04 aaaa1111: API 쓰기 2+20+1×4+14 = 40, 내부 22 ÷ 1명 → 62, 허용분 0 → 61..64 worst (UTC 15:30 = KST 00:30이라 다음 날)
//  로그인 전 줄(uid 없음): 쓰기 5, 읽기 4. 통화 종료 줄: 12-03 2건(오류 종료 1건 제외), 12-04 1건. 건너뛴 줄: JSON 아님 1 + fs 수 없음 1.
const EXPECTED = `예산(설계서 §3): 1인 하루 쓰기 표준 60건 이하, 최악 64건(재생성·코치 승인 2건/회는 허용분). Spark 하루 쓰기 20000·읽기 50000.

| 날짜(KST) | 사용자 | 요청 | API 쓰기 | API 읽기 | 내부 잡 쓰기 몫 | 내부 잡 읽기 몫 | 쓰기 계 | 읽기 계 | 허용분 | 판정 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 2026-12-03 | aaaa1111 | 9 | 28 | 27 | 25 | 25 | 53 | 52 | 2 | ok |
| 2026-12-03 | bbbb2222 | 5 | 71 | 48 | 25 | 25 | 96 | 73 | 27 | over |
| 2026-12-04 | aaaa1111 | 7 | 40 | 22 | 22 | 30 | 62 | 52 | 0 | worst |

| 날짜(KST) | 활성 사용자 | API 쓰기 | 내부 잡 쓰기 | 로그인 전 쓰기 | 쓰기 합계 | 읽기 합계 | WS 통화(계측 밖) | Spark 안 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 2026-12-03 | 2 | 99 | 50 | 5 | 154 | 129 | 2 | yes |
| 2026-12-04 | 1 | 40 | 22 | 0 | 62 | 52 | 1 | yes |

건너뛴 줄: 2. 내부 잡 몫은 그날 활성 사용자 수로 똑같이 나눈 추정치다. WS 통화 안의 쓰기(전이·하트비트·종료)는 위 수에 들어 있지 않다.`;

describe('acceptance 2: the write/read aggregation script produces the expected table from a fixed log', () => {
  it('matches the hand-computed table exactly and exits 1 because one user-day is over budget', () => {
    const { output, exitCode } = runReport(readFileSync(FIXTURE, 'utf8'));
    expect(output).toBe(EXPECTED);
    expect(exitCode).toBe(1);
  });

  it('exposes the same numbers as data (per person per KST day, plus day totals)', () => {
    const report = aggregate(parseLog(readFileSync(FIXTURE, 'utf8')));
    expect(report.skipped).toBe(2);
    expect(report.users.map((row) => [row.date, row.uid, row.writes, row.allowance, row.verdict])).toEqual([
      ['2026-12-03', 'aaaa1111', 53, 2, 'ok'],
      ['2026-12-03', 'bbbb2222', 96, 27, 'over'],
      ['2026-12-04', 'aaaa1111', 62, 0, 'worst'],
    ]);
    expect(report.days.map((day) => [day.date, day.total_writes, day.total_reads, day.ws_calls, day.within_spark])).toEqual([
      ['2026-12-03', 154, 129, 2, true],
      ['2026-12-04', 62, 52, 1, true],
    ]);
  });

  it('uses the §3 budget numbers 60 / 64', () => {
    expect([WRITE_BUDGET_STANDARD, WRITE_BUDGET_WORST]).toEqual([60, 64]);
  });

  it('the verdict boundaries are inclusive: 60 ok, 61 worst, 64 worst, 65 over', () => {
    const line = (writes: number): string =>
      JSON.stringify({ ts: '2026-12-03T00:00:00.000Z', stage: 'request', status: '200', path: '/api/calls', fs_reads: 0, fs_writes: writes, uid: `u${writes}` });
    const report = aggregate(parseLog([60, 61, 64, 65].map(line).join('\n')));
    expect(report.users.map((row) => [row.uid, row.verdict])).toEqual([
      ['u60', 'ok'],
      ['u61', 'worst'],
      ['u64', 'worst'],
      ['u65', 'over'],
    ]);
  });

  it('a coach approval that failed (4xx) earns no allowance', () => {
    const report = aggregate(
      parseLog(JSON.stringify({ ts: '2026-12-03T00:00:00.000Z', stage: 'request', status: '409', path: '/api/coach/changes/:changeId/approve', fs_reads: 2, fs_writes: 0, uid: 'aaaa1111' })),
    );
    expect(report.users[0]?.allowance).toBe(0);
  });

  it('a regeneration that did not succeed (4xx/5xx) earns no allowance', () => {
    const report = aggregate(
      parseLog(JSON.stringify({ ts: '2026-12-03T00:00:00.000Z', stage: 'request', status: '429', path: '/api/lectures/:date/regenerate', fs_reads: 3, fs_writes: 1, uid: 'aaaa1111' })),
    );
    expect(report.users[0]).toMatchObject({ api_writes: 1, allowance: 0 });
  });

  it('a day over the Spark write limit fails even without any user', () => {
    const text = JSON.stringify({ ts: '2026-12-03T00:00:00.000Z', stage: 'request', status: '200', path: '/internal/jobs/lectures/run', fs_reads: 0, fs_writes: SPARK_DAILY_WRITES + 1 });
    const { exitCode } = runReport(text);
    expect(exitCode).toBe(1);
    expect(aggregate(parseLog(text)).days[0]).toMatchObject({ active_users: 0, internal_writes: SPARK_DAILY_WRITES + 1, within_spark: false });
  });

  it('an empty log gives empty tables and exit 0', () => {
    const { output, exitCode } = runReport('');
    expect(exitCode).toBe(0);
    expect(output).toContain('건너뛴 줄: 0.');
    expect(formatReport(aggregate(parseLog('')))).toBe(output);
  });
});

describe('the script reads the real server request log format', () => {
  const open: AuthedRequest[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((client) => client.close()));
  });

  it('a request logged by the app is counted under its hashed uid with its fs_reads / fs_writes', async () => {
    const env = createTestEnv();
    await env.seedAccount({ uid: 'u1', kind: 'real' });
    const client = await env.authedRequest('u1');
    open.push(client);
    expect((await client.post('/api/account/curriculum', { curriculum: 'opic' })).status).toBe(204);

    const logged = env.requestLogs().find((line) => line.path === '/api/account/curriculum') as { uid: string; fs_writes: number; fs_reads: number };
    expect(logged.uid).toMatch(/^[0-9a-f]{8}$/);
    const report = aggregate(parseLog(env.logs.join('\n')));
    const row = report.users.find((candidate) => candidate.uid === logged.uid);
    expect(row).toMatchObject({ requests: 1, api_writes: logged.fs_writes, api_reads: logged.fs_reads });
    expect(logged.fs_writes).toBe(1);
  });
});
