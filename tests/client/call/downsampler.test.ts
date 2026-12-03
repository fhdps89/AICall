import { describe, expect, test } from 'vitest';
import { downsampleTo16kHz, encodeAudioFrame } from '../../../client/src/call/downsample.js';

function sine(freq: number, rate: number, seconds: number): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds));
  for (let i = 0; i < out.length; i++) out[i] = 0.5 * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

describe('downsampleTo16kHz', () => {
  test('16kHz 입력은 길이 그대로 Int16으로 바꾸고 -1..1을 클램프한다', () => {
    const out = downsampleTo16kHz(new Float32Array([0, 0.5, -0.5, 2, -2]), 16000);
    expect(out.length).toBe(5);
    expect(out[0]).toBe(0);
    expect(out[3]).toBe(32767);
    expect(out[4]).toBe(-32768);
  });

  test.each([44100, 48000])('%d Hz 입력은 길이가 16000/입력 비율로 줄어든다(슬로모션 방지)', (rate) => {
    const out = downsampleTo16kHz(sine(440, rate, 1), rate);
    expect(Math.abs(out.length - 16000)).toBeLessThanOrEqual(1);
  });

  test('선형 보간: 48kHz 램프는 3샘플마다 하나씩 뽑고, 44.1kHz는 샘플 사이를 보간한다', () => {
    const ramp = new Float32Array([0, 0.3, 0.6, 0.9, 0.9, 0.9]);
    const out48 = downsampleTo16kHz(ramp, 48000); // ratio 3 → 길이 2, 인덱스 0, 3
    expect(out48[0]).toBe(0);
    expect(out48.length).toBe(2);
    expect(out48[1]).toBeCloseTo(0.9 * 0x7fff, 0);

    // 비율 2.75625(44.1k): 두 번째 출력은 src 2.75625 → 샘플2(0.6)와 샘플3(0.9) 사이 0.75625 가중
    const out441 = downsampleTo16kHz(new Float32Array([0, 0.3, 0.6, 0.9, 0.9, 0.9, 0.9, 0.9]), 44100);
    const src = 44100 / 16000;
    const expected = (0.6 * (1 - (src - 2)) + 0.9 * (src - 2)) * 0x7fff;
    expect(out441[1]).toBeCloseTo(expected, -1);
  });

  test('빈 입력과 1샘플 입력에서 예외가 없다', () => {
    expect(downsampleTo16kHz(new Float32Array(0), 48000).length).toBe(0);
    expect(() => downsampleTo16kHz(new Float32Array([0.1]), 48000)).not.toThrow();
  });
});

describe('encodeAudioFrame', () => {
  test('앞 4바이트 uint32 big-endian seq + 16비트 little-endian PCM', () => {
    const frame = encodeAudioFrame(0x01020304, new Int16Array([1, -2]));
    expect(Array.from(frame)).toEqual([1, 2, 3, 4, 0x01, 0x00, 0xfe, 0xff]);
  });
});
