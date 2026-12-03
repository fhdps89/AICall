import { describe, expect, it } from 'vitest';
import {
  GEMINI_API_KEY_AIS_CONVENTION_ENV_NAMES,
  GEMINI_API_KEY_FALLBACK_ENV_NAME,
  GEMINI_API_KEY_PREFERRED_ENV_NAME,
  resolveGeminiApiKey,
  SPIKE_MODEL_IDS,
} from '../../../spikes/s0-1/models.js';

const PREFERRED = 'FAKE_ONCALL_V2_GEMINI_API_KEY_MODELS_TEST';
const FALLBACK = 'FAKE_GEMINI_API_KEY_MODELS_TEST';
const AIS_API_KEY = 'FAKE_AIS_API_KEY_MODELS_TEST';

describe('resolveGeminiApiKey', () => {
  it('prefers ONCALL_V2_GEMINI_API_KEY when both names are set', () => {
    expect(
      resolveGeminiApiKey({
        [GEMINI_API_KEY_PREFERRED_ENV_NAME]: PREFERRED,
        [GEMINI_API_KEY_FALLBACK_ENV_NAME]: FALLBACK,
        API_KEY: AIS_API_KEY,
        GOOGLE_API_KEY: 'FAKE_GOOGLE_API_KEY_MODELS_TEST',
      }),
    ).toEqual({ envName: GEMINI_API_KEY_PREFERRED_ENV_NAME, apiKey: PREFERRED });
  });

  it('falls back to GEMINI_API_KEY when the preferred name is missing or blank', () => {
    expect(
      resolveGeminiApiKey({
        [GEMINI_API_KEY_PREFERRED_ENV_NAME]: '  ',
        [GEMINI_API_KEY_FALLBACK_ENV_NAME]: ` ${FALLBACK} `,
      }),
    ).toEqual({ envName: GEMINI_API_KEY_FALLBACK_ENV_NAME, apiKey: FALLBACK });
  });

  it('returns null when both names are missing or blank', () => {
    expect(resolveGeminiApiKey({})).toBeNull();
    expect(
      resolveGeminiApiKey({
        [GEMINI_API_KEY_PREFERRED_ENV_NAME]: '',
        [GEMINI_API_KEY_FALLBACK_ENV_NAME]: '\t',
      }),
    ).toBeNull();
  });

  it('falls back to AIS convention names after the preferred and GEMINI_API_KEY names', () => {
    expect(
      resolveGeminiApiKey({
        [GEMINI_API_KEY_FALLBACK_ENV_NAME]: '  ',
        API_KEY: ` ${AIS_API_KEY} `,
        GOOGLE_API_KEY: 'FAKE_GOOGLE_API_KEY_MODELS_TEST',
      }),
    ).toEqual({ envName: 'API_KEY', apiKey: AIS_API_KEY });
    expect(
      resolveGeminiApiKey({
        GOOGLE_API_KEY: 'FAKE_GOOGLE_API_KEY_MODELS_TEST',
        GOOGLE_GENAI_API_KEY: 'FAKE_GOOGLE_GENAI_API_KEY_MODELS_TEST',
      }),
    ).toEqual({ envName: 'GOOGLE_API_KEY', apiKey: 'FAKE_GOOGLE_API_KEY_MODELS_TEST' });
    expect(
      resolveGeminiApiKey({
        GOOGLE_GENAI_API_KEY: 'FAKE_GOOGLE_GENAI_API_KEY_MODELS_TEST',
      }),
    ).toEqual({
      envName: 'GOOGLE_GENAI_API_KEY',
      apiKey: 'FAKE_GOOGLE_GENAI_API_KEY_MODELS_TEST',
    });
    expect(GEMINI_API_KEY_AIS_CONVENTION_ENV_NAMES).toEqual([
      'API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_GENAI_API_KEY',
    ]);
  });
});

describe('SPIKE_MODEL_IDS', () => {
  it('uses gemini-4-live for the live engine and leaves STT and TTS unchanged', () => {
    expect(SPIKE_MODEL_IDS.live).toBe('gemini-4-live');
    expect(SPIKE_MODEL_IDS.transcribe).toBe('gemini-3.5-transcribe');
    expect(SPIKE_MODEL_IDS.flash).toBe('gemini-3.8-flash');
    expect(SPIKE_MODEL_IDS.ttsFlex).toBe('gemini-3.8-flash-tts');
  });
});

