import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { constructed } = vi.hoisted(() => ({ constructed: [] as Array<{ apiKey?: string }> }));

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  return {
    ...actual,
    GoogleGenAI: class extends actual.GoogleGenAI {
      constructor(opts: { apiKey?: string }) {
        constructed.push({ apiKey: opts?.apiKey });
        super(opts);
      }
    },
  };
});

import {
  AISTUDIO_BUILD_USER_AGENT,
  createServerGoogleGenAI,
} from '../../../server/lib/genai.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const GENAI_SRC = path.join(ROOT, 'server/lib/genai.ts');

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
    // stubEnv sets empty string; helper treats '' as falsy via ||
  }
}

describe('server/lib/genai (AIS Update app helper)', () => {
  afterEach(() => {
    constructed.length = 0;
    vi.unstubAllEnvs();
  });

  it('keeps the AIS marker literals, User-Agent, and optional apiKey argument', () => {
    const src = fs.readFileSync(GENAI_SRC, 'utf8');
    expect(AISTUDIO_BUILD_USER_AGENT).toBe('aistudio-build');
    expect(src).toContain('process.env.GEMINI_API_KEY');
    expect(src).toContain('process.env.API_KEY');
    expect(src).toContain('User-Agent');
    expect(src).toContain('AISTUDIO_BUILD_USER_AGENT');
    expect(src).toContain('apiKey || process.env.GEMINI_API_KEY || process.env.API_KEY');
    // The helper itself does not read ONCALL_V2_GEMINI_API_KEY; call sites pass resolveGeminiApiKey().
    expect(src).not.toContain('ONCALL_V2_GEMINI_API_KEY');
  });

  it('constructs a 2.x client from a passed apiKey (no network)', () => {
    isolateKeyEnv();
    const ai = createServerGoogleGenAI('FAKE_KEY_FOR_SHAPE_TEST');
    expect(typeof ai.models.generateContent).toBe('function');
    expect(typeof ai.live.connect).toBe('function');
    expect(constructed.at(-1)?.apiKey).toBe('FAKE_KEY_FOR_SHAPE_TEST');
  });

  it('uses GEMINI_API_KEY then API_KEY when apiKey is omitted or empty, and accepts a missing key (no network)', () => {
    isolateKeyEnv();
    vi.stubEnv('GEMINI_API_KEY', 'FAKE_GEMINI_ONLY');
    createServerGoogleGenAI();
    expect(constructed.at(-1)?.apiKey).toBe('FAKE_GEMINI_ONLY');

    isolateKeyEnv();
    vi.stubEnv('API_KEY', 'FAKE_API_ONLY');
    createServerGoogleGenAI('');
    expect(constructed.at(-1)?.apiKey).toBe('FAKE_API_ONLY');

    isolateKeyEnv();
    vi.stubEnv('GEMINI_API_KEY', 'FAKE_GEMINI_WINS');
    vi.stubEnv('API_KEY', 'FAKE_API_SHOULD_LOSE');
    createServerGoogleGenAI();
    expect(constructed.at(-1)?.apiKey).toBe('FAKE_GEMINI_WINS');

    isolateKeyEnv();
    createServerGoogleGenAI();
    expect(constructed.at(-1)?.apiKey).toBe('');
  });
});
