import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import { PUSH_TTL_SEC, classifyPushStatus } from '../../../server/adapters/pushSender.js';
import { createWebPushSender, type SendNotificationFn } from '../../../server/adapters/push/webPush.js';
import { runDeliveries, deliveryWindow } from '../../../server/internal/jobs/deliveriesRun.js';
import { readInternalStatus } from '../../../server/internal/status.js';
import { kstAt } from '../../../server/lib/kstDate.js';
import { lectureDocPath } from '../../../server/modules/lecture/paths.js';
import { createTestEnv, type TestEnv, type TestEnvOptions } from '../../helpers/createTestEnv.js';
import { setKst } from '../../helpers/lectureFixtures.js';
import {
  PUSH_DATE,
  lectureOf,
  makePlayable,
  opsAlertKeys,
  postDeliveriesRun,
  seedJobOnly,
  seedPushLecture,
  seedSubscription,
  subDoc,
} from '../../helpers/pushFixtures.js';

const envs: TestEnv[] = [];
afterEach(() => {
  for (const env of envs.splice(0)) env.dispose();
});

function makeEnv(hhmm = '07:00', options: TestEnvOptions = {}): TestEnv {
  const env = createTestEnv({ now: kstAt(PUSH_DATE, hhmm), ...options });
  envs.push(env);
  return env;
}

const delivered = (env: TestEnv, uid: string): boolean => lectureOf(env, uid).delivered_at instanceof Timestamp;

