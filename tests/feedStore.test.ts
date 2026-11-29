import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import crypto from 'crypto';
import path from 'path';
import { DATA_DIR, installBackupLectureWithoutAudio, readLectureState, type LectureState } from '../server/lecture.ts';
import {
  FEED_BACKUP_RECHECK_MS,
  FeedBackupUnavailableError,
  feedForSecret,
  loadFeedForRoute,
  loadFeedForSecret,
  resetFeedBackupCheckCache,
  writeFeedSync,
} from '../server/feed.ts';
import {
  FEED_FETCH_TIMEOUT_MS,
  feedDocId,
  saveFeedBackup,
  deleteFeedBackup,
  loadFeedBackup,
  decryptFeed,
  saveLectureBackup,
  loadLectureBackup,
  decryptLectureBackup,
  acquireLectureGenLease,
  releaseLectureGenLease,
  renewLectureGenLease,
  createFeedGenRemote,
  encryptFeed,
  encryptLectureBackup,
  feedCipherKey,
  legacyFeedCipherKey,
  backupAndRetirePrevious,
} from '../server/feedStore.ts';
import { decryptLectureAudio, encryptLectureAudio } from '../server/lectureAudioBackup.ts';
import { decryptSegment, encryptSegment } from '../server/lectureSegStore.ts';
import { isSupersededByLocalFeed } from '../server/feed.ts';
import { ensureUserGeminiKey, getUserSuppliedKey } from '../server/userKey.ts';
import { verifyFirebaseIdToken } from '../server/auth.ts';

const FEED_FILE = path.join(DATA_DIR, 'feed.json');

/** Stand-in for the Firestore REST API: PATCH/GET/DELETE on feeds/{id} and feeds/{id}/days/{date}. */
function fakeFirestore() {
  const docs: Record<string, any> = {};
  const headersByKey: Record<string, any> = {};
  const fetchFn = async (url: string, init: any = {}) => {
    // The days-doc PATCH is conditional (?currentDocument.*), the fake keys docs by path only.
    const id = String(url).split('/feeds/')[1].split('?')[0];
    const method = init.method || 'GET';
    if (method === 'PATCH') {
      docs[id] = JSON.parse(init.body);
      headersByKey[id] = init.headers || {};
      return { ok: true, status: 200 };
    }
    if (method === 'DELETE') { delete docs[id]; return { ok: true, status: 200 }; }
    if (!docs[id]) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => docs[id] };
  };
  return { docs, headersByKey, fetchFn };
}

test('feed backup: a fresh server restores the feed state and the user key; a wrong or rotated secret gets nothing', async () => {
  const saved = fs.existsSync(FEED_FILE) ? fs.readFileSync(FEED_FILE) : null;
  const realFetch = globalThis.fetch;
  const { docs, fetchFn } = fakeFirestore();
  (globalThis as any).fetch = fetchFn;
  try {
    const secret = 'a'.repeat(48);
    const state = {
      uid: 'u1', secret, quizCount: 2,
      newMistakes: [{ id: 'm1', myPhrase: 'x', naturalPhrase: 'y', reason: 'z' }],
      reviewMistakes: [], syncedAt: new Date().toISOString(),
    };
    await saveFeedBackup('token', { state, apiKey: 'AIzaTestKey123' });

    // Only uid/iv/data/updatedAt are stored; mistakes and the key stay encrypted.
    const doc = Object.values(docs)[0];
    assert.deepEqual(Object.keys(doc.fields).sort(), ['data', 'iv', 'uid', 'updatedAt']);
    assert.ok(!JSON.stringify(doc).includes('AIzaTestKey123'));
    assert.ok(!JSON.stringify(doc).includes('naturalPhrase'));
    assert.throws(() => decryptFeed('b'.repeat(48), doc.fields.iv.stringValue, doc.fields.data.stringValue));

    // Fresh server: empty .data/, no key in memory.
    fs.rmSync(FEED_FILE, { force: true });
    const restored = await loadFeedForSecret(secret);
    assert.equal(restored?.newMistakes[0].id, 'm1');
    assert.equal(getUserSuppliedKey(), 'AIzaTestKey123');

    fs.rmSync(FEED_FILE, { force: true });
    assert.equal(await loadFeedForSecret('b'.repeat(48)), null);

    await deleteFeedBackup('token', secret);
    assert.equal(await loadFeedForSecret(secret), null);
  } finally {
    (globalThis as any).fetch = realFetch;
    if (saved) fs.writeFileSync(FEED_FILE, saved);
    else fs.rmSync(FEED_FILE, { force: true });
  }
});

test('lecture backup: only iv/data/updatedAt without auth header, fails wrong secret, rejects copied yesterday doc, ignores non-ready', async () => {
  const realFetch = globalThis.fetch;
  const { docs, headersByKey, fetchFn } = fakeFirestore();
  (globalThis as any).fetch = fetchFn;
  try {
    const secret = 'c'.repeat(48);
    const date = '2026-11-22';
    const now = new Date().toISOString();
    const readyState: LectureState = {
      uid: `u_feed_${process.pid}`,
      date,
      status: 'ready',
      title: '비밀 아침 강의 제목',
      script: [
        {
          mistakeId: 'm1',
          kind: 'new',
          myPhrase: 'I go yesterday',
          naturalPhrase: 'I went yesterday',
          explanation: '시제',
          dialogue: [{ speaker: 'Coach', line: 'Try again' }],
          meaningKo: '어제 갔다',
          answerEnglish: 'I went yesterday',
        },
      ],
      coachNote: '화이팅',
      itemCount: 1,
      newMistakeIds: ['m1'],
      reviewMistakeIds: [],
      ttsEngine: 'gemini',
      audioFile: `${date}.wav`,
      createdAt: now,
      updatedAt: now,
    };

    // Non-ready or empty script must not write
    await saveLectureBackup(secret, { ...readyState, status: 'generating' });
    await saveLectureBackup(secret, { ...readyState, script: [] });
    assert.equal(Object.keys(docs).length, 0);

    await saveLectureBackup(secret, readyState);
    const keys = Object.keys(docs);
    assert.equal(keys.length, 1);
    const docKey = keys[0];
    assert.ok(docKey.endsWith(`/days/${date}`));
    // No Authorization header
    assert.equal(headersByKey[docKey]?.Authorization, undefined);
    // Only iv, data, updatedAt
    const doc = docs[docKey];
    assert.deepEqual(Object.keys(doc.fields).sort(), ['data', 'iv', 'updatedAt']);
    // No plaintext title/script/key/uid
    const raw = JSON.stringify(doc);
    assert.ok(!raw.includes('비밀 아침 강의 제목'));
    assert.ok(!raw.includes('I went yesterday'));
    assert.ok(!raw.includes(secret));
    assert.ok(!raw.includes(readyState.uid));

    // Wrong secret fails decryption
    assert.throws(() =>
      decryptLectureBackup('d'.repeat(48), doc.fields.iv.stringValue, doc.fields.data.stringValue)
    );

    // Valid load returns ready state without audioFile
    const loaded = await loadLectureBackup(secret, date);
    assert.equal(loaded?.title, '비밀 아침 강의 제목');
    assert.equal(loaded?.script?.length, 1);
    assert.equal(loaded?.audioFile, undefined);

    // Copying yesterday's document into today's path must be rejected (null)
    const yesterday = '2026-11-21';
    await saveLectureBackup(secret, { ...readyState, date: yesterday });
    const yKey = Object.keys(docs).find((k) => k.endsWith(`/days/${yesterday}`))!;
    const tomorrow = '2026-11-23';
    const tKey = yKey.replace(`/days/${yesterday}`, `/days/${tomorrow}`);
    docs[tKey] = docs[yKey];
    assert.equal(await loadLectureBackup(secret, tomorrow), null);
  } finally {
    (globalThis as any).fetch = realFetch;
  }
});

