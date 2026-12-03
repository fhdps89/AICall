import { describe, expect, it } from 'vitest';
import { DriveStoreError } from '../../../../server/adapters/drive/types.js';
import { recordDownloadFailure } from '../../../../server/modules/media/audit.js';
import { readPlaybackRange } from '../../../../server/modules/media/proxy.js';
import { createTestEnv } from '../../../helpers/createTestEnv.js';
import { auditRows, makeDrive, seedUploadedLecture } from '../../../helpers/mediaFixtures.js';

const NOW = '2026-12-02T19:30:00.000Z';

async function read(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks);
}

describe('playback proxy and download audit', () => {
  it('serves 206 ranges with zero Firestore writes and no audit per Range request', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive() });
    const ok = await seedUploadedLecture(env, 'u1', '2026-12-03');
    const before = env.store.writes.length;
    for (let i = 0; i < 3; i += 1) {
      const res = await readPlaybackRange(env.mediaDeps(), ok.fileId, { start: i * 10, end: i * 10 + 9 });
      expect((await read(res.body)).byteLength).toBe(10);
      expect(res.headers['content-range']).toContain('bytes');
    }
    expect(env.store.writes).toHaveLength(before);
    expect(auditRows(env).filter((row) => row.action === 'download_fail')).toEqual([]);
  });

  it('maps a missing file, a non-206 answer and drive errors to DRIVE_UNAVAILABLE (503), still no writes', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive() });
    const before = env.store.writes.length;
    await expect(readPlaybackRange(env.mediaDeps(), 'nope', { start: 0, end: 9 })).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE' });
    const odd = createTestEnv({ now: NOW, drive: makeDrive() });
    const ok = await seedUploadedLecture(odd, 'u1', '2026-12-03');
    odd.drive.readRange = async () => ({ status: 200, body: (await import('node:stream')).Readable.from([]), headers: {} });
    await expect(readPlaybackRange(odd.mediaDeps(), ok.fileId, { start: 0, end: 9 })).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE' });
    expect(env.store.writes).toHaveLength(before);
  });

  it('an auth rejection turns on the guard (no Firestore write), then everything is blocked', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive() });
    env.drive.readRange = async () => {
      throw new DriveStoreError('auth_failed', 401, 'x');
    };
    await expect(readPlaybackRange(env.mediaDeps(), 'f', { start: 0, end: 1 })).rejects.toMatchObject({ code: 'DRIVE_AUTH_FAILED' });
    expect(env.driveGuard.blocked).toBe(true);
    expect(env.store.writes).toHaveLength(0);
    await expect(readPlaybackRange(env.mediaDeps(), 'f', { start: 0, end: 1 })).rejects.toMatchObject({ code: 'DRIVE_AUTH_FAILED' });
  });

  it('recordDownloadFailure writes exactly one download_fail audit row', async () => {
    const env = createTestEnv({ now: NOW, drive: makeDrive() });
    await recordDownloadFailure(env.store, env.clock, { uid: 'u1', kind: 'lecture', path: '원콜V2/lectures/u1/2026-12-03_v1.mp3', driveFileId: 'f1', error: 'client_download_failed' });
    expect(auditRows(env)).toMatchObject([{ action: 'download_fail', result: 'fail', actor: 'u1', error: 'client_download_failed' }]);
  });
});