describe('S5-1 deliveries/run: 여러 기기·gone·발송 성공 (수용 1)', () => {
  it('보내는 메시지는 TTL 6시간·urgency high·{date, url}이고, 구독 2개가 모두 2xx면 성공 1건과 delivered_at·web_push를 남긴다', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1');
    const a = await seedSubscription(env, 'u1', 1);
    const b = await seedSubscription(env, 'u1', 2);
    const { status, json } = await postDeliveriesRun(env);
    expect(status).toBe(200);
    expect(json).toEqual({ remaining: 0, processed: 1, sent: 1, skipped: 0 });
    expect(env.push.calls.map((call) => call.endpoint).sort()).toEqual([a, b].sort());
    for (const call of env.push.calls) {
      expect(call.payload).toEqual({ date: PUSH_DATE, url: `/lecture/${PUSH_DATE}` });
      expect(call.opts).toEqual({ ttlSec: 6 * 60 * 60, urgency: 'high' });
    }
    expect(PUSH_TTL_SEC).toBe(21600);
    const lecture = lectureOf(env, 'u1');
    expect((lecture.delivered_at as Timestamp).toDate()).toEqual(kstAt(PUSH_DATE, '07:00'));
    expect(lecture.delivered_channel).toBe('web_push');
    expect(lecture.delivery_skipped).toBeNull();
    expect(subDoc(env, 'u1', a)?.last_ok_at).toBeInstanceOf(Timestamp);
    expect(subDoc(env, 'u1', b)?.last_ok_at).toBeInstanceOf(Timestamp);
    // 페이로드에 비밀값·이메일·uid가 없다.
    expect(JSON.stringify(env.push.calls.map((call) => call.payload))).not.toMatch(/u1|@|SECRET|VAPID/);
  });

  it('구독 2개 중 1개만 2xx여도 성공이다(엣지), 나머지 5xx 구독은 active로 남는다', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1');
    const ok = await seedSubscription(env, 'u1', 1);
    const bad = await seedSubscription(env, 'u1', 2);
    env.push.respond(bad, 503);
    const { json } = await postDeliveriesRun(env);
    expect(json.sent).toBe(1);
    expect(delivered(env, 'u1')).toBe(true);
    expect(subDoc(env, 'u1', ok)?.status).toBe('active');
    expect(subDoc(env, 'u1', bad)?.status).toBe('active');
    expect(subDoc(env, 'u1', bad)?.last_ok_at).toBeNull();
  });

  it('404·410 구독은 gone이 되고 다음 발송 대상에서 빠진다. 남은 구독 하나가 2xx면 성공', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1');
    const ok = await seedSubscription(env, 'u1', 1);
    const notFound = await seedSubscription(env, 'u1', 2);
    const goneSub = await seedSubscription(env, 'u1', 3);
    env.push.respond(notFound, 404).respond(goneSub, 410);
    const { json } = await postDeliveriesRun(env);
    expect(json.sent).toBe(1);
    expect(subDoc(env, 'u1', notFound)?.status).toBe('gone');
    expect(subDoc(env, 'u1', goneSub)?.status).toBe('gone');
    expect(subDoc(env, 'u1', ok)?.status).toBe('active');
  });

  it('구독이 전부 404·410이면 발송 실패이고, 다음 점검에서는 활성 구독이 없어 no_subscription이 된다', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1');
    env.push.respond(await seedSubscription(env, 'u1', 1), 404).respond(await seedSubscription(env, 'u1', 2), 410);
    expect((await postDeliveriesRun(env)).json).toMatchObject({ sent: 0, skipped: 0, processed: 1 });
    expect(delivered(env, 'u1')).toBe(false);
    setKst(env, PUSH_DATE, '07:10');
    expect((await postDeliveriesRun(env)).json).toMatchObject({ sent: 0, skipped: 1 });
    expect(lectureOf(env, 'u1').delivery_skipped).toBe('no_subscription');
  });

  it('전부 5xx·네트워크 실패면 기록 없이 다음 10분 점검에서 다시 보내고, 성공하면 delivered_at을 그 시각으로 남긴다(엣지)', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1');
    const a = await seedSubscription(env, 'u1', 1);
    const b = await seedSubscription(env, 'u1', 2);
    env.push.queue(a, 500, 502).queue(b, 'throw', 503);
    const first = await postDeliveriesRun(env);
    // 일시 실패는 remaining에 넣지 않는다(폴러가 같은 틱에 30번 몰아 부르지 않게).
    expect(first.json).toEqual({ remaining: 0, processed: 1, sent: 0, skipped: 0 });
    setKst(env, PUSH_DATE, '07:10');
    expect((await postDeliveriesRun(env)).json.sent).toBe(0);
    setKst(env, PUSH_DATE, '07:20');
    expect((await postDeliveriesRun(env)).json.sent).toBe(1);
    expect((lectureOf(env, 'u1').delivered_at as Timestamp).toDate()).toEqual(kstAt(PUSH_DATE, '07:20'));
    expect(env.push.callsFor(a)).toHaveLength(3);
  });

  it('이미 보낸 강의는 다시 보내지 않는다(겹친 실행·재호출 멱등)', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1');
    await seedSubscription(env, 'u1', 1);
    await postDeliveriesRun(env);
    setKst(env, PUSH_DATE, '07:10');
    expect((await postDeliveriesRun(env)).json).toEqual({ remaining: 0, processed: 0, sent: 0, skipped: 0 });
    expect(env.push.calls).toHaveLength(1);
  });

  it('발송 도중 재생성이 끝나 강의가 바뀌어도 delivered_at은 한 번만 기록되고 다시 보내지 않는다(엣지)', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1');
    await seedSubscription(env, 'u1', 1);
    env.push.beforeSend = async () => {
      await env.store.update(lectureDocPath('u1', PUSH_DATE), { version_no: 2, script_text: 'REGENERATED', drive_file_id: 'file-u1-v2' });
    };
    expect((await postDeliveriesRun(env)).json.sent).toBe(1);
    const lecture = lectureOf(env, 'u1');
    expect(lecture.version_no).toBe(2);
    expect(lecture.delivered_channel).toBe('web_push');
    env.push.beforeSend = null;
    setKst(env, PUSH_DATE, '07:10');
    expect((await postDeliveriesRun(env)).json.sent).toBe(0);
    expect(env.push.calls).toHaveLength(1);
  });

  it('사용 중지 계정에는 보내지 않는다', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1', { status: 'disabled' });
    await seedSubscription(env, 'u1', 1);
    expect((await postDeliveriesRun(env)).json).toEqual({ remaining: 0, processed: 0, sent: 0, skipped: 0 });
    expect(env.push.calls).toHaveLength(0);
  });

  it('시간 예산이 끝나면 남은 대상을 remaining으로 돌려주고 보내지 않는다', async () => {
    const env = makeEnv('07:00', { deliveriesRunBudgetMs: 0 });
    await seedPushLecture(env, 'u1');
    await seedPushLecture(env, 'u2');
    await seedSubscription(env, 'u1', 1);
    expect((await postDeliveriesRun(env)).json).toEqual({ remaining: 2, processed: 0, sent: 0, skipped: 0 });
    expect(env.push.calls).toHaveLength(0);
  });

  it('쓰기는 강의 발송 필드·구독 문서·운영 경보·폴러 생존 신호에만 닿는다', async () => {
    const env = makeEnv('07:15');
    await seedPushLecture(env, 'u1');
    env.push.respond(await seedSubscription(env, 'u1', 1), 410);
    await seedSubscription(env, 'u1', 2);
    await seedPushLecture(env, 'u2');
    await seedJobOnly(env, 'u3');
    const before = env.store.writes.length;
    await postDeliveriesRun(env);
    const paths = env.store.writes.slice(before).map((write) => write.path);
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      expect(path).toMatch(/^(accounts\/[^/]+\/lectures\/[^/]+|accounts\/[^/]+\/push_subs\/[0-9a-f]{64}|ops_alerts\/[^/]+|system_state\/main)$/);
    }
  });
});

