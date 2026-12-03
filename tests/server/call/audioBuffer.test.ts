import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GeminiStt, SttError, wavFromPcm } from '../../../server/adapters/stt/geminiTranscribe.js';
import { AudioBufferStore } from '../../../server/modules/call/audioBuffer.js';
import { constantPcm } from '../../helpers/audioFixtures.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const store = (): AudioBufferStore => {
  const dir = mkdtempSync(path.join(tmpdir(), 'onecall-buf-'));
  dirs.push(dir);
  return new AudioBufferStore(dir);
};
const CALL = '01HZZZZZZZZZZZZZZZZZZZZZZZ';

describe('CallAudioBuffer', () => {
  it('survives a "restart": a new store over the same directory loads the same frames, ordered by seq, deduped', async () => {
    const first = store();
    const buffer = first.forCall(CALL);
    buffer.appendUser(2, constantPcm(16_000, 100, 3), 1200);
    buffer.appendUser(0, constantPcm(16_000, 100, 1), 1000);
    buffer.appendUser(0, constantPcm(16_000, 100, 9), 1001); // 중복 seq는 먼저 온 것만
    buffer.appendAi(constantPcm(24_000, 100, 5), 1100);
    await buffer.flush();
    const reopened = new AudioBufferStore(first.baseDir).forCall(CALL);
    const loaded = await reopened.load();
    expect(loaded.userFrames.map((frame) => frame.seq)).toEqual([0, 2]);
    expect(loaded.userFrames[0]?.pcm.equals(constantPcm(16_000, 100, 1))).toBe(true);
    expect(loaded.aiSegments).toHaveLength(1);
    expect(loaded.hasServerBuffer).toBe(true);
  });

  it('a chunk is split by frame size and a seq the server already has is not replaced', async () => {
    const buffer = store().forCall(CALL);
    buffer.appendUser(1, constantPcm(16_000, 100, 11), 1000);
    await buffer.writeChunk(0, 3200, Buffer.concat([constantPcm(16_000, 100, 10), constantPcm(16_000, 100, 99), constantPcm(16_000, 100, 12)]));
    const loaded = await buffer.load();
    expect(loaded.userFrames.map((frame) => frame.seq)).toEqual([0, 1, 2]);
    expect(loaded.userFrames[1]?.pcm.equals(constantPcm(16_000, 100, 11))).toBe(true);
    expect(loaded.chunkFrames).toBe(2);
    expect(loaded.userFrames[0]?.recvMs).toBeNull();
  });

  it('remove() deletes the call directory and is safe to repeat', async () => {
    const s = store();
    const buffer = s.forCall(CALL);
    buffer.appendUser(0, constantPcm(16_000, 100, 1), 1);
    await buffer.flush();
    expect(await buffer.exists()).toBe(true);
    await s.remove(CALL);
    await s.remove(CALL);
    expect(await buffer.exists()).toBe(false);
  });
});

describe('GeminiStt (fake client)', () => {
  type Spy = { request?: { contents: Array<{ parts: Array<{ inlineData: { data: string } }> }> } };
  const client = (text: string, spy: Spy = {}) =>
    ({
      models: {
        generateContent: async (request: NonNullable<typeof spy.request>) => {
          spy.request = request;
          return { text, usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 10 } };
        },
      },
    }) as never;

  it('sends a single WAV of the user PCM and parses words, silences and cost', async () => {
    const spy: Spy = {};
    const stt = new GeminiStt(client(JSON.stringify({ words: [{ text: 'b', start_ms: 3000, end_ms: 3300 }, { text: 'a', start_ms: 0, end_ms: 400 }] }), spy));
    const pcm = constantPcm(16_000, 500, 1);
    const result = await stt.transcribeVerbatim({ pcm16k: pcm });
    expect(result.words.map((word) => word.text)).toEqual(['a', 'b']);
    expect(result.text).toBe('a b');
    expect(result.silences.length).toBeGreaterThan(0);
    expect(result.cost_usd).toBeGreaterThan(0);
    const parts = spy.request?.contents[0]?.parts ?? [];
    expect(Buffer.from(parts[0]?.inlineData.data ?? '', 'base64').equals(wavFromPcm(pcm, 16_000))).toBe(true);
  });

  it('empty audio returns no words without calling the model; mp3Path and bad JSON raise SttError', async () => {
    const spy: Spy = {};
    const stt = new GeminiStt(client('not json', spy));
    expect((await stt.transcribeVerbatim({ pcm16k: new Uint8Array(0) })).words).toEqual([]);
    expect(spy.request).toBeUndefined();
    await expect(stt.transcribeVerbatim({ mp3Path: '/x.mp3' })).rejects.toBeInstanceOf(SttError);
    await expect(stt.transcribeVerbatim({ pcm16k: constantPcm(16_000, 100, 1) })).rejects.toBeInstanceOf(SttError);
  });
});