async function withFeedTestEnv(fn: () => Promise<void>): Promise<void> {
  const saved = fs.existsSync(FEED_FILE) ? fs.readFileSync(FEED_FILE) : null;
  const realFetch = globalThis.fetch;
  resetFeedBackupCheckCache();
  try {
    await fn();
  } finally {
    resetFeedBackupCheckCache();
    (globalThis as any).fetch = realFetch;
    if (saved) fs.writeFileSync(FEED_FILE, saved);
    else fs.rmSync(FEED_FILE, { force: true });
  }
}

test('loadFeedForSecret: stale local feed.json older than backup returns backup state and rewrites local file', async () => {
  await withFeedTestEnv(async () => {
    const { fetchFn } = fakeFirestore();
    (globalThis as any).fetch = fetchFn;
    const secret = 'e'.repeat(48);
    const localState = {
      uid: 'u1', secret, quizCount: 2,
      newMistakes: [{ id: 'old1', myPhrase: 'a', naturalPhrase: 'b', reason: 'c' }],
      reviewMistakes: [], syncedAt: '2026-11-24T03:03:19.000Z',
    };
    const backupState = {
      uid: 'u1', secret, quizCount: 2,
      newMistakes: [{ id: 'new1', myPhrase: 'a2', naturalPhrase: 'b2', reason: 'c2' }],
      reviewMistakes: [], syncedAt: '2026-11-24T08:11:17.000Z',
    };
    writeFeedSync(localState);
    await saveFeedBackup('token', { state: backupState });

    const loaded = await loadFeedForSecret(secret, { now: 1_000_000 });
    assert.equal(loaded?.syncedAt, '2026-11-24T08:11:17.000Z');
    assert.equal(loaded?.newMistakes[0].id, 'new1');
    assert.equal(feedForSecret(secret)?.newMistakes[0].id, 'new1');
  });
});

test('loadFeedForSecret: local feed.json newer than backup keeps local', async () => {
  await withFeedTestEnv(async () => {
    const { fetchFn } = fakeFirestore();
    (globalThis as any).fetch = fetchFn;
    const secret = 'f'.repeat(48);
    const localState = {
      uid: 'u1', secret, quizCount: 2,
      newMistakes: [{ id: 'localNew', myPhrase: 'a', naturalPhrase: 'b', reason: 'c' }],
      reviewMistakes: [], syncedAt: '2026-11-24T09:00:00.000Z',
    };
    const backupState = {
      uid: 'u1', secret, quizCount: 2,
      newMistakes: [{ id: 'backupOld', myPhrase: 'a2', naturalPhrase: 'b2', reason: 'c2' }],
      reviewMistakes: [], syncedAt: '2026-11-24T08:11:17.000Z',
    };
    writeFeedSync(localState);
    await saveFeedBackup('token', { state: backupState });

    const loaded = await loadFeedForSecret(secret, { now: 1_000_000 });
    assert.equal(loaded?.syncedAt, '2026-11-24T09:00:00.000Z');
    assert.equal(loaded?.newMistakes[0].id, 'localNew');
    assert.equal(feedForSecret(secret)?.newMistakes[0].id, 'localNew');
  });
});

test('loadFeedForSecret: second call within 5 min does not fetch backup again', async () => {
  await withFeedTestEnv(async () => {
    const { fetchFn } = fakeFirestore();
    let getCount = 0;
    (globalThis as any).fetch = async (url: string, init: any = {}) => {
      if (!init.method || init.method === 'GET') getCount++;
      return fetchFn(url, init);
    };
    const secret = 'g'.repeat(48);
    const localState = {
      uid: 'u1', secret, quizCount: 2,
      newMistakes: [{ id: 'local1', myPhrase: 'a', naturalPhrase: 'b', reason: 'c' }],
      reviewMistakes: [], syncedAt: '2026-11-24T03:03:19.000Z',
    };
    writeFeedSync(localState);
    await saveFeedBackup('token', { state: localState });

    const t0 = 1_000_000;
    await loadFeedForSecret(secret, { now: t0 });
    assert.equal(getCount, 1);

    // Update backup after first check; a call within 5 min skips fetching and keeps local.
    const newerBackup = {
      ...localState,
      newMistakes: [{ id: 'backup2', myPhrase: 'a2', naturalPhrase: 'b2', reason: 'c2' }],
      syncedAt: '2026-11-24T08:11:17.000Z',
    };
    await saveFeedBackup('token', { state: newerBackup });

    const withinWindow = await loadFeedForSecret(secret, { now: t0 + FEED_BACKUP_RECHECK_MS - 1 });
    assert.equal(getCount, 1);
    assert.equal(withinWindow?.newMistakes[0].id, 'local1');

    // Once 5 min have elapsed, re-check fetches and adopts the newer backup.
    const afterWindow = await loadFeedForSecret(secret, { now: t0 + FEED_BACKUP_RECHECK_MS });
    assert.equal(getCount, 2);
    assert.equal(afterWindow?.newMistakes[0].id, 'backup2');
  });
});

