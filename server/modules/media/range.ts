/**
 * 재생 프록시가 받은 `Range` 헤더를 바이트 구간으로 푼다(API-15 녹음·API-23 강의가 같이 쓴다).
 * - 헤더가 없으면 null(호출 쪽이 파일 전체를 200으로 흘린다, S0-2 결과).
 * - `bytes=a-b`, `bytes=a-`, `bytes=-n`만 받는다. 끝이 파일 끝을 넘으면 파일 끝으로 자른다.
 * - 시작이 파일 끝 이상이거나 형식이 틀리면 'invalid'(호출 쪽이 416).
 */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid';
  let start: number;
  let end: number;
  if (match[1] === '') {
    const suffix = Number.parseInt(match[2] as string, 10);
    if (suffix === 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number.parseInt(match[1] as string, 10);
    end = match[2] === '' ? size - 1 : Math.min(Number.parseInt(match[2] as string, 10), size - 1);
  }
  if (start >= size || end < start) return 'invalid';
  return { start, end };
}
