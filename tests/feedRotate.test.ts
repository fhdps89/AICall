import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FeedRotationIncompleteError, rotateFeedSecretWith, syncFeedWith } from '../src/services/feed/feedService.ts';

function syncDeps(response: unknown) {
  const calls: any[] = [];
  return {
    calls,
    deps: {
      ensureFeedSecret: async () => 'cur-secret',
      getUserMistakes: async () => [],
      pickLectureMistakes: async () => ({ newMistakes: [], reviewMistakes: [] }),
      authJson: async (path: string, body: unknown) => {
        calls.push({ path, body });
        if (response instanceof Error) throw response;
        return response;
      },
      today: () => '2026-11-29',
    },
  };
}

test('syncFeedWith: requireDeletedPrevious throws unless the server answers deletedPrevious:true', async () => {
  const ok = syncDeps({ ok: true, backedUp: true, deletedPrevious: true });
  assert.equal(await syncFeedWith(ok.deps as any, 'u1', 'new', 'old', { requireDeletedPrevious: true }), 'new');
  assert.equal(ok.calls[0].body.previousSecret, 'old');

  for (const res of [{ ok: true, backedUp: true, deletedPrevious: false }, { ok: true }, undefined]) {
    const bad = syncDeps(res);
    await assert.rejects(
      () => syncFeedWith(bad.deps as any, 'u1', 'new', 'old', { requireDeletedPrevious: true }),
      FeedRotationIncompleteError
    );
  }
});

test('syncFeedWith: ordinary syncs ignore deletedPrevious (home/post-review sync is unchanged)', async () => {
  const d = syncDeps({ ok: true, backedUp: false, deletedPrevious: false });
  assert.equal(await syncFeedWith(d.deps as any, 'u1'), 'cur-secret');
});

function rotateDeps(syncResults: Array<'ok' | Error>) {
  const log: string[] = [];
  const profile = { secret: 'old-secret' as string | undefined };
  let i = 0;
  return {
    log,
    profile,
    deps: {
      getProfileSecret: async () => profile.secret,
      generateSecret: () => 'new-secret',
      syncNow: async (_uid: string, opts: any) => {
        log.push(`sync:${opts.secretOverride}:prev=${opts.previousSecret}:require=${!!opts.requireDeletedPrevious}`);
        const r = syncResults[i++] ?? 'ok';
        if (r !== 'ok') throw r;
        return opts.secretOverride;
      },
      saveProfileSecret: async (_uid: string, secret: string) => {
        log.push(`save:${secret}`);
        profile.secret = secret;
      },
    },
  };
}

test('rotate: the profile changes only after the server confirmed the old secret is deleted', async () => {
  const r = rotateDeps(['ok']);
  assert.equal(await rotateFeedSecretWith(r.deps, 'u1'), 'new-secret');
  assert.deepEqual(r.log, ['sync:new-secret:prev=old-secret:require=true', 'save:new-secret']);
  assert.equal(r.profile.secret, 'new-secret');
});

test('rotate: server delete failed → profile untouched, the error reaches the caller, and the server is put back on the old secret', async () => {
  const r = rotateDeps([new FeedRotationIncompleteError(), 'ok']);
  await assert.rejects(() => rotateFeedSecretWith(r.deps, 'u1'), FeedRotationIncompleteError);
  assert.equal(r.profile.secret, 'old-secret', 'old secret kept');
  assert.ok(!r.log.some((l) => l.startsWith('save:')), 'saveUserProfile never called');
  assert.equal(r.log[1], 'sync:old-secret:prev=new-secret:require=false', 'best-effort restore drops the half-made new backup');
});

test('rotate: a network error, or a failing restore, still leaves the profile on the old secret and can be retried', async () => {
  const r = rotateDeps([new Error('network'), new Error('still down'), 'ok']);
  await assert.rejects(() => rotateFeedSecretWith(r.deps, 'u1'), /network/);
  assert.equal(r.profile.secret, 'old-secret');
  assert.equal(await rotateFeedSecretWith(r.deps, 'u1'), 'new-secret', 'retry succeeds');
  assert.equal(r.profile.secret, 'new-secret');
});

test('rotate: a profile save failure after server confirmation surfaces (nothing is silently dropped)', async () => {
  const r = rotateDeps(['ok']);
  r.deps.saveProfileSecret = async () => { throw new Error('profile write failed'); };
  await assert.rejects(() => rotateFeedSecretWith(r.deps, 'u1'), /profile write failed/);
});

test('wiring: rotation requires the server confirmation, and /api/feed/sync answers deletedPrevious', () => {
  const src = fs.readFileSync('src/services/feed/feedService.ts', 'utf8');
  assert.match(src, /requireDeletedPrevious: true/);
  const server = fs.readFileSync('server.ts', 'utf8');
  assert.match(server, /res\.json\(\{ ok: true, backedUp, deletedPrevious, delivered \}\)/);
});