describe('S5-1 deliveries/run: 재생 불가·구독 없음 (수용 2)', () => {
  it('playable=false면 보내지 않고 발송 기록도 남기지 않는다', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1', { playable: false });
    await seedSubscription(env, 'u1', 1);
    expect((await postDeliveriesRun(env)).json).toEqual({ remaining: 0, processed: 0, sent: 0, skipped: 0 });
    expect(env.push.calls).toHaveLength(0);
    expect(lectureOf(env, 'u1').delivered_at).toBeNull();
    expect(lectureOf(env, 'u1').delivery_skipped).toBeNull();
  });

  it('활성 구독이 없으면 delivery_skipped=no_subscription이고 07:15 경보·상태의 미발송에서 빠진다(일일 요약 수에만 든다)', async () => {
    const env = makeEnv('07:15');
    await seedPushLecture(env, 'u1', { kind: 'real' });
    const { json } = await postDeliveriesRun(env);
    expect(json).toEqual({ remaining: 0, processed: 1, sent: 0, skipped: 1 });
    expect(lectureOf(env, 'u1').delivery_skipped).toBe('no_subscription');
    expect(opsAlertKeys(env)).toEqual([]);
    const status = await readInternalStatus(env.store, env.clock.now(), PUSH_DATE);
    expect(status.deliveries).toEqual({ delivered: 0, skipped_no_subscription: 1, not_delivered: 0, not_playable: 0 });
  });

  it('건너뛴 뒤 구독이 생기면 다음 점검이 보내고 건너뜀 표시를 지운다', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1');
    await postDeliveriesRun(env);
    expect(lectureOf(env, 'u1').delivery_skipped).toBe('no_subscription');
    await seedSubscription(env, 'u1', 1);
    setKst(env, PUSH_DATE, '07:10');
    expect((await postDeliveriesRun(env)).json.sent).toBe(1);
    expect(lectureOf(env, 'u1').delivery_skipped).toBeNull();
    expect(lectureOf(env, 'u1').delivered_channel).toBe('web_push');
  });
});

