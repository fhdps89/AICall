import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  LECTURE_UPLOAD_BACKOFF_MS,
  shouldShowLectureImmediately,
  shouldCopyLectureAudio,
  shouldOverwriteFirestoreLecture,
  isNewerServerLecture,
  listenedAtToKeep,
  shouldMarkLectureDate,
  shouldClearStaleLectureMedia,
  isLectureAudioRestoring,
  shouldPollLecture,
  shouldStartPollRefresh,
  shouldShowLectureSlow,
  shouldForceStartLecture,
  resolveLectureAutoOpen,
} from '../src/services/lecture/lectureSyncPolicy.ts';

test('ready lecture without audioUrl can be shown immediately', () => {
  assert.equal(shouldShowLectureImmediately({ status: 'ready' }), true);
  assert.equal(shouldShowLectureImmediately({ status: 'generating' }), false);
  assert.equal(shouldShowLectureImmediately(null), false);
});

test('audio copy is skipped while backoff is active and is single-reasoned', () => {
  const ready = { status: 'ready', audioUrl: null as string | null };
  const now = 1_000_000;
  assert.equal(shouldCopyLectureAudio(ready, now, null), true);
  assert.equal(shouldCopyLectureAudio({ status: 'ready', audioUrl: 'https://x' }, now, null), false);
  assert.equal(shouldCopyLectureAudio(ready, now, now - 1000), false);
  assert.equal(shouldCopyLectureAudio(ready, now, now - LECTURE_UPLOAD_BACKOFF_MS - 1), true);
  assert.equal(shouldCopyLectureAudio({ status: 'generating' }, now, null), false);
});

test('does not overwrite a ready Firestore lecture with an older ready server lecture', () => {
  const current = { status: 'ready', createdAt: '2026-11-22T02:06:00.000Z' };
  const server = { status: 'ready', createdAt: '2026-11-22T01:56:00.000Z' };
  assert.equal(shouldOverwriteFirestoreLecture(current, server), false);
  assert.equal(shouldOverwriteFirestoreLecture(current, { status: 'ready', createdAt: current.createdAt }), true);
  assert.equal(shouldOverwriteFirestoreLecture({ status: 'generating', createdAt: 'a' }, server), true);
});

test('X-15: the server days doc is the source of truth: a newer server createdAt replaces the app doc, an app doc that is newer stays', () => {
  const app = { status: 'ready', createdAt: '2026-11-22T01:56:00.000Z' };
  const newerServer = { status: 'ready', createdAt: '2026-11-22T02:06:00.000Z' };
  const olderServer = { status: 'ready', createdAt: '2026-11-22T01:06:00.000Z' };
  assert.equal(shouldOverwriteFirestoreLecture(app, newerServer), true);
  assert.equal(shouldOverwriteFirestoreLecture(app, olderServer), false);
  assert.equal(shouldOverwriteFirestoreLecture(app, { status: 'ready', createdAt: app.createdAt }), true);
  // createdAt that cannot be compared keeps the app doc (as before)
  assert.equal(shouldOverwriteFirestoreLecture(app, { status: 'ready', createdAt: 'not-a-date' }), false);
  // not both ready: unchanged rules
  assert.equal(shouldOverwriteFirestoreLecture(app, { status: 'generating', createdAt: olderServer.createdAt }), true);
  assert.equal(shouldOverwriteFirestoreLecture(null, newerServer), true);
  assert.equal(shouldOverwriteFirestoreLecture(app, null), true);
});

test('X-15: a newer ready server lecture is a new lecture (usage is recorded again); same or older is not', () => {
  const app = { status: 'ready', createdAt: '2026-11-22T01:56:00.000Z' };
  assert.equal(isNewerServerLecture(app, { status: 'ready', createdAt: '2026-11-22T02:06:00.000Z' }), true);
  assert.equal(isNewerServerLecture(app, { status: 'ready', createdAt: app.createdAt }), false);
  assert.equal(isNewerServerLecture(app, { status: 'ready', createdAt: '2026-11-22T01:06:00.000Z' }), false);
  assert.equal(isNewerServerLecture({ status: 'generating', createdAt: 'a' }, { status: 'ready', createdAt: 'b' }), false);
  assert.equal(isNewerServerLecture(app, { status: 'generating', createdAt: '2026-11-22T02:06:00.000Z' }), false);
});

