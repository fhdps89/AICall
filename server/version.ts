import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const UNKNOWN_VERSION = 'unknown';

/**
 * version.txt 위치: 실행 파일에서 위로 올라가며 처음 만나는 package.json 폴더(저장소 루트).
 * tsx로 server/에서 돌 때와 빌드된 dist/server/에서 돌 때(dist에는 package.json이 없다) 모두 같은 파일을 가리킨다.
 */
export function defaultVersionPath(
  here: string = path.dirname(fileURLToPath(import.meta.url)),
): string {
  let dir = here;
  for (;;) {
    if (existsSync(path.join(dir, 'package.json'))) {
      return path.join(dir, 'version.txt');
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return path.join(here, '..', 'version.txt');
    }
    dir = parent;
  }
}

/**
 * version.txt를 읽어 앞뒤 공백을 지운 값을 돌려준다. 없거나 비었거나 읽을 수 없으면 "unknown". 던지지 않는다.
 */
export function readVersion(versionPath?: string): string {
  try {
    const value = readFileSync(versionPath ?? defaultVersionPath(), 'utf8').trim();
    return value.length > 0 ? value : UNKNOWN_VERSION;
  } catch {
    return UNKNOWN_VERSION;
  }
}