test('loadFeedForSecret: backup read failure returns local', async () => {
  await withFeedTestEnv(async () => {
    (globalThis as any).fetch = async () => ({ ok: false, status: 500 });
    const secret = 'h'.repeat(48);
    const localState = {
      uid: 'u1', secret, quizCount: 2,
      newMistakes: [{ id: 'local1', myPhrase: 'a', naturalPhrase: 'b', reason: 'c' }],
      reviewMistakes: [], syncedAt: '2026-11-24T03:03:19.000Z',
    };
    writeFeedSync(localState);

    const loaded = await loadFeedForSecret(secret, { now: 1_000_000 });
    assert.equal(loaded?.syncedAt, '2026-11-24T03:03:19.000Z');
    assert.equal(loaded?.newMistakes[0].id, 'local1');
  });
});

test('loadFeedForSecret: restores apiKey via injected setUserKey only when uid matches local', async () => {
  await withFeedTestEnv(async () => {
    const secret = 'i'.repeat(48);
    const localState = {
      uid: 'u1', secret, quizCount: 2,
      newMistakes: [{ id: 'local1', myPhrase: 'a', naturalPhrase: 'b', reason: 'c' }],
      reviewMistakes: [], syncedAt: '2026-11-24T03:03:19.000Z',
    };
    writeFeedSync(localState);

    const keyCalls: Array<[string, string]> = [];
    const setUserKey = (uid: string, key: string) => { keyCalls.push([uid, key]); };

    await loadFeedForSecret(secret, {
      now: 1_000_000,
      setUserKey,
      loadBackup: async () => ({ state: { ...localState, uid: 'u2' }, apiKey: 'AIzaMismatchKey' }),
    });
    assert.deepEqual(keyCalls, []);

    resetFeedBackupCheckCache();
    await loadFeedForSecret(secret, {
      now: 1_000_000,
      setUserKey,
      loadBackup: async () => ({ state: { ...localState }, apiKey: 'AIzaRestoredKey' }),
    });
    assert.deepEqual(keyCalls, [['u1', 'AIzaRestoredKey']]);
  });
});

test('loadFeedForSecret: concurrent newer local sync during backup fetch is preserved and not overwritten', async () => {
  await withFeedTestEnv(async () => {
    const secret = 'j'.repeat(48);
    const staleLocal = {
      uid: 'u1', secret, quizCount: 2,
      newMistakes: [{ id: 'stale1', myPhrase: 'a', naturalPhrase: 'b', reason: 'c' }],
      reviewMistakes: [], syncedAt: '2026-11-24T03:03:19.000Z',
    };
    const backupState = {
      uid: 'u1', secret, quizCount: 2,
      newMistakes: [{ id: 'backup1', myPhrase: 'a2', naturalPhrase: 'b2', reason: 'c2' }],
      reviewMistakes: [], syncedAt: '2026-11-24T08:11:17.000Z',
    };
    const concurrentNewerLocal = {
      uid: 'u1', secret, quizCount: 2,
      newMistakes: [{ id: 'concurrent1', myPhrase: 'a3', naturalPhrase: 'b3', reason: 'c3' }],
      reviewMistakes: [], syncedAt: '2026-11-24T09:00:00.000Z',
    };
    writeFeedSync(staleLocal);

    const loaded = await loadFeedForSecret(secret, {
      now: 1_000_000,
      loadBackup: async () => {
        writeFeedSync(concurrentNewerLocal);
        return { state: backupState };
      },
    });
    assert.equal(loaded?.syncedAt, '2026-11-24T09:00:00.000Z');
    assert.equal(loaded?.newMistakes[0].id, 'concurrent1');
    assert.equal(feedForSecret(secret)?.syncedAt, '2026-11-24T09:00:00.000Z');
    assert.equal(feedForSecret(secret)?.newMistakes[0].id, 'concurrent1');
  });
});

/** CAS-aware Firestore REST fake for feeds/{id}/days/{date}. */
function fakeCasFirestore() {
  let seq = 0;
  const docs: Record<string, { fields: any; updateTime: string }> = {};
  const fetchFn = async (url: string, init: any = {}) => {
    const rawUrl = String(url);
    const [pathPart, queryPart = ''] = rawUrl.split('?');
    const id = pathPart.split('/feeds/')[1];
    const method = init.method || 'GET';
    if (method === 'GET') {
      if (!docs[id]) return { ok: false, status: 404 };
      return {
        ok: true,
        status: 200,
        json: async () => ({ ...docs[id] }),
      };
    }
    if (method === 'PATCH') {
      const params = new URLSearchParams(queryPart);
      if (params.has('currentDocument.exists')) {
        const wantExists = params.get('currentDocument.exists') === 'true';
        const actuallyExists = Boolean(docs[id]);
        if (wantExists !== actuallyExists) {
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } }),
          };
        }
      } else if (params.has('currentDocument.updateTime')) {
        const wantTime = params.get('currentDocument.updateTime');
        if (!docs[id] || docs[id].updateTime !== wantTime) {
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } }),
          };
        }
      }
      seq += 1;
      const body = JSON.parse(init.body);
      docs[id] = {
        fields: body.fields,
        updateTime: `2026-11-25T00:00:${String(seq).padStart(2, '0')}.000Z`,
      };
      return { ok: true, status: 200 };
    }
    return { ok: false, status: 404 };
  };
  return { docs, fetchFn };
}

function sampleReadyLectureForCas(uid: string, date: string): LectureState {
  const now = '2026-11-25T00:00:00.000Z';
  return {
    uid,
    date,
    status: 'ready',
    title: '기존 준비된 강의',
    script: [
      {
        mistakeId: 'm1',
        kind: 'new',
        myPhrase: 'I go',
        naturalPhrase: 'I went',
        explanation: '과거 시제',
        dialogue: [{ speaker: 'Coach', line: 'I went.' }],
        meaningKo: '갔다',
        answerEnglish: 'I went',
      },
    ],
    coachNote: '첫 문장. 둘째 문장.',
    itemCount: 1,
    newMistakeIds: ['m1'],
    reviewMistakeIds: [],
    ttsEngine: 'gemini',
    createdAt: now,
    updatedAt: now,
  };
}

