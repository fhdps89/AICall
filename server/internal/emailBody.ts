import { z } from 'zod';
import { validationFailed } from '../api/errors.js';
import { normalizeEmail } from '../modules/account/email.js';

/** 내부 API 본문 `{email}` 검증: 형식이 틀리면 400, 맞으면 소문자로 정규화한 값. */
const EmailBodySchema = z.object({ email: z.string() }).strict();

export function parseEmailBody(body: unknown): string {
  const parsed = EmailBodySchema.safeParse(body);
  const emailLower = parsed.success ? normalizeEmail(parsed.data.email) : null;
  if (emailLower === null) {
    throw validationFailed('이메일 형식이 올바르지 않습니다.');
  }
  return emailLower;
}

