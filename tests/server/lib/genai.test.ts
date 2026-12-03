import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AISTUDIO_BUILD_USER_AGENT,
  createServerGoogleGenAI,
} from '../../../server/lib/genai.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const GENAI_SRC = path.join(ROOT, 'server/lib/genai.ts');

describe('server/lib/genai (AIS Update app helper)', () => {
  it('keeps the AIS marker literals, User-Agent, and optional apiKey argument', () => {
    const src = fs.readFileSync(GENAI_SRC, 'utf8');
    expect(AISTUDIO_BUILD_USER_AGENT).toBe('aistudio-build');
    expect(src).toContain("process.env.GEMINI_API_KEY");
    expect(src).toContain("process.env.API_KEY");
    expect(src).toContain("User-Agent");
    expect(src).toContain('AISTUDIO_BUILD_USER_AGENT');
    expect(src).toContain('apiKey || process.env.GEMINI_API_KEY || process.env.API_KEY');
    // The helper itself does not read ONCALL_V2_GEMINI_API_KEY; call sites pass resolveGeminiApiKey().
    expect(src).not.toContain('ONCALL_V2_GEMINI_API_KEY');
  });

  it('constructs a 2.x client from a passed apiKey (no network)', () => {
    const ai = createServerGoogleGenAI('FAKE_KEY_FOR_SHAPE_TEST');
    expect(typeof ai.models.generateContent).toBe('function');
    expect(typeof ai.live.connect).toBe('function');
  });
});
