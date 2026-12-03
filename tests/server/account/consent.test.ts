import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createAccountRouter } from '../../../server/api/account.js';
import { createErrorHandler } from '../../../server/api/errors.js';
import { createAuthChain } from '../../../server/api/middleware/chain.js';
import { requireConsent } from '../../../server/api/middleware/consent.js';
import { CONSENT_VERSION, CONSENT_VERSION_CONFIRMED, RECORDING_CONSENT_TEXT } from '../../../server/config/consent.js';
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME, SESSION_MAX_AGE_SEC } from '../../../server/config/session.js';
import { AccountError } from '../../../server/modules/account/errors.js';
import { assertConsent, hasConsent } from '../../../server/modules/account/consent.js';
import { createTestEnv, TEST_CSRF_TOKEN } from '../../helpers/createTestEnv.js';
import { signUpReal } from '../../helpers/flows.js';
import { Timestamp } from 'firebase-admin/firestore';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PART1 = path.join(REPO_ROOT, 'docs', 'design', '원콜V2_업무지시서_v2.0_Part1_§0-§3.md');

/** Part1 §1.6 절의 첫 ```text 코드 블록 내용. */
function extractSpecConsentText(): string {
  const source = readFileSync(PART1, 'utf8');
  const section = source.slice(source.indexOf('### 1.6'));
  const match = /```text\n([\s\S]*?)\n```/.exec(section);
  if (!match) {
    throw new Error('§1.6 text block not found');
  }
  return match[1] as string;
}

describe('consent text (§1.6)', () => {
  it('is byte-for-byte the §1.6 code block of the work order, as one paragraph', () => {
    const spec = extractSpecConsentText();
    expect(spec.length).toBeGreaterThan(200);
    expect(RECORDING_CONSENT_TEXT).toBe(spec);
    expect(Buffer.from(RECORDING_CONSENT_TEXT, 'utf8').equals(Buffer.from(spec, 'utf8'))).toBe(true);
    expect(RECORDING_CONSENT_TEXT).not.toContain('\n');
  });

  it('covers the four required disclosures (acceptance 4)', () => {
    expect(RECORDING_CONSENT_TEXT).toContain('개인 구글 드라이브'); // 운영자 개인 드라이브 보관
    expect(RECORDING_CONSENT_TEXT).toContain('Google Gemini로 전송'); // Gemini 전송
    expect(RECORDING_CONSENT_TEXT).toContain('14일'); // 보관 기간
    expect(RECORDING_CONSENT_TEXT).toContain('계정을 삭제할 때까지 보관'); // 텍스트 보관 기간
    expect(RECORDING_CONSENT_TEXT).toContain('동의를 철회하거나 계정 삭제를 요청'); // 철회·삭제 방법
  });

  it('keeps the unconfirmed CONSENT_VERSION visibly pending until 찬식님 confirms it', () => {
    expect(CONSENT_VERSION.length).toBeGreaterThan(0);
    if (CONSENT_VERSION_CONFIRMED) {
      expect(CONSENT_VERSION).not.toMatch(/^PENDING/);
    } else {
      expect(CONSENT_VERSION).toMatch(/^PENDING-CONFIRMATION-/);
    }
  });
});

describe('assertConsent / hasConsent (call-API consent check)', () => {
  const consented = { recording_consent_at: Timestamp.fromMillis(1), recording_consent_version: CONSENT_VERSION };

  it('passes with consent to the current version', () => {
    expect(hasConsent(consented)).toBe(true);
    expect(() => assertConsent(consented)).not.toThrow();
  });

  it('throws CONSENT_REQUIRED without consent, after withdrawal, and for an older text version', () => {
    for (const account of [
      { recording_consent_at: null, recording_consent_version: null },
      { recording_consent_at: Timestamp.fromMillis(1), recording_consent_version: 'older-version' },
      { recording_consent_at: null, recording_consent_version: CONSENT_VERSION },
    ]) {
      expect(hasConsent(account)).toBe(false);
      try {
        assertConsent(account);
        expect.unreachable('assertConsent should throw');
      } catch (error) {
        expect(error).toBeInstanceOf(AccountError);
        expect((error as AccountError).code).toBe('CONSENT_REQUIRED');
      }
    }
  });
});

describe('acceptance 8: withdrawal and the call-API guard', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });

  /** S2-2 전까지 통화 API가 없으므로, 같은 인증 체인 + requireConsent를 단 시험용 통화 시작 라우트를 둔다. */
  async function appWithCallStub(env: ReturnType<typeof createTestEnv>): Promise<string> {
    const deps = { db: env.store, auth: env.auth, clock: env.clock };
    const app = express();
    app.use(express.json());
    app.use('/api', ...createAuthChain(deps), createAccountRouter(deps));
    app.post('/api/calls-stub', requireConsent, (_req, res) => {
      res.status(201).json({ call_id: 'stub' });
    });
    app.use(createErrorHandler(env.clock, () => undefined));
    const server: Server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('call start: 403 CONSENT_REQUIRED before consent, 201 after consent, 403 again after withdrawal (nulls, no withdrawn_at)', async () => {
    const env = createTestEnv();
    const setup = await signUpReal(env, 'u1', 'u1@example.test');
    await setup.close();
    const baseUrl = await appWithCallStub(env);
    const cookie = env.auth.issueSessionCookie({ uid: 'u1', email: 'u1@example.test' }, SESSION_MAX_AGE_SEC * 1000);
    const post = (route: string, body: unknown): Promise<Response> =>
      fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${cookie}; ${CSRF_COOKIE_NAME}=${TEST_CSRF_TOKEN}`,
          'X-CSRF-Token': TEST_CSRF_TOKEN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

    const never = await post('/api/calls-stub', {});
    expect(never.status).toBe(403);
    expect(await never.json()).toEqual({ error: 'CONSENT_REQUIRED', message_ko: expect.any(String) });

    expect((await post('/api/account/consent', { consent_version: CONSENT_VERSION })).status).toBe(204);
    expect((await post('/api/calls-stub', {})).status).toBe(201);

    env.store.resetWrites();
    expect((await post('/api/account/consent/withdraw', {})).status).toBe(204);
    expect(env.store.writes).toHaveLength(1);
    const account = env.store.peek('accounts/u1') as Record<string, unknown>;
    expect(account.recording_consent_at).toBeNull();
    expect(account.recording_consent_version).toBeNull();
    expect(Object.keys(env.store.writes[0]?.data ?? {}).sort()).toEqual(['recording_consent_at', 'recording_consent_version']);
    expect(account).not.toHaveProperty('withdrawn_at');

    const afterWithdraw = await post('/api/calls-stub', {});
    expect(afterWithdraw.status).toBe(403);
    expect(((await afterWithdraw.json()) as { error: string }).error).toBe('CONSENT_REQUIRED');
  });

  it('re-consent after withdrawal works and a consent recorded for an older text version no longer counts', async () => {
    const env = createTestEnv();
    const setup = await signUpReal(env, 'u1', 'u1@example.test');
    await setup.post('/api/account/consent', { consent_version: CONSENT_VERSION });
    await setup.post('/api/account/consent/withdraw', {});
    await setup.post('/api/account/consent', { consent_version: CONSENT_VERSION });
    expect(hasConsent(env.store.peek('accounts/u1') as never)).toBe(true);

    await env.store.update('accounts/u1', { recording_consent_version: 'older-version' });
    expect(hasConsent(env.store.peek('accounts/u1') as never)).toBe(false);
    await setup.close();
  });
});
