import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GoogleGenAI } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServerGoogleGenAI } from '../../../server/lib/genai.js';
import { buildGeminiConnectLive, createModelProber } from '../../../spikes/s0-1/main.js';
import { resolveGeminiApiKey } from '../../../spikes/s0-1/models.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const KEY_ENV_NAMES = [
  'ONCALL_V2_GEMINI_API_KEY',
  'GEMINI_API_KEY',
  'API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_API_KEY',
] as const;

function isolateKeyEnv(): void {
  for (const name of KEY_ENV_NAMES) {
    vi.stubEnv(name, '');
  }
}

describe('V2 call sites pass resolveGeminiApiKey() into the AIS helper', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps the preferred-key wiring in main.ts, server.ts, and golden-run.ts', () => {
    const mainSrc = fs.readFileSync(path.join(ROOT, 'spikes/s0-1/main.ts'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(ROOT, 'spikes/s0-1/server.ts'), 'utf8');
    const goldenSrc = fs.readFileSync(path.join(ROOT, 'spikes/s0-3/golden-run.ts'), 'utf8');
    expect(mainSrc).toContain('const resolvedKey = resolveGeminiApiKey(process.env)');
    expect(mainSrc).toContain('connectLive: buildGeminiConnectLive(apiKey)');
    expect(serverSrc).toContain('deps.probeModels(resolvedKey.apiKey)');
    expect(goldenSrc).toContain('const resolvedKey = resolveGeminiApiKey(process.env)');
    expect(goldenSrc).toContain('const ai = createServerGoogleGenAI(apiKey)');
  });

  it('passes ONCALL_V2_GEMINI_API_KEY through resolveGeminiApiKey into createServerGoogleGenAI, createModelProber, and buildGeminiConnectLive (no network)', () => {
    isolateKeyEnv();
    vi.stubEnv('ONCALL_V2_GEMINI_API_KEY', 'FAKE_PREFERRED_V2_KEY');
    vi.stubEnv('GEMINI_API_KEY', 'FAKE_FALLBACK_GEMINI_KEY');
    const resolved = resolveGeminiApiKey(process.env);
    expect(resolved).toEqual({ envName: 'ONCALL_V2_GEMINI_API_KEY', apiKey: 'FAKE_PREFERRED_V2_KEY' });

    const seen: string[] = [];
    const recordClient = (apiKey: string): GoogleGenAI => {
      seen.push(apiKey);
      return createServerGoogleGenAI(apiKey);
    };

    // golden-run.ts: apiKey = resolvedKey.apiKey; createServerGoogleGenAI(apiKey)
    const apiKey = resolved!.apiKey || process.env.GEMINI_API_KEY || process.env.API_KEY || '';
    recordClient(apiKey);

    // spikes/s0-1/server.ts: probeModels(resolvedKey.apiKey) → createModelProber's createClient(apiKey)
    const clock = { now: () => new Date('2026-12-03T01:59:00.000Z') };
    void createModelProber(clock, recordClient)(resolved!.apiKey);

    // buildOptionalLiveRelayDeps: buildGeminiConnectLive(apiKey)
    void buildGeminiConnectLive(resolved!.apiKey, recordClient);

    expect(seen).toEqual(['FAKE_PREFERRED_V2_KEY', 'FAKE_PREFERRED_V2_KEY', 'FAKE_PREFERRED_V2_KEY']);
    expect(seen).not.toContain('FAKE_FALLBACK_GEMINI_KEY');
  });
});