test('gen lease: concurrent acquire of two owners lets one succeed and preserves existing ready backup', async () => {
  const realFetch = globalThis.fetch;
  const { docs, fetchFn } = fakeCasFirestore();
  (globalThis as any).fetch = fetchFn;
  try {
    const secret = 'k'.repeat(48);
    const date = '2026-11-25';
    const ready = sampleReadyLectureForCas(`u_cas_${process.pid}`, date);
    await saveLectureBackup(secret, ready);

    const now = Date.parse('2026-11-25T01:00:00.000Z');
    const [a, b] = await Promise.all([
      acquireLectureGenLease(secret, date, {
        owner: 'owner-A',
        token: 'tok-A',
        kind: 'rebuild',
        ttlMs: 60_000,
        cap: 2,
        now,
        ignoreCooldown: false,
      }),
      acquireLectureGenLease(secret, date, {
        owner: 'owner-B',
        token: 'tok-B',
        kind: 'rebuild',
        ttlMs: 60_000,
        cap: 2,
        now,
        ignoreCooldown: false,
      }),
    ]);

    const oks = [a, b].filter((r) => r.ok === true);
    const skips = [a, b].filter((r) => r.ok === false);
    assert.equal(oks.length, 1);
    assert.equal(skips.length, 1);
    if (skips[0].ok === false) {
      assert.equal(skips[0].skip.reason, 'lease');
    }

    const doc = Object.values(docs)[0];
    assert.deepEqual(Object.keys(doc.fields).sort(), ['data', 'iv', 'updatedAt']);
    const dec = decryptLectureBackup(secret, doc.fields.iv.stringValue, doc.fields.data.stringValue) as any;
    assert.equal(dec.title, '기존 준비된 강의');
    assert.equal(dec.script.length, 1);
    // A rebuild reuses the saved script: it takes the lease and counts as a rebuild, not a new generation.
    assert.equal(dec.genControl.genCount ?? 0, 0);
    assert.equal(dec.genControl.rebuildCount, 1);
  } finally {
    (globalThis as any).fetch = realFetch;
  }
});

test('gen lease renew: refreshes beatAt on our lease, reports lost for another token, never re-creates a missing lease', async () => {
  const realFetch = globalThis.fetch;
  const { docs, fetchFn } = fakeCasFirestore();
  (globalThis as any).fetch = fetchFn;
  try {
    const secret = 'r'.repeat(48);
    const date = '2026-11-25';
    const t0 = Date.parse('2026-11-25T01:00:00.000Z');
    const readGc = () => {
      const doc = Object.values(docs)[0];
      return (decryptLectureBackup(secret, doc.fields.iv.stringValue, doc.fields.data.stringValue) as any).genControl;
    };
    const rq = (token: string, now: number) => ({ owner: 'owner-1', token, kind: 'job' as const, until: new Date(t0 + 60_000).toISOString(), now });

    // no doc yet: nothing to renew, nothing written
    assert.equal(await renewLectureGenLease(secret, date, rq('tok-1', t0)), 'ok');
    assert.equal(Object.keys(docs).length, 0);

    await acquireLectureGenLease(secret, date, {
      owner: 'owner-1', token: 'tok-1', kind: 'job', ttlMs: 60_000, cap: 2, now: t0, ignoreCooldown: false,
    });
    assert.equal(readGc().lease.beatAt, new Date(t0).toISOString());
    assert.equal(await renewLectureGenLease(secret, date, rq('tok-1', t0 + 30_000)), 'ok');
    assert.equal(readGc().lease.beatAt, new Date(t0 + 30_000).toISOString());
    assert.equal(readGc().lease.until, new Date(t0 + 60_000).toISOString(), 'TTL is not extended');

    // another token holds the lease: fenced
    assert.equal(await renewLectureGenLease(secret, date, rq('tok-other', t0 + 40_000)), 'lost');
    assert.equal(readGc().lease.token, 'tok-1');

    // released lease is not brought back by a late heartbeat
    await releaseLectureGenLease(secret, date, { token: 'tok-1', refund: false, success: true });
    assert.equal(readGc().lease, undefined);
    assert.equal(await renewLectureGenLease(secret, date, rq('tok-1', t0 + 50_000)), 'ok');
    assert.equal(readGc().lease, undefined);
    // …but a slot that holds the remote lease learns the day was finished by someone else
    assert.equal(await renewLectureGenLease(secret, date, { ...rq('tok-1', t0 + 60_000), expectLease: true }), 'lost');
    assert.equal(readGc().lease, undefined);
  } finally {
    (globalThis as any).fetch = realFetch;
  }
});

test('ready backup write preserves cached genControl and loadLectureBackup never exposes genControl', async () => {
  const realFetch = globalThis.fetch;
  const { docs, fetchFn } = fakeCasFirestore();
  (globalThis as any).fetch = fetchFn;
  try {
    const secret = 'l'.repeat(48);
    const date = '2026-11-25';
    const now = Date.parse('2026-11-25T01:00:00.000Z');
    const acq = await acquireLectureGenLease(secret, date, {
      owner: 'owner-cache',
      token: 'tok-cache',
      kind: 'job',
      ttlMs: 60_000,
      cap: 2,
      now,
      ignoreCooldown: false,
    });
    assert.equal(acq.ok, true);

    const ready = sampleReadyLectureForCas(`u_cache_${process.pid}`, date);
    await saveLectureBackup(secret, ready);

    const doc = Object.values(docs)[0];
    const dec = decryptLectureBackup(secret, doc.fields.iv.stringValue, doc.fields.data.stringValue) as any;
    assert.equal(dec.title, '기존 준비된 강의');
    assert.equal(dec.genControl.genCount, 1);
    assert.equal(dec.genControl.lease.token, 'tok-cache');

    const loaded = await loadLectureBackup(secret, date);
    assert.ok(loaded);
    assert.equal('genControl' in loaded, false);
  } finally {
    (globalThis as any).fetch = realFetch;
  }
});

