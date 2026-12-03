import { z } from 'zod';

const EmailInputSchema = z.string().trim().toLowerCase().email().max(254);

/** 앞뒤 공백을 지우고 소문자로 바꾼 이메일. 형식이 틀리면 null. 비교·문서 키는 항상 이 값을 쓴다. */
export function normalizeEmail(raw: unknown): string | null {
  const parsed = EmailInputSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