describe('S5-1 deliveries/run: 07:00~12:00 창과 07:15 경보 (수용 5·2)', () => {
  it('07:05에 재생 가능해진 강의는 07:10 점검이 보내고 delivered_at을 남긴다', async () => {
    const env = makeEnv('07:00');
    await seedPushLecture(env, 'u1', { playable: false });
    await seedSubscription(env, 'u1', 1);
    expect((await postDeliveriesRun(env)).json.sent).toBe(0);
    setKst(env, PUSH_DATE, '07:05');
    await makePlayable(env, 'u1');
    setKst(env, PUSH_DATE, '07:10');
    expect((await postDeliveriesRun(env)).json.sent).toBe(1);
    expect((lectureOf(env, 'u1').delivered_at as Timestamp).toDate()).toEqual(kstAt(PUSH_DATE, '07:10'));
  });

  it('11:59에 재생 가능해진 강의는 12:00 정각 점검이 보낸다(12:00:59까지 포함)', async () => {
    const env = makeEnv('11:59');
    await seedPushLecture(env, 'u1', { playable: false });
    await seedPushLecture(env, 'u2', { playable: false });
    await seedSubscription(env, 'u1', 1);
    await seedSubscription(env, 'u2', 1);
    await makePlayable(env, 'u1');
    await makePlayable(env, 'u2');
    setKst(env, PUSH_DATE, '12:00');
    expect((await postDeliveriesRun(env)).json.sent).toBe(2);
    expect(delivered(env, 'u1')).toBe(true);
  });

  it('12:00 정각 분의 마지막 초(12:00:59)까지 보내고 12:01:00부터는 보내지 않는다(엣지)', async () => {
    const env = makeEnv('12:00');
    await seedPushLecture(env, 'u1');
    await seedSubscription(env, 'u1', 1);
    setKst(env, PUSH_DATE, '12:00', 59);
    expect((await postDeliveriesRun(env)).json.sent).toBe(1);
    const late = makeEnv('12:01');
    await seedPushLecture(late, 'u1');
    await seedSubscription(late, 'u1', 1);
    expect((await postDeliveriesRun(late)).json).toEqual({ remaining: 0, processed: 0, sent: 0, skipped: 0 });
    expect(late.push.calls).toHaveLength(0);
  });

  it('12:01에 재생 가능해진 강의는 보내지 않는다(다음 틱 12:10에도)', async () => {
    const env = makeEnv('12:00');
    await seedPushLecture(env, 'u1', { playable: false });
    await seedSubscription(env, 'u1', 1);
    expect((await postDeliveriesRun(env)).json.sent).toBe(0);
    setKst(env, PUSH_DATE, '12:01');
    await makePlayable(env, 'u1');
    expect((await postDeliveriesRun(env)).json.sent).toBe(0);
    setKst(env, PUSH_DATE, '12:10');
    expect((await postDeliveriesRun(env)).json.sent).toBe(0);
    expect(env.push.calls).toHaveLength(0);
    expect(lectureOf(env, 'u1').delivered_at).toBeNull();
  });

  it('5xx 실패분은 12:00 점검까지 다시 보내고 12:01 이후에는 보내지 않는다', async () => {
    const env = makeEnv('11:50');
    await seedPushLecture(env, 'u1');
    const sub = await seedSubscription(env, 'u1', 1);
    env.push.setDefault(500);
    await postDeliveriesRun(env);
    setKst(env, PUSH_DATE, '12:00');
    await postDeliveriesRun(env);
    expect(env.push.callsFor(sub)).toHaveLength(2);
    env.push.setDefault(201);
    setKst(env, PUSH_DATE, '12:10');
    expect((await postDeliveriesRun(env)).json.sent).toBe(0);
    expect(env.push.callsFor(sub)).toHaveLength(2);
    expect(delivered(env, 'u1')).toBe(false);
  });

  it('07:00 전에는 아무것도 보내지 않는다', async () => {
    const env = makeEnv('06:59');
    await seedPushLecture(env, 'u1');
    await seedSubscription(env, 'u1', 1);
    expect((await postDeliveriesRun(env)).json).toEqual({ remaining: 0, processed: 0, sent: 0, skipped: 0 });
    expect(deliveryWindow(kstAt(PUSH_DATE, '07:00')).open).toBe(true);
    expect(deliveryWindow(new Date(kstAt(PUSH_DATE, '12:01').getTime() - 1)).open).toBe(true);
    expect(deliveryWindow(kstAt(PUSH_DATE, '12:01')).open).toBe(false);
  });

  it('07:15 전 점검은 재생 불가가 있어도 경보를 만들지 않고, 07:15 점검이 날짜·종류당 1건(test는 TEST 키)을 만든다', async () => {
    const env = makeEnv('07:10');
    await seedJobOnly(env, 'tester', 'test');
    await seedJobOnly(env, 'realuser', 'real');
    await postDeliveriesRun(env);
    expect(opsAlertKeys(env)).toEqual([]);
    setKst(env, PUSH_DATE, '07:15');
    await postDeliveriesRun(env);
    setKst(env, PUSH_DATE, '07:25');
    await postDeliveriesRun(env);
    expect(opsAlertKeys(env).sort()).toEqual([`${PUSH_DATE}_DELIVERY_MISSED`, `${PUSH_DATE}_TEST_DELIVERY_MISSED`]);
    const detail = String(env.store.peek(`ops_alerts/${PUSH_DATE}_TEST_DELIVERY_MISSED`)?.detail);
    expect(detail).toMatch(/^not_sent=0 not_playable=1 uids=[0-9a-f]{8}$/);
    expect(detail).not.toContain('tester');
  });

  it('07:05에 재생 가능해져 07:10에 보낸 강의는 07:15 경보에 들지 않는다(07:15 시점 상태로만 판단)', async () => {
    const env = makeEnv('07:05');
    await seedPushLecture(env, 'u1', { playable: false });
    await seedSubscription(env, 'u1', 1);
    await makePlayable(env, 'u1');
    setKst(env, PUSH_DATE, '07:10');
    await postDeliveriesRun(env);
    setKst(env, PUSH_DATE, '07:15');
    await postDeliveriesRun(env);
    expect(opsAlertKeys(env)).toEqual([]);
  });

  it('07:15에도 전부 5xx로 미발송이면 DELIVERY_MISSED(not_sent)를 만들고, 뒤에 늦게 보내도 경보는 1건 그대로다', async () => {
    const env = makeEnv('07:15');
    await seedPushLecture(env, 'u1', { kind: 'real' });
    const sub = await seedSubscription(env, 'u1', 1);
    env.push.respond(sub, 500);
    await postDeliveriesRun(env);
    expect(opsAlertKeys(env)).toEqual([`${PUSH_DATE}_DELIVERY_MISSED`]);
    expect(String(env.store.peek(`ops_alerts/${PUSH_DATE}_DELIVERY_MISSED`)?.detail)).toMatch(/^not_sent=1 not_playable=0 /);
    env.push.respond(sub, 201);
    setKst(env, PUSH_DATE, '07:25');
    expect((await postDeliveriesRun(env)).json.sent).toBe(1);
    expect(opsAlertKeys(env)).toEqual([`${PUSH_DATE}_DELIVERY_MISSED`]);
  });
});

