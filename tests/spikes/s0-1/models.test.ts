import { describe, expect, it } from 'vitest';
import {
  GEMINI_API_KEY_FALLBACK_ENV_NAME,
  GEMINI_API_KEY_PREFERRED_ENV_NAME,
  resolveGeminiApiKey,
} from '../../../spikes/s0-1/models.js';

const PREFERRED = 'FAKE_ONCALL_V2_GEMINI_API_KEY_MODELS_TEST';
const FALLBACK = 'FAKE_GEMINI_API_KEY_MODELS_TEST';

describe('resolveGeminiApiKey', () => {
  it('prefers ONCALL_V2_GEMINI_API_KEY when both names are set', () => {
    expect(
      resolveGeminiApiKey({
        [GEMINI_API_KEY_PREFERRED_ENV_NAME]: PREFERRED,
        [GEMINI_API_KEY_FALLBACK_ENV_NAME]: FALLBACK,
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
});
