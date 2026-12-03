import { GoogleGenAI } from '@google/genai';

export const AISTUDIO_BUILD_USER_AGENT = 'aistudio-build';

export function createServerGoogleGenAI(apiKey?: string): GoogleGenAI {
  const key = apiKey || process.env.GEMINI_API_KEY || process.env.API_KEY || '';
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: {
        'User-Agent': AISTUDIO_BUILD_USER_AGENT,
      },
    },
  });
}