test('gen lease release keeps lease on token mismatch, takes over expired foreign lease, and treats undecryptable doc as unavailable', async () => {
  const realFetch = globalThis.fetch;
  const { docs, fetchFn } = fakeCasFirestore();
  (globalThis as any).fetch = fetchFn;
  try {
    const secret = 'm'.repeat(48);
    const date = '2026-11-25';
    const t0 = Date.parse('2026-11-25T01:00:00.000Z');
    await acquireLectureGenLease(secret, date, {
      owner: 'owner-1',
      token: 'tok-1',
      kind: 'job',
      ttlMs: 60_000,
      cap: 2,
      now: t0,
      ignoreCooldown: false,
    });

    // Release with wrong token (fenced) -> lease remains and the refund applies, but the stale
    // holder's cooldown must not poison the live holder's state
    const cdIso = new Date(t0 + 1800_000).toISOString();
    await releaseLectureGenLease(secret, date, {
      token: 'tok-wrong',
      refund: true,
      success: false,
      cooldownUntil: cdIso,
      cooldownCode: 'QUOTA',
    });
    const doc = Object.values(docs)[0];
    const dec = decryptLectureBackup(secret, doc.fields.iv.stringValue, doc.fields.data.stringValue) as any;
    assert.equal(dec.genControl.genCount, 0);
    assert.equal(dec.genControl.lease.token, 'tok-1');
    assert.equal(dec.genControl.cooldownUntil, undefined);

    // Expired foreign lease (now = t0 + 120s > t0 + 60s) can be taken over (with ignoreCooldown)
    const takeover = await acquireLectureGenLease(secret, date, {
      owner: 'owner-2',
      token: 'tok-2',
      kind: 'job',
      ttlMs: 60_000,
      cap: 2,
      now: t0 + 120_000,
      ignoreCooldown: true,
    });
    assert.equal(takeover.ok, true);
    if (takeover.ok) {
      assert.equal(takeover.gc.lease?.owner, 'owner-2');
      assert.equal(takeover.gc.lease?.token, 'tok-2');
    }

    // Undecryptable doc -> unavailable and NOT overwritten
    const badSecret = 'n'.repeat(48);
    const badKey = `${feedDocId(badSecret)}/days/${date}`;
    docs[badKey] = {
      updateTime: '2026-11-25T00:00:99.000Z',
      fields: {
        iv: { stringValue: Buffer.from('123456789012').toString('base64') },
        data: { stringValue: Buffer.from('corrupt-ciphertext-payload').toString('base64') },
        updatedAt: { stringValue: '2026-11-25T00:00:00.000Z' },
      },
    };
    const beforeSnapshot = JSON.stringify(docs[badKey]);
    const resBad = await acquireLectureGenLease(badSecret, date, {
      owner: 'owner-x',
      token: 'tok-x',
      kind: 'job',
      ttlMs: 60_000,
      cap: 2,
      now: t0,
      ignoreCooldown: false,
    });
    assert.deepEqual(resBad, { ok: 'unavailable' });
    assert.equal(JSON.stringify(docs[badKey]), beforeSnapshot);

    // LECTURE_GEN_LEASE=off disables remote
    const prevLeaseEnv = process.env.LECTURE_GEN_LEASE;
    process.env.LECTURE_GEN_LEASE = 'off';
    assert.equal(createFeedGenRemote(secret), null);
    if (prevLeaseEnv === undefined) delete process.env.LECTURE_GEN_LEASE;
    else process.env.LECTURE_GEN_LEASE = prevLeaseEnv;
  } finally {
    (globalThis as any).fetch = realFetch;
  }
});

test('loadFeedForSecret & loadFeedForRoute: backup error throws FeedBackupUnavailableError (503), missing returns null (404)', async () => {
  await withFeedTestEnv(async () => {
    fs.rmSync(FEED_FILE, { force: true });
    const secret = 'p'.repeat(48);

    // 1. Local missing + backup throws -> FeedBackupUnavailableError (and no secret in warn log)
    const origWarn = console.warn;
    const warns: string[] = [];
    console.warn = (...args: any[]) => {
      warns.push(args.map((a) => String(a)).join(' '));
    };
    try {
      await assert.rejects(
        () =>
          loadFeedForSecret(secret, {
            loadBackup: async () => {
              throw new Error(`Firestore 503 for ${secret}`);
            },
          }),
        (err: any) => err instanceof FeedBackupUnavailableError && err.name === 'FeedBackupUnavailableError'
      );
      assert.ok(warns.some((w) => w.includes('Error')));
      assert.equal(warns.some((w) => w.includes(secret)), false);
    } finally {
      console.warn = origWarn;
    }

    // 2. Local missing + backup null -> null
    const notFound = await loadFeedForSecret(secret, { loadBackup: async () => null });
    assert.equal(notFound, null);

    // 3. Route helper: 503 + Retry-After: 30 + Cache-Control: no-store + BACKUP_UNAVAILABLE
    const makeRes = () => {
      const headers: Record<string, string> = {};
      let statusCode: number | null = null;
      let jsonBody: unknown = undefined;
      let sendBody: unknown = undefined;
      const res = {
        set(k: string, v: string) {
          headers[k.toLowerCase()] = v;
          return this;
        },
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: unknown) {
          jsonBody = body;
          return this;
        },
        send(body: unknown) {
          sendBody = body;
          return this;
        },
      };
      return { res, getResult: () => ({ headers, statusCode, jsonBody, sendBody }) };
    };

    const r503 = makeRes();
    const out503 = await loadFeedForRoute(secret, r503.res, {
      loadBackup: async () => {
        throw new Error('network down');
      },
    });
    assert.equal(out503, null);
    assert.equal(r503.getResult().statusCode, 503);
    assert.equal(r503.getResult().headers['retry-after'], '30');
    assert.equal(r503.getResult().headers['cache-control'], 'no-store');
    assert.deepEqual(r503.getResult().jsonBody, { error: 'BACKUP_UNAVAILABLE' });

    // 4. Route helper: missing -> 404 Not found
    const r404 = makeRes();
    const out404 = await loadFeedForRoute(secret, r404.res, { loadBackup: async () => null });
    assert.equal(out404, null);
    assert.equal(r404.getResult().statusCode, 404);
    assert.equal(r404.getResult().sendBody, 'Not found');

    // 5. Route helper: success -> returns state without writing response
    const validState = {
      uid: 'u_route',
      secret,
      quizCount: 1,
      newMistakes: [],
      reviewMistakes: [],
      syncedAt: '2026-11-29T00:00:00.000Z',
    };
    const rOk = makeRes();
    const outOk = await loadFeedForRoute(secret, rOk.res, {
      loadFeed: async () => validState,
    });
    assert.deepEqual(outOk, validState);
    assert.equal(rOk.getResult().statusCode, null);
  });
});

