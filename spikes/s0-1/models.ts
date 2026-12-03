import type { EnvMap } from '../../server/config/env.js';

// Preferred custom AIS secret first: reserved GEMINI_API_KEY may not reach a published AIS server.
export const GEMINI_API_KEY_PREFERRED_ENV_NAME = 'ONCALL_V2_GEMINI_API_KEY';
export const GEMINI_API_KEY_FALLBACK_ENV_NAME = 'GEMINI_API_KEY';
/**
 * Extra names AI Studio / Cloud Run inject for the Gemini key, after the preferred
 * custom name and GEMINI_API_KEY. Official Build docs
 * (https://aistudio.google.com/docs/aistudio-build-mode): "Your GEMINI_API_KEY is
 * set up for you" on the server. Classic AIS apps and the last successful v2.10.0
 * republish (`backup/v2.10.0-pre-v2-20261203` server.ts GEMINI_KEY_NAMES) also
 * list API_KEY, GOOGLE_API_KEY, and GOOGLE_GENAI_API_KEY.
 */
export const GEMINI_API_KEY_AIS_CONVENTION_ENV_NAMES = [
  'API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_API_KEY',
] as const;
export const GEMINI_API_KEY_ENV_NAMES = [
  GEMINI_API_KEY_PREFERRED_ENV_NAME,
  GEMINI_API_KEY_FALLBACK_ENV_NAME,
  ...GEMINI_API_KEY_AIS_CONVENTION_ENV_NAMES,
] as const;

/** Fallback secret name. Prefer resolveGeminiApiKey() for lookups. */
export const GEMINI_API_KEY_ENV_NAME = GEMINI_API_KEY_FALLBACK_ENV_NAME;

export function resolveGeminiApiKey(env: EnvMap): { envName: string; apiKey: string } | null {
  for (const envName of GEMINI_API_KEY_ENV_NAMES) {
    const raw = env[envName];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return { envName, apiKey: raw.trim() };
    }
  }
  return null;
}

/**
 * Literal process.env.GEMINI_API_KEY / process.env.API_KEY reads so the AIS
 * Republish scanner can see the recommended server-side pattern (templates use
 * `new GoogleGenAI({ apiKey: process.env.API_KEY })`). Prefer
 * resolveGeminiApiKey() for lookups; this is a last-resort read of process.env.
 */
export function aisInjectedGeminiApiKeyFromProcessEnv(): string | undefined {
  const fromGemini = process.env.GEMINI_API_KEY;
  const fromApiKey = process.env.API_KEY;
  const fromGoogle = process.env.GOOGLE_API_KEY;
  const fromGenai = process.env.GOOGLE_GENAI_API_KEY;
  for (const raw of [fromGemini, fromApiKey, fromGoogle, fromGenai]) {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim();
    }
  }
  return undefined;
}

export const SPIKE_MODEL_IDS = {
  live: 'gemini-3.8-live', // TODO(S0-1): confirm
  transcribe: 'gemini-3.5-transcribe', // TODO(S0-1): confirm
  flash: 'gemini-3.8-flash', // TODO(S0-1): confirm
  ttsFlex: 'gemini-3.8-flash-tts', // TODO(S0-1): confirm TTS model ID & Flex tier
} as const;

export const TTS_SAMPLE_ENGLISH_TEXT =
  'Hello! Yesterday you wanted to say that your flight was delayed, so let us practice saying it naturally today.';
