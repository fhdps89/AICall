import type { Request, Response } from 'express';
import { Type, type GoogleGenAI } from '@google/genai';
import { apiError, noKey } from './errors.ts';

export const MEANING_KO_MAX_ITEMS = 20;
export const MEANING_KO_MAX_FIELD_CHARS = 200;

export interface MeaningKoItem {
  id: string;
  naturalPhrase: string;
  reason: string;
}

export type MeaningKoValidationResult =
  | { ok: true; items: MeaningKoItem[] }
  | { ok: false; error: string };

function clipField(value: unknown, fallback = ''): string {
  if (typeof value === 'string') {
    return value.slice(0, MEANING_KO_MAX_FIELD_CHARS);
  }
  return fallback;
}

/**
 * Validates and truncates `/api/quiz/meaning-ko` request items.
 * Rejects non-arrays, empty arrays, and arrays exceeding 20 items; caps string fields at 200 chars.
 */
export function normalizeMeaningKoItems(rawItems: unknown): MeaningKoValidationResult {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { ok: false, error: 'items array is required' };
  }
  if (rawItems.length > MEANING_KO_MAX_ITEMS) {
    return { ok: false, error: `items must not exceed ${MEANING_KO_MAX_ITEMS}` };
  }

  const items: MeaningKoItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'Each item must be an object' };
    }
    const obj = raw as Record<string, unknown>;
    const id =
      typeof obj.id === 'string'
        ? obj.id.slice(0, MEANING_KO_MAX_FIELD_CHARS)
        : obj.id == null
          ? ''
          : String(obj.id).slice(0, MEANING_KO_MAX_FIELD_CHARS);
    items.push({
      id,
      naturalPhrase: clipField(obj.naturalPhrase),
      reason: clipField(obj.reason),
    });
  }
  return { ok: true, items };
}

export interface QuizMeaningKoDeps {
  createGenAI: () => GoogleGenAI | null;
  model: string;
}

export async function handleQuizMeaningKo(
  req: Request,
  res: Response,
  deps: QuizMeaningKoDeps,
): Promise<void> {
  const validated = normalizeMeaningKoItems(req.body?.items);
  if (!validated.ok) {
    res.status(400).json({ ok: false, error: validated.error });
    return;
  }

  const ai = deps.createGenAI();
  if (!ai) {
    noKey(res);
    return;
  }

  try {
    const listStr = validated.items
      .map((it, idx) => `${idx + 1}. [ID: ${it.id}] "${it.naturalPhrase}" (참고 이유: ${it.reason || ''})`)
      .join('\n');
    const prompt = `각 영어 표현을 학습용 플래시카드 앞면에 들어갈 자연스럽고 간결한 한국어 뜻(1문장 또는 짧은 구)으로 번역해 주세요.

목록:
${listStr}

각 항목의 id와 간결한 한국어 뜻(meaningKo)을 반환하세요.`;

    const response = await ai.models.generateContent({
      model: deps.model,
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            meanings: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING },
                  meaningKo: { type: Type.STRING },
                },
                required: ['id', 'meaningKo'],
              },
            },
          },
          required: ['meanings'],
        },
      },
    });

    const parsed = JSON.parse(response.text?.trim() || '{"meanings":[]}');
    res.json({
      ok: true,
      meanings: parsed.meanings || [],
    });
  } catch (err: any) {
    console.error('Quiz meaning generation error:', err);
    apiError(res, 500, 'QUIZ_FAILED', '한국어 뜻을 만들지 못했어요.');
  }
}
