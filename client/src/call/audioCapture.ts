import { downsampleTo16kHz } from './downsample';

// 출처: 구 앱 src/voice/VoiceCallEngine.ts(6bb6ae7^) 캡처 그래프(handoff/S2-2/echoGate_excerpt.ts).
//   마이크 → 7.5kHz lowpass(16kHz 데시메이션 전 앨리어싱 방지) → ScriptProcessor(4096) → zero-gain → destination
//   zero-gain 노드는 프로세서를 돌리면서 마이크 소리가 스피커로 새지 않게 한다.
// 통화 중 WebSpeech(브라우저 음성 인식)는 쓰지 않는다.

/**
 * 무음 차단 스위치 자리(S2b에서 판단). 기본 OFF. 켜는 일과 판정 함수는 S2b `silenceGate.ts`가 맡는다.
 */
export const SILENCE_GATE_ENABLED = false;

/** 마이크 요청 조건. 통화 화면이 버튼을 누른 순간 먼저 요청할 때도 같은 값을 쓴다(S5-2). */
export const MIC_CONSTRAINTS: MediaStreamConstraints = {
  audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};

export interface AudioCaptureOptions {
  /** 이미 받아 둔 마이크 스트림(S5-2: 연결 대기와 권한 요청을 겹친다). 없으면 여기서 요청한다. */
  stream?: MediaStream;
  /** 캡처 콜백마다 부른다. false면 이 프레임을 버린다(에코 게이트·연결 상태). */
  isGateOpen: () => boolean;
  /** 16kHz Int16 프레임 하나. */
  onFrame: (pcm16: Int16Array) => void;
  /** S2b 무음 판정 자리. `SILENCE_GATE_ENABLED`가 true일 때만 부른다. true면 버린다. */
  isSilent?: (pcm16: Int16Array) => boolean;
}

export interface AudioCapture {
  /** 기기 실제 샘플레이트(44.1kHz·48kHz 등). */
  sampleRate: number;
  stop(): Promise<void>;
}

export async function startAudioCapture(options: AudioCaptureOptions): Promise<AudioCapture> {
  const stream = options.stream ?? (await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS));
  // 샘플레이트를 강제하지 않는다(기기 기본값). 16kHz 변환은 downsampleTo16kHz가 한다.
  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);

  const lowpass = ctx.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.frequency.value = 7500;

  const processor = ctx.createScriptProcessor(4096, 1, 1);
  source.connect(lowpass);
  lowpass.connect(processor);

  const zeroGain = ctx.createGain();
  zeroGain.gain.value = 0;
  processor.connect(zeroGain);
  zeroGain.connect(ctx.destination);

  processor.onaudioprocess = (event) => {
    if (!options.isGateOpen()) return;
    const input = event.inputBuffer.getChannelData(0);
    const actualSampleRate = event.inputBuffer.sampleRate || ctx.sampleRate || 48000;
    const pcm16 = downsampleTo16kHz(input, actualSampleRate);
    if (SILENCE_GATE_ENABLED && options.isSilent?.(pcm16)) return;
    options.onFrame(pcm16);
  };

  return {
    sampleRate: ctx.sampleRate,
    stop: async () => {
      processor.onaudioprocess = null;
      processor.disconnect();
      lowpass.disconnect();
      zeroGain.disconnect();
      source.disconnect();
      for (const track of stream.getTracks()) track.stop();
      await ctx.close().catch(() => undefined);
    },
  };
}
