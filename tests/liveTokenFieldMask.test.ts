import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GoogleGenAI } from '@google/genai';
import { buildLiveTokenConfig } from '../server/liveToken.ts';
import { LIVE_MODEL } from '../src/config/models.ts';

// 12/1 12:03 KST call: the tutor knew neither today's lesson nor the English-only rule. The direct path's token was
// created with liveConnectConstraints and no lockAdditionalFields, so the API used the token's setup (model only)
// and ignored the client's setup message, systemInstruction included. These tests run the real SDK request builder
// with fetch stubbed (no network).

async function tokenRequestBody(config: Record<string, unknown>): Promise<Record<string, unknown>> {
  const realFetch = globalThis.fetch;
  let body: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    body = JSON.parse(String(init?.body ?? '{}'));
    return new Response(JSON.stringify({ name: 'auth_tokens/test' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const ai = new GoogleGenAI({ apiKey: 'test-key', apiVersion: 'v1alpha', httpOptions: { apiVersion: 'v1alpha' } });
    await (ai as any).authTokens.create({ config });
  } finally {
    globalThis.fetch = realFetch;
  }
  return body;
}

test('token request locks only the model (fieldMask "model"), so the client setup still applies', async () => {
  const body = await tokenRequestBody(buildLiveTokenConfig(LIVE_MODEL, Date.UTC(2026, 11, 1)));
  assert.deepEqual(body.bidiGenerateContentSetup, { model: `models/${LIVE_MODEL}` });
  assert.equal(body.fieldMask, 'model');
  assert.equal(body.uses, 1);
});

test('regression: the 11/30 config (constraints, no lockAdditionalFields) sent no fieldMask = whole setup locked', async () => {
  const { lockAdditionalFields: _drop, ...old } = buildLiveTokenConfig(LIVE_MODEL, Date.UTC(2026, 11, 1));
  const body = await tokenRequestBody(old);
  assert.ok(body.bidiGenerateContentSetup);
  assert.equal(body.fieldMask, undefined);
});

test('token expiry stays 30 min (use) and 60 s (new session)', () => {
  const now = Date.UTC(2026, 11, 1, 3, 0, 0);
  const c = buildLiveTokenConfig(LIVE_MODEL, now);
  assert.equal(c.expireTime, new Date(now + 30 * 60 * 1000).toISOString());
  assert.equal(c.newSessionExpireTime, new Date(now + 60 * 1000).toISOString());
  assert.deepEqual(c.lockAdditionalFields, []);
});

test('server token endpoint uses buildLiveTokenConfig (no inline constraints without lockAdditionalFields)', () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  assert.match(src, /authTokens\.create\(\{\s*config: buildLiveTokenConfig\(LIVE_MODEL, now\)/);
  assert.doesNotMatch(src, /liveConnectConstraints:\s*\{\s*model: LIVE_MODEL\s*\}/);
});
