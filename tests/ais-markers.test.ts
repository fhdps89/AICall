import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GenerateContentResponse,
  GoogleGenAI,
  Modality,
  type GenerateContentParameters,
  type LiveConnectParameters,
  type Session,
} from '@google/genai';
import { describe, expect, it } from 'vitest';
import { SPIKE_MODEL_IDS, TTS_SAMPLE_ENGLISH_TEXT } from '../spikes/s0-1/models.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AIS_APP_ID = '1bc322d0-1646-4556-a8fb-a70e9638dc34';

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')) as Record<string, unknown>;
}

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'tests', 'docs', 'coverage']);
const CODE_EXT = new Set(['.ts', '.js', '.mjs', '.cjs', '.html']);

function listCodeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) {
        out.push(...listCodeFiles(full));
      }
    } else if (CODE_EXT.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// sha256 of the two files in tag v2.10.0-final (b167296) under .aistudio/artifacts/brain/<AIS_APP_ID>/
const AISTUDIO_HASHES: Record<string, string> = {
  'implementation_plan.md': 'e0c5aa5bf66209dec7a45e9cec69196ddc78481159911b2440515575a129c934',
  'implementation_plan.md.metadata.json': '805703f277b45937040181757f2c2190efd7b4818a638174888d25643cd0facb',
};

describe('AIS app markers and SDK major', () => {
  it('declares @google/genai ^2.24.0 and installs a 2.x SDK (same major as the v2.10.0 tree that published cleanly)', () => {
    const pkg = readJson('package.json') as { dependencies: Record<string, string> };
    expect(pkg.dependencies['@google/genai']).toBe('^2.24.0');
    const installed = readJson('node_modules/@google/genai/package.json') as { version: string };
    expect(String(installed.version).split('.')[0]).toBe('2');
  });

  it('locks @google/genai at exactly 2.24.0 (the version the v2.10.0 tree resolved)', () => {
    const lock = readJson('package-lock.json') as { packages: Record<string, { version: string }> };
    expect(lock.packages['node_modules/@google/genai']?.version).toBe('2.24.0');
    const installed = readJson('node_modules/@google/genai/package.json') as { version: string };
    expect(installed.version).toBe('2.24.0');
  });

  it('constructs the 2.x client with an apiKey and exposes the calls V2 uses (no network)', () => {
    const ai = new GoogleGenAI({ apiKey: 'FAKE_KEY_FOR_SHAPE_TEST' });
    expect(typeof ai.models.generateContent).toBe('function');
    expect(typeof ai.live.connect).toBe('function');
  });

  it('accepts the generateContent and live.connect argument shapes V2 actually passes (no network)', async () => {
    // Argument objects match spikes/s0-1/main.ts (createModelProber, buildGeminiConnectLive).
    // Typed as 2.x SDK parameters so a signature change fails typecheck, not just typeof.
    const flashProbe: GenerateContentParameters = {
      model: SPIKE_MODEL_IDS.flash,
      contents: 'Reply with OK.',
    };
    const transcribeProbe: GenerateContentParameters = {
      model: SPIKE_MODEL_IDS.transcribe,
      contents: [
        { text: 'Transcribe verbatim.' },
        { inlineData: { mimeType: 'audio/wav', data: 'AAAA' } },
      ],
    };
    const ttsProbe: GenerateContentParameters = {
      model: SPIKE_MODEL_IDS.ttsFlex,
      contents: TTS_SAMPLE_ENGLISH_TEXT,
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: 'Kore' },
          },
        },
      },
    };
    const liveProbe: LiveConnectParameters = {
      model: SPIKE_MODEL_IDS.live,
      callbacks: {
        onmessage: () => {
          /* no-op, same as the connection smoke probe */
        },
      },
    };
    const liveSession: LiveConnectParameters = {
      model: SPIKE_MODEL_IDS.live,
      config: {
        responseModalities: [Modality.AUDIO],
        sessionResumption: {},
        contextWindowCompression: {
          triggerTokens: '12000',
          slidingWindow: { targetTokens: '6000' },
        },
      },
      callbacks: {
        onmessage: () => undefined,
        onerror: () => undefined,
        onclose: () => undefined,
      },
    };

    const ai = new GoogleGenAI({ apiKey: 'FAKE_KEY_FOR_SHAPE_TEST' });
    const contentCalls: GenerateContentParameters[] = [];
    const liveCalls: LiveConnectParameters[] = [];
    const sessionStub = {
      close: () => undefined,
      sendRealtimeInput: () => undefined,
      sendClientContent: () => undefined,
    };

    ai.models.generateContent = (async (params: GenerateContentParameters) => {
      contentCalls.push(params);
      return new GenerateContentResponse();
    }) as typeof ai.models.generateContent;
    ai.live.connect = (async (params: LiveConnectParameters) => {
      liveCalls.push(params);
      return sessionStub as unknown as Session;
    }) as typeof ai.live.connect;

    await ai.models.generateContent(flashProbe);
    await ai.models.generateContent(transcribeProbe);
    await ai.models.generateContent(ttsProbe);
    const session = await ai.live.connect(liveProbe);
    session.close();
    session.sendRealtimeInput({
      audio: { data: 'AAAA', mimeType: 'audio/pcm;rate=16000' },
    });
    const live = await ai.live.connect(liveSession);
    live.sendClientContent({ turns: [{ role: 'user', parts: [{ text: 'hi' }] }], turnComplete: true });

    expect(contentCalls).toEqual([flashProbe, transcribeProbe, ttsProbe]);
    expect(liveCalls).toEqual([liveProbe, liveSession]);
    expect(liveCalls[1]?.config?.contextWindowCompression).toEqual({
      triggerTokens: '12000',
      slidingWindow: { targetTokens: '6000' },
    });
    expect(liveCalls[1]?.config?.responseModalities).toEqual([Modality.AUDIO]);
  });

  it('keeps metadata.json with the server-side Gemini capability', () => {
    const meta = readJson('metadata.json') as { capabilities: string[] };
    expect(meta.capabilities).toEqual(['MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API']);
  });

  it('keeps the .aistudio artifacts directory for this AIS app id', () => {
    const dir = path.join(ROOT, '.aistudio', 'artifacts', 'brain', AIS_APP_ID);
    for (const [name, expected] of Object.entries(AISTUDIO_HASHES)) {
      const file = path.join(dir, name);
      expect(fs.existsSync(file), name).toBe(true);
      expect(sha256(file), name).toBe(expected);
    }
  });

  it('does not read process.env.FIREBASE_PROJECT_ID or other FIREBASE_* project variables (only FIREBASE_SERVICE_ACCOUNT_JSON is allowed)', () => {
    const files = listCodeFiles(ROOT);
    expect(files.length).toBeGreaterThan(5);
    expect(files.some((f) => f.endsWith(`${path.sep}server.ts`) && path.dirname(f) === ROOT)).toBe(true);
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      const hits = [...text.matchAll(/process\.env\.(FIREBASE_[A-Z0-9_]+)/g)].map((m) => m[1]);
      for (const name of hits) {
        expect(name, `${path.relative(ROOT, file)} reads ${name}`).toBe('FIREBASE_SERVICE_ACCOUNT_JSON');
      }
    }
  });

  it('client-sdk-write.ts exits 1 with a missing-argument line when no config file path is given and ignores FIREBASE_PROJECT_ID', () => {
    const tsx = path.join(ROOT, 'node_modules', '.bin', 'tsx');
    const env = { ...process.env, FIREBASE_PROJECT_ID: 'FAKE_PROJECT_ID_SHOULD_BE_IGNORED' };
    const res = spawnSync(tsx, ['spikes/s0-1/client-sdk-write.ts'], { cwd: ROOT, env, encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('CLIENT_WRITE_MISSING_ARG');
    expect(res.stdout).not.toContain('FAKE_PROJECT_ID_SHOULD_BE_IGNORED');
  });

  it('client-sdk-write.ts exits 1 with INVALID_FIREBASE_WEB_CONFIG_FILE for a missing file path', () => {
    const tsx = path.join(ROOT, 'node_modules', '.bin', 'tsx');
    const res = spawnSync(tsx, ['spikes/s0-1/client-sdk-write.ts', path.join(ROOT, 'does-not-exist.json')], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('INVALID_FIREBASE_WEB_CONFIG_FILE');
  });
});
