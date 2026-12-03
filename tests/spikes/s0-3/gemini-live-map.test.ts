import { describe, expect, it } from 'vitest';
import {
  mapGeminiServerMessage,
  type GeminiLiveMessageHandlers,
} from '../../../spikes/s0-3/gemini-live-map.js';

function createRecordingHandlers() {
  const order: string[] = [];
  const resumeHandles: string[] = [];
  const goAways: Array<{ timeLeft?: string }> = [];
  const usages: Array<{ promptTokenCount: number | null; totalTokens?: number }> = [];
  const audios: Uint8Array[] = [];
  const turnCompletes: number[] = [];

  const handlers: GeminiLiveMessageHandlers = {
    onResumeHandle: (handle) => {
      order.push('onResumeHandle');
      resumeHandles.push(handle);
    },
    onGoAway: (info) => {
      order.push('onGoAway');
      goAways.push(info);
    },
    onUsage: (usage) => {
      order.push('onUsage');
      usages.push(usage);
    },
    onAudio: (pcm24k) => {
      order.push('onAudio');
      audios.push(pcm24k);
    },
    onTurnComplete: (offsetMs) => {
      order.push('onTurnComplete');
      turnCompletes.push(offsetMs);
    },
  };

  return {
    handlers,
    order,
    resumeHandles,
    goAways,
    usages,
    audios,
    turnCompletes,
  };
}

describe('spikes/s0-3/gemini-live-map', () => {
  it('calls onTurnComplete once when serverContent.interrupted arrives alone', () => {
    const rec = createRecordingHandlers();

    mapGeminiServerMessage(
      {
        serverContent: {
          interrupted: true,
        },
      },
      rec.handlers,
    );

    expect(rec.order).toEqual(['onTurnComplete']);
    expect(rec.turnCompletes).toEqual([0]);
    expect(rec.usages).toEqual([]);
    expect(rec.goAways).toEqual([]);
    expect(rec.audios).toEqual([]);
  });

  it('calls onUsage before onTurnComplete when usageMetadata and turnComplete arrive in the same message', () => {
    const rec = createRecordingHandlers();

    mapGeminiServerMessage(
      {
        usageMetadata: {
          promptTokenCount: 512,
          totalTokenCount: 640,
        },
        serverContent: {
          turnComplete: true,
        },
      },
      rec.handlers,
    );

    expect(rec.order).toEqual(['onUsage', 'onTurnComplete']);
    expect(rec.usages).toEqual([{ promptTokenCount: 512, totalTokens: 640 }]);
    expect(rec.turnCompletes).toEqual([0]);
  });

  it('forwards goAway, resumable handle updates, and audio parts in order without duplicating turnComplete', () => {
    const rec = createRecordingHandlers();
    const audioBase64 = Buffer.from([10, 20, 30, 40]).toString('base64');

    mapGeminiServerMessage(
      {
        sessionResumptionUpdate: {
          resumable: true,
          newHandle: 'FAKE_RESUME_HANDLE_MAP',
        },
        goAway: {
          timeLeft: '15s',
        },
        usageMetadata: {
          totalTokenCount: 100,
        },
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: audioBase64 } }],
          },
          turnComplete: true,
          interrupted: true,
        },
      },
      rec.handlers,
    );

    expect(rec.order).toEqual([
      'onResumeHandle',
      'onGoAway',
      'onUsage',
      'onAudio',
      'onTurnComplete',
    ]);
    expect(rec.resumeHandles).toEqual(['FAKE_RESUME_HANDLE_MAP']);
    expect(rec.goAways).toEqual([{ timeLeft: '15s' }]);
    expect(rec.usages).toEqual([{ promptTokenCount: null, totalTokens: 100 }]);
    expect(rec.audios).toEqual([new Uint8Array([10, 20, 30, 40])]);
    expect(rec.turnCompletes).toEqual([0]);
  });
});