test('atomic writes: writeFeedSync and writeLectureState leave no tmp files, keep mode 0o600, and clean tmp on renameSync failure', () => {
  const uid = `test_atomic_${process.pid}`;
  const date = '2026-11-29';
  const lectureDir = path.join(DATA_DIR, 'lectures', uid);
  const savedFeed = fs.existsSync(FEED_FILE) ? fs.readFileSync(FEED_FILE) : null;
  const origRename = fs.renameSync;

  try {
    // 1. writeFeedSync atomic + mode 0o600
    const secret = 'q'.repeat(48);
    const st1 = {
      uid,
      secret,
      quizCount: 3,
      newMistakes: [],
      reviewMistakes: [],
      syncedAt: '2026-11-29T01:00:00.000Z',
    };
    writeFeedSync(st1);
    assert.equal(fs.statSync(FEED_FILE).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(FEED_FILE, 'utf-8')), st1);
    assert.deepEqual(
      fs.readdirSync(DATA_DIR).filter((f) => f.startsWith('feed.json.') && f.endsWith('.tmp')),
      []
    );

    // 2. writeFeedSync renameSync failure cleans tmp and preserves original feed.json
    (fs as any).renameSync = () => {
      throw new Error('simulated EIO on rename');
    };
    assert.throws(
      () => writeFeedSync({ ...st1, quizCount: 99 }),
      /simulated EIO/
    );
    (fs as any).renameSync = origRename;
    assert.equal(JSON.parse(fs.readFileSync(FEED_FILE, 'utf-8')).quizCount, 3);
    assert.deepEqual(
      fs.readdirSync(DATA_DIR).filter((f) => f.startsWith('feed.json.') && f.endsWith('.tmp')),
      []
    );

    // 3. writeLectureState atomic via installBackupLectureWithoutAudio
    const baseLecture: LectureState = {
      uid,
      date,
      status: 'ready',
      title: '원자 쓰기 테스트',
      script: [
        {
          mistakeId: 'm1',
          kind: 'new',
          myPhrase: 'a',
          naturalPhrase: 'b',
          explanation: 'c',
          dialogue: [],
          meaningKo: 'd',
          answerEnglish: 'b',
        },
      ],
      newMistakeIds: ['m1'],
      reviewMistakeIds: [],
      ttsEngine: 'gemini',
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:00:00.000Z',
    };
    const installed = installBackupLectureWithoutAudio(uid, date, baseLecture, { origin: 'backup' });
    assert.ok(installed);
    assert.equal(readLectureState(uid, date)?.title, '원자 쓰기 테스트');
    assert.deepEqual(
      fs.readdirSync(lectureDir).filter((f) => f.endsWith('.tmp')),
      []
    );

    // 4. writeLectureState renameSync failure cleans tmp and preserves existing lecture JSON
    (fs as any).renameSync = () => {
      throw new Error('simulated lecture rename EIO');
    };
    assert.throws(
      () =>
        installBackupLectureWithoutAudio(
          uid,
          date,
          { ...baseLecture, title: '깨질 뻔한 제목' },
          { origin: 'local' }
        ),
      /simulated lecture rename EIO/
    );
    (fs as any).renameSync = origRename;
    assert.equal(readLectureState(uid, date)?.title, '원자 쓰기 테스트');
    assert.deepEqual(
      fs.readdirSync(lectureDir).filter((f) => f.endsWith('.tmp')),
      []
    );
  } finally {
    (fs as any).renameSync = origRename;
    if (savedFeed) fs.writeFileSync(FEED_FILE, savedFeed, { mode: 0o600 });
    else fs.rmSync(FEED_FILE, { force: true });
    fs.rmSync(lectureDir, { recursive: true, force: true });
  }
});