test('listenedAt is kept only for the same lecture createdAt', () => {
  const current = { createdAt: 'a', listenedAt: 'heard' };
  assert.equal(listenedAtToKeep(current, 'a'), 'heard');
  assert.equal(listenedAtToKeep(current, 'b'), null);
  assert.equal(listenedAtToKeep({ createdAt: 'a', listenedAt: null }, 'a'), null);
});

test('stale lecture media is cleared when force-rebuilding or a new job is generating', () => {
  assert.equal(shouldClearStaleLectureMedia('generating', true), true);
  assert.equal(shouldClearStaleLectureMedia('generating', false), true);
  assert.equal(shouldClearStaleLectureMedia('ready', true), true);
  assert.equal(shouldClearStaleLectureMedia('ready', false), false);
  assert.equal(shouldClearStaleLectureMedia('failed', false), false);
  assert.equal(shouldClearStaleLectureMedia(undefined, false), false);
  assert.equal(shouldClearStaleLectureMedia('ready', true, { genSkipped: true }), false);
});


test('lectureDate is recorded only when status first becomes ready', () => {
  assert.equal(shouldMarkLectureDate('generating', 'ready'), true);
  assert.equal(shouldMarkLectureDate(undefined, 'ready'), true);
  assert.equal(shouldMarkLectureDate('ready', 'ready'), false);
  assert.equal(shouldMarkLectureDate('failed', 'generating'), false);
});

test('storage setup doc includes a rule for every users/{uid}/<seg>/ path used in src', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const doc = fs.readFileSync(path.join(root, 'docs/troubleshooting/firebase-storage-setup.md'), 'utf8');
  const used = new Set<string>();
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.git') continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(ent.name)) {
        const src = fs.readFileSync(p, 'utf8');
        for (const m of src.matchAll(/users\/\$\{uid\}\/([A-Za-z0-9_-]+)\//g)) used.add(m[1]);
        for (const m of src.matchAll(/users\/\$\{[^}]+]\}\/([A-Za-z0-9_-]+)\//g)) used.add(m[1]);
      }
    }
  };
  walk(path.join(root, 'src'));
  const required = [...used].filter((s) => s === 'lectures' || s === 'recordings');
  assert.ok(required.includes('lectures'), `src uses lectures, used=${[...used]}`);
  for (const seg of required) {
    assert.match(doc, new RegExp(`match /users/\\{uid\\}/${seg}/`), `doc missing rule for users/{uid}/${seg}/`);
  }
});

test('isLectureAudioRestoring and shouldPollLecture truth table', () => {
  assert.equal(isLectureAudioRestoring(null), false);
  assert.equal(isLectureAudioRestoring(undefined), false);
  assert.equal(isLectureAudioRestoring({ status: 'generating' }), false);
  assert.equal(isLectureAudioRestoring({ status: 'ready', audioStatus: 'rebuilding' }), true);
  assert.equal(isLectureAudioRestoring({ status: 'ready', audioStatus: 'rebuilding', audioUrl: null, hasAudio: false }), true);
  assert.equal(isLectureAudioRestoring({ status: 'ready', audioStatus: 'rebuilding', audioUrl: 'https://x' }), false);
  assert.equal(isLectureAudioRestoring({ status: 'ready', audioStatus: 'rebuilding', hasAudio: true }), false);
  assert.equal(isLectureAudioRestoring({ status: 'ready', audioStatus: 'ready' }), false);
  assert.equal(isLectureAudioRestoring({ status: 'ready', audioStatus: 'missing' }), false);

  assert.equal(shouldPollLecture(null), false);
  assert.equal(shouldPollLecture({ status: 'generating' }), true);
  assert.equal(shouldPollLecture({ status: 'ready', audioStatus: 'rebuilding' }), true);
  assert.equal(shouldPollLecture({ status: 'ready', audioStatus: 'ready' }), false);
  assert.equal(shouldPollLecture({ status: 'ready', audioStatus: 'missing' }), false);
  assert.equal(shouldPollLecture({ status: 'failed' }), false);
});

