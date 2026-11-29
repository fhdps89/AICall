import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { DATA_DIR } from '../server/lecture.ts';
import {
  feedForUid,
  feedForUidRestoring,
  loadFeedForSecret,
  resetFeedBackupCheckCache,
  type FeedSyncState,
} from '../server/feed.ts';
import { fetchUserFeedSecret } from '../server/userKey.ts';

const FEED_FILE = path.join(DATA_DIR, 'feed.json');
const SECRET = 'f'.repeat(48);
const TOKEN = 'id-token-marker-' + 'x'.repeat(40);
const UID = `u_restore_${process.pid}`;

function stateFor(uid: string, secret = SECRET): FeedSyncState {
  return {
    uid,
    secret,
    quizCount: 0,
    newMistakes: [],
    reviewMistakes: [],
    syncedAt: '2026-11-29T00:00:00.000Z',
  };
}

async function withCleanFeedFile<T>(fn: () => Promise<T>): Promise<T> {
  const saved = fs.existsSync(FEED_FILE) ? fs.readFileSync(FEED_FILE) : null;
  fs.rmSync(FEED_FILE, { force: true });
  resetFeedBackupCheckCache();
  try {
    return await fn();
  } finally {
    if (saved) fs.writeFileSync(FEED_FILE, saved);
    else fs.rmSync(FEED_FILE, { force: true });
  }
}

test('LG-05: a local feed state is used as is, without reading the profile', async () => {
  await withCleanFeedFile(async () => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FEED_FILE, JSON.stringify(stateFor(UID)));
    let reads = 0;
    const st = await feedForUidRestoring(UID, TOKEN, {
      readFeedSecret: async () => {
        reads += 1;
        return SECRET;
      },
    });
    assert.equal(st?.secret, SECRET);
    assert.equal(reads, 0);
  });
});

test('LG-05: a fresh instance reads users/{uid}.feedSecret with the ID token and restores the feed state from the backup', async () => {
  await withCleanFeedFile(async () => {
    assert.equal(feedForUid(UID), null);
    const calls: Array<[string, string]> = [];
    const st = await feedForUidRestoring(UID, TOKEN, {
      readFeedSecret: async (token, uid) => {
        calls.push([token, uid]);
        return SECRET;
      },
      // the real restore path, with the Firestore backup stubbed
      loadFeed: (secret) =>
        loadFeedForSecret(secret, { loadBackup: async () => ({ state: stateFor(UID, secret) }), setUserKey: () => {} }),
    });
    assert.deepEqual(calls, [[TOKEN, UID]]);
    assert.equal(st?.uid, UID);
    assert.equal(st?.secret, SECRET);
    // the state is on disk now: later feedForUid calls (onReady/onFailed callbacks) find it
    assert.equal(feedForUid(UID)?.secret, SECRET);
  });
});

test('LG-05: every failure falls back to "no feed" (the old behaviour) and never logs the token or the secret', async () => {
  await withCleanFeedFile(async () => {
    const logs: string[] = [];
    const origWarn = console.warn;
    const origLog = console.log;
    console.warn = (...a: any[]) => logs.push(a.map(String).join(' '));
    console.log = (...a: any[]) => logs.push(a.map(String).join(' '));
    try {
      // no token
      assert.equal(await feedForUidRestoring(UID, undefined, { readFeedSecret: async () => SECRET }), null);
      // no profile / no field
      assert.equal(await feedForUidRestoring(UID, TOKEN, { readFeedSecret: async () => null }), null);
      // a malformed secret never reaches the restore
      let loads = 0;
      assert.equal(
        await feedForUidRestoring(UID, TOKEN, {
          readFeedSecret: async () => 'short',
          loadFeed: async () => {
            loads += 1;
            return null;
          },
        }),
        null
      );
      assert.equal(loads, 0);
      // the profile read fails (the error text even contains the token and secret)
      assert.equal(
        await feedForUidRestoring(UID, TOKEN, {
          readFeedSecret: async () => {
            throw new Error(`Firestore 503 ${TOKEN} ${SECRET}`);
          },
        }),
        null
      );
      // the backup is unavailable
      assert.equal(
        await feedForUidRestoring(UID, TOKEN, {
          readFeedSecret: async () => SECRET,
          loadFeed: () => loadFeedForSecret(SECRET, { loadBackup: async () => { throw new Error(`down ${SECRET}`); } }),
        }),
        null
      );
      // a backup of another user is not adopted
      assert.equal(
        await feedForUidRestoring(UID, TOKEN, {
          readFeedSecret: async () => SECRET,
          loadFeed: async () => stateFor('someone_else'),
        }),
        null
      );
    } finally {
      console.warn = origWarn;
      console.log = origLog;
    }
    for (const line of logs) {
      assert.ok(!line.includes(TOKEN), 'token must not be logged');
      assert.ok(!line.includes(SECRET), 'secret must not be logged');
    }
  });
});

test('LG-05: fetchUserFeedSecret reads users/{uid} with the bearer token; 404 and a missing field give null, other errors throw', async () => {
  const realFetch = globalThis.fetch;
  let seen: { url: string; auth?: string } | null = null;
  let mode: 'ok' | '404' | 'nofield' | '500' = 'ok';
  (globalThis as any).fetch = async (url: string, init: any = {}) => {
    seen = { url: String(url), auth: init.headers?.Authorization };
    if (mode === '404') return { ok: false, status: 404 };
    if (mode === '500') return { ok: false, status: 500 };
    const fields = mode === 'ok' ? { feedSecret: { stringValue: SECRET } } : { name: { stringValue: 'x' } };
    return { ok: true, status: 200, json: async () => ({ fields }) };
  };
  try {
    assert.equal(await fetchUserFeedSecret(TOKEN, UID), SECRET);
    assert.ok(seen!.url.endsWith(`/documents/users/${UID}`));
    assert.equal(seen!.auth, `Bearer ${TOKEN}`);
    mode = '404';
    assert.equal(await fetchUserFeedSecret(TOKEN, UID), null);
    mode = 'nofield';
    assert.equal(await fetchUserFeedSecret(TOKEN, UID), null);
    mode = '500';
    await assert.rejects(fetchUserFeedSecret(TOKEN, UID), /Firestore 500/);
  } finally {
    (globalThis as any).fetch = realFetch;
  }
});