test('fetch timeouts: AbortSignal is passed by feedStore, userKey, and auth fetches', async () => {
  assert.equal(FEED_FETCH_TIMEOUT_MS, 5000);
  const realFetch = globalThis.fetch;
  const seenSignals: Array<{ label: string; hasSignal: boolean }> = [];
  let currentLabel = '';

  (globalThis as any).fetch = async (_url: string, init: any = {}) => {
    seenSignals.push({
      label: currentLabel,
      hasSignal: init?.signal instanceof AbortSignal,
    });
    if (currentLabel === 'auth.getKeys' || currentLabel === 'userKey.fetchKey') {
      throw new Error('mock abort/network check');
    }
    return { ok: true, status: 404 };
  };

  try {
    const secret = 't'.repeat(48);
    const state = {
      uid: 'u_timeout',
      secret,
      quizCount: 1,
      newMistakes: [],
      reviewMistakes: [],
      syncedAt: '2026-11-29T00:00:00.000Z',
    };

    currentLabel = 'saveFeedBackup';
    await saveFeedBackup('tok', { state }).catch(() => {});

    currentLabel = 'deleteFeedBackup';
    await deleteFeedBackup('tok', secret);

    currentLabel = 'loadLectureBackup';
    await loadLectureBackup(secret, '2026-11-29');

    currentLabel = 'loadFeedBackup';
    await loadFeedBackup(secret);

    currentLabel = 'userKey.fetchKey';
    await ensureUserGeminiKey('tok', 'uid_timeout_test', true);

    currentLabel = 'auth.getKeys';
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const fakeJwt = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({ sub: 'u1' })}.sig`;
    await assert.rejects(() => verifyFirebaseIdToken(fakeJwt), /mock abort/);

    assert.deepEqual(seenSignals, [
      { label: 'saveFeedBackup', hasSignal: true },
      { label: 'deleteFeedBackup', hasSignal: true },
      { label: 'loadLectureBackup', hasSignal: true },
      { label: 'loadFeedBackup', hasSignal: true },
      { label: 'userKey.fetchKey', hasSignal: true },
      { label: 'auth.getKeys', hasSignal: true },
    ]);
  } finally {
    (globalThis as any).fetch = realFetch;
  }
});

// ---- PR-09: FEED_BACKUP_PEPPER (CL-12) --------------------------------------------------------------------

/** Runs fn with FEED_BACKUP_PEPPER set (or unset when undefined), restoring the previous value afterwards. */
async function withPepper<T>(pepper: string | undefined, fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env.FEED_BACKUP_PEPPER;
  if (pepper === undefined) delete process.env.FEED_BACKUP_PEPPER;
  else process.env.FEED_BACKUP_PEPPER = pepper;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.FEED_BACKUP_PEPPER;
    else process.env.FEED_BACKUP_PEPPER = prev;
  }
}

const pepperBackup = (secret: string) => ({
  state: {
    uid: 'u1', secret, quizCount: 1,
    newMistakes: [], reviewMistakes: [], syncedAt: new Date().toISOString(),
  },
  apiKey: 'AIzaPepperTestKey',
});

test('pepper: unset keeps the legacy key; set mixes the pepper into the key (legacy formula intact)', async () => {
  const secret = 'p'.repeat(48);
  await withPepper(undefined, () => {
    assert.ok(feedCipherKey(secret).equals(legacyFeedCipherKey(secret)));
  });
  await withPepper('', () => {
    assert.ok(feedCipherKey(secret).equals(legacyFeedCipherKey(secret)), 'an empty pepper counts as unset');
  });
  await withPepper('pepper-one', () => {
    assert.ok(!feedCipherKey(secret).equals(legacyFeedCipherKey(secret)));
    const expected = crypto.createHash('sha256').update(`aicall-feed-key:${secret}:pepper-one`, 'utf8').digest();
    assert.ok(feedCipherKey(secret).equals(expected));
  });
  await withPepper('pepper-two', () => {
    assert.ok(!feedCipherKey(secret).equals(crypto.createHash('sha256').update(`aicall-feed-key:${secret}:pepper-one`, 'utf8').digest()));
  });
});

test('pepper: round trip with and without a pepper; a pepper ciphertext does not open without it or with another one', async () => {
  const secret = 'q'.repeat(48);
  const plainEnc = await withPepper(undefined, () => encryptFeed(secret, pepperBackup(secret)));
  await withPepper(undefined, () => {
    assert.equal(decryptFeed(secret, plainEnc.iv, plainEnc.data).apiKey, 'AIzaPepperTestKey');
  });
  const pepperEnc = await withPepper('pepper-one', () => encryptFeed(secret, pepperBackup(secret)));
  await withPepper('pepper-one', () => {
    assert.equal(decryptFeed(secret, pepperEnc.iv, pepperEnc.data).apiKey, 'AIzaPepperTestKey');
  });
  // Holding only the feed secret (the CL-12 threat) no longer opens a pepper ciphertext.
  await withPepper(undefined, () => {
    assert.throws(() => decryptFeed(secret, pepperEnc.iv, pepperEnc.data));
  });
  await withPepper('pepper-two', () => {
    assert.throws(() => decryptFeed(secret, pepperEnc.iv, pepperEnc.data));
  });
});

test('pepper: legacy ciphertext still opens once a pepper is set (no downtime), JSON and lecture backup alike', async () => {
  const secret = 'r'.repeat(48);
  const legacy = await withPepper(undefined, () => encryptFeed(secret, pepperBackup(secret)));
  const legacyLecture = await withPepper(undefined, () =>
    encryptLectureBackup(secret, { uid: 'u1', date: '2026-11-29', status: 'ready', script: ['Coach: hi'] } as any)
  );
  await withPepper('pepper-one', () => {
    assert.equal(decryptFeed(secret, legacy.iv, legacy.data).state.uid, 'u1');
    assert.equal(decryptLectureBackup(secret, legacyLecture.iv, legacyLecture.data).date, '2026-11-29');
  });
});

test('pepper: saveFeedBackup writes the pepper key and loadFeedBackup reads both old and new documents; the next sync re-encrypts', async () => {
  const realFetch = globalThis.fetch;
  const { docs, fetchFn } = fakeFirestore();
  (globalThis as any).fetch = fetchFn;
  try {
    const secret = 's'.repeat(48);
    // A document written before the pepper existed.
    await withPepper(undefined, () => saveFeedBackup('tok', pepperBackup(secret)));
    await withPepper('pepper-one', async () => {
      assert.equal((await loadFeedBackup(secret))?.apiKey, 'AIzaPepperTestKey', 'legacy doc opens under a pepper');
      // The next /api/feed/sync rewrites the document under the pepper key.
      await saveFeedBackup('tok', pepperBackup(secret));
    });
    const doc = Object.values(docs)[0];
    await withPepper(undefined, () => {
      assert.throws(() => decryptFeed(secret, doc.fields.iv.stringValue, doc.fields.data.stringValue), 'now pepper-only');
    });
    await withPepper('pepper-one', async () => {
      assert.equal((await loadFeedBackup(secret))?.apiKey, 'AIzaPepperTestKey');
    });
  } finally {
    (globalThis as any).fetch = realFetch;
  }
});

test('pepper: lecture audio chunks and TTS segment blobs use the same key policy (legacy blobs stay readable)', async () => {
  const secret = 't'.repeat(48);
  const audio = Buffer.from('fake-audio-bytes');
  const header = { v: 1 as const, date: '2026-11-29', audioBackupId: 'a1', ext: 'mp3' as const, mime: 'audio/mpeg', durationSec: 1, bytes: audio.length };
  const segHead = { v: 1 as const, date: '2026-11-29', fp: 'f'.repeat(24), segKey: '0.1', textHash: 'h'.repeat(16), rate: 24000, samples: 2 };
  const segExpect = { date: '2026-11-29', fp: 'f'.repeat(24), segKey: '0.1', textHash: 'h'.repeat(16) };
  const pcm = Buffer.from([1, 0, 2, 0]);

  const legacyAudio = await withPepper(undefined, () => encryptLectureAudio(secret, header, audio));
  const legacySeg = await withPepper(undefined, () => encryptSegment(secret, segHead, pcm));
  const pepperAudio = await withPepper('pepper-one', () => encryptLectureAudio(secret, header, audio));
  const pepperSeg = await withPepper('pepper-one', () => encryptSegment(secret, segHead, pcm));

  await withPepper('pepper-one', () => {
    assert.deepEqual(decryptLectureAudio(secret, '2026-11-29', legacyAudio)?.audio, audio);
    assert.deepEqual(decryptSegment(secret, segExpect, legacySeg)?.pcm, pcm);
    assert.deepEqual(decryptLectureAudio(secret, '2026-11-29', pepperAudio)?.audio, audio);
    assert.deepEqual(decryptSegment(secret, segExpect, pepperSeg)?.pcm, pcm);
  });
  await withPepper(undefined, () => {
    assert.equal(decryptLectureAudio(secret, '2026-11-29', pepperAudio), null);
    assert.equal(decryptSegment(secret, segExpect, pepperSeg), null);
  });
});

// ---- PR-09: two-step secret rotation (DL-04, X-13) --------------------------------------------------------

const rotState = (uid: string, secret: string, syncedAt: string) => ({
  uid, secret, quizCount: 0, newMistakes: [], reviewMistakes: [], syncedAt,
});

test('backupAndRetirePrevious: new backup first, then the old one is deleted; deletedPrevious reports it', async () => {
  const calls: string[] = [];
  const ok = await backupAndRetirePrevious('tok', pepperBackup('n'.repeat(48)), 'o'.repeat(48), {
    save: async () => { calls.push('save'); },
    remove: async (_t, sec) => { calls.push(`remove:${sec === 'o'.repeat(48)}`); },
  });
  assert.deepEqual(ok, { backedUp: true, deletedPrevious: true });
  assert.deepEqual(calls, ['save', 'remove:true']);

  calls.length = 0;
  const noPrev = await backupAndRetirePrevious('tok', pepperBackup('n'.repeat(48)), undefined, {
    save: async () => { calls.push('save'); },
    remove: async () => { calls.push('remove'); },
  });
  assert.deepEqual(noPrev, { backedUp: true, deletedPrevious: true }, 'nothing to retire counts as done');
  assert.deepEqual(calls, ['save']);

  const same = await backupAndRetirePrevious('tok', pepperBackup('n'.repeat(48)), 'n'.repeat(48), {
    save: async () => {},
    remove: async () => { throw new Error('must not delete the secret just saved'); },
  });
  assert.deepEqual(same, { backedUp: true, deletedPrevious: true });
});

test('backupAndRetirePrevious: a failed delete or save is reported, never thrown, and never logs the secret', async () => {
  const origWarn = console.warn;
  const warned: string[] = [];
  console.warn = (...a: unknown[]) => void warned.push(a.join(' '));
  try {
    const delFail = await backupAndRetirePrevious('tok', pepperBackup('n'.repeat(48)), 'o'.repeat(48), {
      save: async () => {},
      remove: async () => { throw new Error(`Firestore 500 for ${'o'.repeat(48)}`); },
    });
    assert.deepEqual(delFail, { backedUp: true, deletedPrevious: false });

    let removed = false;
    const saveFail = await backupAndRetirePrevious('tok', pepperBackup('n'.repeat(48)), 'o'.repeat(48), {
      save: async () => { throw new Error('Firestore 503'); },
      remove: async () => { removed = true; },
    });
    assert.deepEqual(saveFail, { backedUp: false, deletedPrevious: false });
    assert.equal(removed, false, 'the old backup is kept when the new one could not be written');
    assert.ok(warned.every((w) => !w.includes('o'.repeat(48)) && !w.includes('n'.repeat(48))));
  } finally {
    console.warn = origWarn;
  }
});

test('rotation end to end: after the old backup is deleted, the old secret gets 404 and the new one works', async () => {
  const saved = fs.existsSync(FEED_FILE) ? fs.readFileSync(FEED_FILE) : null;
  const realFetch = globalThis.fetch;
  const { docs, fetchFn } = fakeFirestore();
  (globalThis as any).fetch = fetchFn;
  try {
    resetFeedBackupCheckCache();
    const oldSecret = 'x'.repeat(48);
    const newSecret = 'y'.repeat(48);
    await saveFeedBackup('tok', { state: rotState('u1', oldSecret, '2026-11-29T01:00:00.000Z') });
    const res = await backupAndRetirePrevious('tok', { state: rotState('u1', newSecret, '2026-11-29T02:00:00.000Z') }, oldSecret);
    assert.deepEqual(res, { backedUp: true, deletedPrevious: true });
    assert.equal(Object.keys(docs).length, 1);
    writeFeedSync(rotState('u1', newSecret, '2026-11-29T02:00:00.000Z'));
    assert.equal(await loadFeedForSecret(oldSecret), null);
    assert.equal((await loadFeedForSecret(newSecret))?.secret, newSecret);
  } finally {
    (globalThis as any).fetch = realFetch;
    if (saved) fs.writeFileSync(FEED_FILE, saved);
    else fs.rmSync(FEED_FILE, { force: true });
  }
});

test('rotation: when the old backup could not be deleted, the old secret still cannot overwrite the newer feed.json', async () => {
  const saved = fs.existsSync(FEED_FILE) ? fs.readFileSync(FEED_FILE) : null;
  const realFetch = globalThis.fetch;
  const { docs, fetchFn } = fakeFirestore();
  (globalThis as any).fetch = async (url: string, init: any = {}) =>
    (init.method || 'GET') === 'DELETE' ? { ok: false, status: 500 } : fetchFn(url, init);
  try {
    resetFeedBackupCheckCache();
    const oldSecret = 'x'.repeat(48);
    const newSecret = 'y'.repeat(48);
    await saveFeedBackup('tok', { state: rotState('u1', oldSecret, '2026-11-29T01:00:00.000Z'), apiKey: 'AIzaOldKey' });
    const res = await backupAndRetirePrevious('tok', { state: rotState('u1', newSecret, '2026-11-29T02:00:00.000Z') }, oldSecret);
    assert.deepEqual(res, { backedUp: true, deletedPrevious: false });
    assert.equal(Object.keys(docs).length, 2, 'the old document survived the failed delete');
    writeFeedSync(rotState('u1', newSecret, '2026-11-29T02:00:00.000Z'));
    const before = fs.readFileSync(FEED_FILE, 'utf8');

    let keySet = false;
    assert.equal(await loadFeedForSecret(oldSecret, { setUserKey: () => { keySet = true; } }), null);
    assert.equal(fs.readFileSync(FEED_FILE, 'utf8'), before, 'feed.json keeps the new secret');
    assert.equal(keySet, false, 'the old backup does not restore a key either');
    assert.equal((await loadFeedForSecret(newSecret))?.secret, newSecret);
  } finally {
    (globalThis as any).fetch = realFetch;
    if (saved) fs.writeFileSync(FEED_FILE, saved);
    else fs.rmSync(FEED_FILE, { force: true });
  }
});

test('isSupersededByLocalFeed: only a different secret of the same uid synced later counts', () => {
  const saved = fs.existsSync(FEED_FILE) ? fs.readFileSync(FEED_FILE) : null;
  try {
    const a = 'a'.repeat(48);
    const b = 'b'.repeat(48);
    fs.rmSync(FEED_FILE, { force: true });
    assert.equal(isSupersededByLocalFeed(rotState('u1', a, '2026-11-29T01:00:00.000Z')), false, 'no local feed');
    writeFeedSync(rotState('u1', b, '2026-11-29T02:00:00.000Z'));
    assert.equal(isSupersededByLocalFeed(rotState('u1', a, '2026-11-29T01:00:00.000Z')), true, 'older backup, other secret');
    assert.equal(isSupersededByLocalFeed(rotState('u1', a, '2026-11-29T03:00:00.000Z')), false, 'backup is newer than local');
    assert.equal(isSupersededByLocalFeed(rotState('u1', a, 'not-a-date')), true, 'unparseable backup time loses');
    assert.equal(isSupersededByLocalFeed(rotState('u2', a, '2026-11-29T01:00:00.000Z')), false, 'other uid');
    assert.equal(isSupersededByLocalFeed(rotState('u1', b, '2026-11-29T01:00:00.000Z')), false, 'same secret');
  } finally {
    if (saved) fs.writeFileSync(FEED_FILE, saved);
    else fs.rmSync(FEED_FILE, { force: true });
  }
});