test('poll busy guard, serverSlow notice/force policy, and autoOpen timeout deferral', () => {
  assert.equal(shouldStartPollRefresh(false, false), true);
  assert.equal(shouldStartPollRefresh(true, false), false);
  assert.equal(shouldStartPollRefresh(false, true), false);
  assert.equal(shouldStartPollRefresh(true, true), false);

  assert.equal(shouldForceStartLecture('failed', false), true);
  assert.equal(shouldForceStartLecture('failed', true), false);
  assert.equal(shouldForceStartLecture(undefined, false), false);
  assert.equal(shouldForceStartLecture(undefined, true), false);
  assert.equal(shouldForceStartLecture('ready', false), false);

  assert.equal(
    shouldShowLectureSlow({ loading: false, status: undefined, serverChecking: false, serverSlow: true }),
    true
  );
  assert.equal(
    shouldShowLectureSlow({ loading: false, status: 'failed', serverChecking: false, serverSlow: true }),
    true
  );
  assert.equal(
    shouldShowLectureSlow({ loading: false, status: undefined, serverChecking: true, serverSlow: true }),
    false
  );
  assert.equal(
    shouldShowLectureSlow({ loading: true, status: undefined, serverChecking: false, serverSlow: true }),
    false
  );
  assert.equal(
    shouldShowLectureSlow({ loading: false, status: 'generating', serverChecking: false, serverSlow: true }),
    false
  );
  assert.equal(
    shouldShowLectureSlow({ loading: false, status: 'ready', serverChecking: false, serverSlow: true }),
    false
  );
  assert.equal(
    shouldShowLectureSlow({ loading: false, status: undefined, serverChecking: false, serverSlow: false }),
    false
  );

  // Timeout on first refresh does not consume autoOpen or mark first refresh done
  assert.deepEqual(
    resolveLectureAutoOpen({
      autoOpen: true,
      alreadyHandled: false,
      serverStatus: 'timeout',
      lectureStatus: undefined,
    }),
    { openModal: false, markHandled: false, markFirstRefreshDone: false }
  );

  // Late onServerSettled with ready opens modal and consumes autoOpen once
  assert.deepEqual(
    resolveLectureAutoOpen({
      autoOpen: true,
      alreadyHandled: false,
      serverStatus: 'ok',
      lectureStatus: 'ready',
    }),
    { openModal: true, markHandled: true, markFirstRefreshDone: true }
  );

  // Late onServerSettled with non-ready or failed consumes autoOpen without opening modal
  assert.deepEqual(
    resolveLectureAutoOpen({
      autoOpen: true,
      alreadyHandled: false,
      serverStatus: 'ok',
      lectureStatus: 'generating',
    }),
    { openModal: false, markHandled: true, markFirstRefreshDone: true }
  );
  assert.deepEqual(
    resolveLectureAutoOpen({
      autoOpen: true,
      alreadyHandled: false,
      serverStatus: 'failed',
      lectureStatus: undefined,
    }),
    { openModal: false, markHandled: true, markFirstRefreshDone: true }
  );

  // Already handled or autoOpen=false never opens modal or re-handles
  assert.deepEqual(
    resolveLectureAutoOpen({
      autoOpen: true,
      alreadyHandled: true,
      serverStatus: 'ok',
      lectureStatus: 'ready',
    }),
    { openModal: false, markHandled: false, markFirstRefreshDone: true }
  );
  assert.deepEqual(
    resolveLectureAutoOpen({
      autoOpen: false,
      alreadyHandled: false,
      serverStatus: 'skipped',
      lectureStatus: 'ready',
    }),
    { openModal: false, markHandled: false, markFirstRefreshDone: true }
  );
});
