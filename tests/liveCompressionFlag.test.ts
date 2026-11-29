import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  LIVE_COMPRESSION_DEFAULT,
  LIVE_COMPRESSION_EXPERIMENT,
  LIVE_COMPRESSION_TARGET_TOKENS,
  LIVE_COMPRESSION_TRIGGER_TOKENS,
  buildLiveContextWindowCompression,
  resolveLiveCompression,
} from '../src/config/liveCompression.ts';

test('CL-10: nothing set -> 12k/6k, exactly as before (no A/B arm switched on by default)', () => {
  assert.deepEqual(LIVE_COMPRESSION_DEFAULT, { trigger: 12_000, target: 6_000 });
  assert.deepEqual(LIVE_COMPRESSION_EXPERIMENT, { trigger: 24_000, target: 12_000 });
  assert.deepEqual(resolveLiveCompression({}), { trigger: 12_000, target: 6_000 });
  assert.deepEqual(resolveLiveCompression({ profile: '' }), { trigger: 12_000, target: 6_000 });
  assert.deepEqual(resolveLiveCompression({ profile: 'control' }), { trigger: 12_000, target: 6_000 });
  assert.equal(LIVE_COMPRESSION_TRIGGER_TOKENS, 12_000);
  assert.equal(LIVE_COMPRESSION_TARGET_TOKENS, 6_000);
});

test('CL-10: profile experiment / 24k selects 24k/12k; explicit trigger+target override; invalid values fall back to the default', () => {
  assert.deepEqual(resolveLiveCompression({ profile: 'experiment' }), { trigger: 24_000, target: 12_000 });
  assert.deepEqual(resolveLiveCompression({ profile: ' 24K ' }), { trigger: 24_000, target: 12_000 });
  assert.deepEqual(resolveLiveCompression({ trigger: '20000', target: '10000' }), { trigger: 20_000, target: 10_000 });
  assert.deepEqual(resolveLiveCompression({ profile: 'experiment', trigger: '16000', target: '8000' }), { trigger: 16_000, target: 8_000 });
  const def = { trigger: 12_000, target: 6_000 };
  assert.deepEqual(resolveLiveCompression({ trigger: '20000' }), def, 'both are needed');
  assert.deepEqual(resolveLiveCompression({ trigger: '8000', target: '9000' }), def, 'target must be below trigger');
  assert.deepEqual(resolveLiveCompression({ trigger: '999', target: '500' }), def, 'trigger too small');
  assert.deepEqual(resolveLiveCompression({ trigger: '999999', target: '500000' }), def, 'trigger too large');
  assert.deepEqual(resolveLiveCompression({ trigger: 'abc', target: '6000' }), def);
  assert.deepEqual(resolveLiveCompression({ trigger: '12e3', target: '6000' }), def);
  assert.deepEqual(resolveLiveCompression({ profile: 'experiment', trigger: 'x', target: 'y' }), def, 'bad override: default, not the experiment');
});

test('CL-10: the environment flag reaches the module constants and the wire config (server relay)', () => {
  const run = (env: Record<string, string>) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ['--import', 'tsx', '-e', "import('./src/config/liveCompression.ts').then((m)=>console.log(JSON.stringify({t:m.LIVE_COMPRESSION_TRIGGER_TOKENS,g:m.LIVE_COMPRESSION_TARGET_TOKENS,w:m.buildLiveContextWindowCompression(),a:m.LIVE_COMPRESSED_CONTEXT_AVG_TOKENS})))"],
        { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' }
      ).trim()
    );
  const exp = run({ LIVE_COMPRESSION_PROFILE: 'experiment' });
  assert.equal(exp.t, 24_000);
  assert.equal(exp.g, 12_000);
  assert.deepEqual(exp.w, { triggerTokens: '24000', slidingWindow: { targetTokens: '12000' } });
  assert.equal(exp.a, 18_000);
  const custom = run({ LIVE_COMPRESSION_TRIGGER_TOKENS: '18000', LIVE_COMPRESSION_TARGET_TOKENS: '9000' });
  assert.deepEqual(custom.w, { triggerTokens: '18000', slidingWindow: { targetTokens: '9000' } });
  const none = run({});
  assert.deepEqual(none.w, buildLiveContextWindowCompression());
  assert.deepEqual(none.w, { triggerTokens: '12000', slidingWindow: { targetTokens: '6000' } });
});
