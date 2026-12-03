import { createScheduler, describeScheduler, pcm16leToFloat32, remainingPlayTimeMs, resetScheduler, scheduleChunk } from './jitterScheduler';

// 서버가 보낸 24kHz PCM을 지터 스케줄러(적응형 리드 120~400ms)로 이어 붙여 재생한다.

const PLAYBACK_SAMPLE_RATE = 24000;

export interface AudioPlayback {
  /** 24kHz 16-bit LE PCM 한 조각. 2바이트 미만이면 무시한다. */
  play(bytes: Uint8Array): void;
  /** 재생 큐에 남은 시간(ms). */
  remainingPlayMs(): number;
  /** 끼어들기: 예약된 재생을 모두 멈춘다(학습한 리드는 유지). */
  interrupt(): void;
  /** 진단 문자열(underruns·leadMs). */
  describe(): string;
  close(): Promise<void>;
}

export function createAudioPlayback(): AudioPlayback {
  const ctx = new AudioContext({ sampleRate: PLAYBACK_SAMPLE_RATE });
  const scheduler = createScheduler(ctx.currentTime);
  const active = new Set<AudioBufferSourceNode>();

  return {
    play(bytes) {
      const samples = pcm16leToFloat32(bytes);
      if (samples.length === 0) return;
      if (ctx.state === 'suspended') void ctx.resume();
      const buffer = ctx.createBuffer(1, samples.length, PLAYBACK_SAMPLE_RATE);
      buffer.getChannelData(0).set(samples);
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(ctx.destination);
      const { startTime } = scheduleChunk(scheduler, { now: ctx.currentTime, durationSec: buffer.duration });
      node.onended = () => active.delete(node);
      active.add(node);
      node.start(startTime);
    },
    remainingPlayMs: () => remainingPlayTimeMs(scheduler, ctx.currentTime),
    interrupt() {
      for (const node of active) {
        try {
          node.stop();
        } catch {
          // 이미 끝난 노드
        }
      }
      active.clear();
      resetScheduler(scheduler, ctx.currentTime);
    },
    describe: () => describeScheduler(scheduler),
    close: () => ctx.close().catch(() => undefined),
  };
}
