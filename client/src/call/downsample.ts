// 출처: 구 앱 src/voice/VoiceCallEngine.ts(삭제 직전 커밋 6bb6ae7의 부모), handoff/S2-2/downsampleTo16kHz.ts 사본.
// 선형 보간으로 입력 샘플레이트(44.1kHz·48kHz 등)를 16kHz Int16으로 바꾼다. 알고리즘은 바꾸지 않았다(export만 붙였다).
// 이 파일은 DOM·다른 모듈을 가져오지 않는다(서버 쪽 vitest에서 그대로 시험한다).

export function downsampleTo16kHz(inputBuffer: Float32Array, inputSampleRate: number): Int16Array {
  if (inputSampleRate === 16000) {
    const pcm16 = new Int16Array(inputBuffer.length);
    for (let i = 0; i < inputBuffer.length; i++) {
      const s = Math.max(-1, Math.min(1, inputBuffer[i] as number));
      pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return pcm16;
  }

  const ratio = inputSampleRate / 16000;
  const newLength = Math.round(inputBuffer.length / ratio);
  const pcm16 = new Int16Array(newLength);

  for (let i = 0; i < newLength; i++) {
    const srcIndex = i * ratio;
    const lower = Math.floor(srcIndex);
    const upper = Math.min(lower + 1, inputBuffer.length - 1);
    const weight = srcIndex - lower;
    const interpolated = (inputBuffer[lower] as number) * (1 - weight) + (inputBuffer[upper] as number) * weight;
    const s = Math.max(-1, Math.min(1, interpolated));
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }

  return pcm16;
}

/** API-11 업링크 바이너리 프레임: [4B uint32BE seq + 16kHz 16-bit mono PCM(little-endian)]. */
export function encodeAudioFrame(seq: number, pcm16: Int16Array): Uint8Array {
  const frame = new Uint8Array(4 + pcm16.length * 2);
  const view = new DataView(frame.buffer);
  view.setUint32(0, seq >>> 0, false);
  for (let i = 0; i < pcm16.length; i++) {
    view.setInt16(4 + i * 2, pcm16[i] as number, true);
  }
  return frame;
}