describe('S5-1 deliveries/run: 경로·어댑터', () => {
  it('비밀이 틀리면 404, 본문이 {}가 아니면 400, 푸시 어댑터가 없으면 503 MAINTENANCE', async () => {
    const env = makeEnv();
    expect((await postDeliveriesRun(env, {}, 'wrong')).status).toBe(404);
    expect((await postDeliveriesRun(env, { date: PUSH_DATE })).status).toBe(400);
    const noPush = makeEnv('07:00', { noPush: true });
    const result = await postDeliveriesRun(noPush);
    expect(result.status).toBe(503);
    expect(result.json.error).toBe('MAINTENANCE');
  });

  it('상태 분류: 2xx 성공, 404·410 gone, 429·5xx·기타 4xx 일시 실패', () => {
    expect([200, 201, 202, 204].map(classifyPushStatus)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect([404, 410].map(classifyPushStatus)).toEqual(['gone', 'gone']);
    expect([400, 413, 429, 500, 503].map(classifyPushStatus)).toEqual(['transient', 'transient', 'transient', 'transient', 'transient']);
  });

  it('web-push 어댑터는 VAPID·TTL·urgency를 넘기고 WebPushError의 상태를 그대로, 상태 없는 실패는 키 없는 오류로 바꾼다(네트워크 없음)', async () => {
    const seen: Array<Parameters<SendNotificationFn>> = [];
    const vapid = { publicKey: 'FAKE_PUB', privateKey: 'FAKE_PRIVATE_KEY_VALUE', subject: 'mailto:ops@example.test' };
    const ok = createWebPushSender(vapid, async (...args) => {
      seen.push(args);
      return { statusCode: 201 };
    });
    const target = { endpoint: 'https://push.example.test/x', p256dh: 'P', auth: 'A' };
    expect(await ok.send(target, { date: PUSH_DATE, url: `/lecture/${PUSH_DATE}` }, { ttlSec: PUSH_TTL_SEC, urgency: 'high' })).toEqual({ status: 201 });
    const [subscription, payload, options] = seen[0] as Parameters<SendNotificationFn>;
    expect(subscription).toEqual({ endpoint: target.endpoint, keys: { p256dh: 'P', auth: 'A' } });
    expect(JSON.parse(payload)).toEqual({ date: PUSH_DATE, url: `/lecture/${PUSH_DATE}` });
    expect(options).toMatchObject({ TTL: 21600, urgency: 'high', vapidDetails: vapid });
    const gone = createWebPushSender(vapid, async () => {
      throw Object.assign(new Error('Received unexpected response code'), { statusCode: 410 });
    });
    expect(await gone.send(target, { date: PUSH_DATE, url: '/lecture/x' }, { ttlSec: 1, urgency: 'high' })).toEqual({ status: 410 });
    const broken = createWebPushSender(vapid, async () => {
      throw new Error(`connect failed FAKE_PRIVATE_KEY_VALUE`);
    });
    const error = await broken.send(target, { date: PUSH_DATE, url: '/lecture/x' }, { ttlSec: 1, urgency: 'high' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain('FAKE_PRIVATE_KEY_VALUE');
  });

  it('runDeliveries를 바로 불러도 같은 결과(경보 함수 없이도 동작)', async () => {
    const env = makeEnv();
    await seedPushLecture(env, 'u1');
    await seedSubscription(env, 'u1', 1);
    expect(await runDeliveries({ db: env.store, clock: env.clock, sender: env.push, sink: () => undefined })).toEqual({ remaining: 0, processed: 1, sent: 1, skipped: 0 });
  });
});
