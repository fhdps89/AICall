/**
 * 16-bit 모노 PCM 선형 보간 리샘플(S4-1: TTS 24kHz → 강의 44.1kHz). 출력 길이는 `round(n * to / from)`.
 * 강의 음성은 말소리 대역이라 선형 보간으로 충분하다. 인코딩은 `encodeMp3`(44.1kHz 모노 192k CBR)가 한다.
 */
export function resamplePcm16(input: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (!Number.isInteger(fromRate) || !Number.isInteger(toRate) || fromRate <= 0 || toRate <= 0) {
    throw new RangeError('sample rates must be positive integers');
  }
  if (fromRate === toRate || input.length === 0) return input.slice();
  const outLength = Math.round((input.length * toRate) / fromRate);
  const out = new Int16Array(outLength);
  const step = fromRate / toRate;
  const last = input.length - 1;
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * step;
    const index = Math.floor(pos);
    if (index >= last) {
      out[i] = input[last] as number;
      continue;
    }
    const frac = pos - index;
    const a = input[index] as number;
    const b = input[index + 1] as number;
    out[i] = Math.round(a + (b - a) * frac);
  }
  return out;
}

/** 바이트 배열(16-bit LE)을 Int16Array로 본다. 홀수 바이트 끝은 버린다. 원본을 복사한다(정렬 보장). */
export function int16FromBytes(bytes: Uint8Array): Int16Array {
  const usable = bytes.length - (bytes.length % 2);
  const copy = new Uint8Array(usable);
  copy.set(bytes.subarray(0, usable));
  return new Int16Array(copy.buffer, 0, usable / 2);
}
