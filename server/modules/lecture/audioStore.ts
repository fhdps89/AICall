import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { KstDate } from '../../../shared/types/common.js';
import { assertSafeSegment } from '../media/paths.js';

/**
 * 업로드 전 최종 MP3의 로컬 보관(설계서 §8: 업로드 재시도는 같은 로컬 파일을 다시 올린다).
 * 옆에 붙는 `.json`에 바이트 수·SHA-256·길이·대본 해시를 둔다. 대본이 바뀌었거나(재생성) 파일·해시가 어긋나면 없는 것으로 본다
 * → 호출자는 저장된 `script_text`로 TTS부터 다시 한다.
 */

export interface StoredLectureAudio {
  localPath: string;
  bytes: number;
  sha256: string;
  durationSec: number;
  scriptSha256: string;
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export class LectureAudioStore {
  constructor(readonly dir: string = path.join(os.tmpdir(), 'onecall-lecture')) {}

  private base(uid: string, date: KstDate): string {
    assertSafeSegment(uid, 'uid');
    return path.join(this.dir, `${uid}_${date}`);
  }

  async save(uid: string, date: KstDate, mp3: Buffer, durationSec: number, scriptText: string): Promise<StoredLectureAudio> {
    await fs.mkdir(this.dir, { recursive: true });
    const base = this.base(uid, date);
    const meta: StoredLectureAudio = {
      localPath: `${base}.mp3`,
      bytes: mp3.length,
      sha256: sha256Hex(mp3),
      durationSec,
      scriptSha256: sha256Hex(scriptText),
    };
    await fs.writeFile(meta.localPath, mp3);
    await fs.writeFile(`${base}.json`, JSON.stringify(meta));
    return meta;
  }

  /** 대본 해시·바이트·SHA-256이 모두 맞을 때만 돌려준다. */
  async load(uid: string, date: KstDate, scriptText: string): Promise<StoredLectureAudio | null> {
    const base = this.base(uid, date);
    try {
      const meta = JSON.parse(await fs.readFile(`${base}.json`, 'utf8')) as StoredLectureAudio;
      if (meta.scriptSha256 !== sha256Hex(scriptText)) return null;
      const data = await fs.readFile(meta.localPath);
      if (data.length !== meta.bytes || sha256Hex(data) !== meta.sha256) return null;
      return meta;
    } catch {
      return null;
    }
  }

  async remove(uid: string, date: KstDate): Promise<void> {
    const base = this.base(uid, date);
    await fs.rm(`${base}.mp3`, { force: true });
    await fs.rm(`${base}.json`, { force: true });
  }
}
