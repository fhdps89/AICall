import { afterEach, describe, expect, it } from 'vitest';
import { createJobForUser } from '../../../server/modules/lecture/jobCreate.js';
import { LeaseLostError, acquireLease, fencedUpdate, heartbeat } from '../../../server/modules/lecture/lease.js';
import { runLectureJob } from '../../../server/modules/lecture/runner.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { fitTtsLength, jobDoc, lectureDoc, seedMaterials, setKst, usageDoc } from '../../helpers/lectureFixtures.js';

const DATE = '2026-12-04';
let env: TestEnv;
afterEach(() => env.dispose());

async function prepare(): Promise<string> {
  env = createTestEnv();
  setKst(env, DATE, '04:05');
  const account = await env.seedAccount({ kind: 'real' });
  await seedMaterials(env, account.uid, 2, DATE);
  await createJobForUser(env.lectureDeps(), account.uid, DATE);
  fitTtsLength(env, account.uid, DATE, 365);
  return account.uid;
}

describe('S4-1 lease and fencing (acceptance 7)', () => {
  it('another runner can take over only after 150 s without renewal', async () => {
    const uid = await prepare();
    const deps = env.lectureDeps();
    const first = await acquireLease(deps, uid, DATE);
    expect(first?.epoch).toBe(1);
    expect(jobDoc(env, uid, DATE)).toMatchObject({ status: 'generating', lease_epoch: 1 });
    env.clock.advanceBy(149_000);
    expect(await acquireLease(deps, uid, DATE)).toBeNull();
    env.clock.advanceBy(1_000);
    const second = await acquireLease(deps, uid, DATE);
    expect(second?.epoch).toBe(2);
  });

  it('a save with a stale lease_epoch is rejected and writes nothing', async () => {
    const uid = await prepare();
    const deps = env.lectureDeps();
    const stale = await acquireLease(deps, uid, DATE);
    env.clock.advanceBy(150_000);
    await acquireLease(deps, uid, DATE);
    const before = env.store.writes.length;
    await expect(fencedUpdate(deps, stale!, { script_text: 'Coach: stale' })).rejects.toBeInstanceOf(LeaseLostError);
    expect(env.store.writes.length).toBe(before);
    expect(jobDoc(env, uid, DATE).script_text).toBeNull();
  });

  it('heartbeat renews after 60 s so the lease does not expire while working', async () => {
    const uid = await prepare();
    const deps = env.lectureDeps();
    const lease = await acquireLease(deps, uid, DATE);
    env.clock.advanceBy(59_000);
    await heartbeat(deps, lease!);
    expect(jobDoc(env, uid, DATE).lease_until?.toMillis()).toBe(env.clock.now().getTime() - 59_000 + 150_000);
    env.clock.advanceBy(1_000);
    await heartbeat(deps, lease!);
    expect(jobDoc(env, uid, DATE).lease_until?.toMillis()).toBe(env.clock.now().getTime() + 150_000);
  });

  it('a stalled runner whose lease was taken over saves nothing: the lecture is committed exactly once', async () => {
    const uid = await prepare();
    let release: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stall = true;
    env.tts.configure({
      ...env.tts.settings,
      beforeReturn: async (call) => {
        if (call.index === 2 && stall) {
          stall = false;
          await stalled;
        }
      },
    });
    const slow = runLectureJob(env.lectureDeps(), uid, DATE);
    // 느린 실행자가 조각 2에서 멈춘 사이 151초가 지나 다른 실행자가 인수해 끝낸다.
    await new Promise((resolve) => setTimeout(resolve, 50));
    env.clock.advanceBy(151_000);
    const fast = await runLectureJob(env.lectureDeps(), uid, DATE);
    expect(fast.outcome).toBe('ready');
    release();
    const slowResult = await slow;
    expect(slowResult.outcome).toBe('lease_lost');
    expect(lectureDoc(env, uid, DATE)).toMatchObject({ version_no: 1 });
    expect(usageDoc(env, uid, DATE)).toMatchObject({ lecture_success: 1 });
    expect(env.drive.calls.filter((call) => call.method === 'uploadResumable')).toHaveLength(1);
    expect(env.drive.getStoredFileCount()).toBe(1);
    expect(jobDoc(env, uid, DATE)).toMatchObject({ status: 'ready', lease_epoch: 2 });
  }, 30_000);
});
