import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FEED_DELIVERY_CUTOFF_MIN_KST,
  isAfterFeedDeliveryCutoffKst,
} from '../src/services/feed/feedCutoff.ts';

const root = path.resolve(import.meta.dirname, '..');

test('isAfterFeedDeliveryCutoffKst checks 07:30 KST boundary and UTC date rollover', () => {
  assert.equal(FEED_DELIVERY_CUTOFF_MIN_KST, 7 * 60 + 30);

  // 2026-11-28T22:29:59.000Z === 2026-11-29 07:29:59 KST (before cutoff)
  const kst0729 = Date.parse('2026-11-28T22:29:59.000Z');
  assert.equal(isAfterFeedDeliveryCutoffKst(kst0729), false);
  assert.equal(isAfterFeedDeliveryCutoffKst(new Date(kst0729)), false);

  // 2026-11-28T22:30:00.000Z === 2026-11-29 07:30:00 KST (at cutoff, across UTC midnight)
  const kst0730 = Date.parse('2026-11-28T22:30:00.000Z');
  assert.equal(isAfterFeedDeliveryCutoffKst(kst0730), true);
  assert.equal(isAfterFeedDeliveryCutoffKst(new Date(kst0730)), true);

  // 2026-11-29T12:00:00.000Z === 2026-11-29 21:00:00 KST (evening review)
  assert.equal(isAfterFeedDeliveryCutoffKst(Date.parse('2026-11-29T12:00:00.000Z')), true);

  // 2026-11-29T15:00:00.000Z === 2026-11-30 00:00:00 KST (new KST day starts before 07:30)
  assert.equal(isAfterFeedDeliveryCutoffKst(Date.parse('2026-11-29T15:00:00.000Z')), false);

  assert.equal(isAfterFeedDeliveryCutoffKst(Number.NaN), false);
});

test('App.tsx post-review syncFeedNow calls pass autoRegenerate:false after cutoff', () => {
  const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  const matches = [...appSrc.matchAll(/syncFeedNow\(\s*sessionUser\.uid,[\s\S]*?isAfterFeedDeliveryCutoffKst\(\)\s*\?\s*\{\s*autoRegenerate:\s*false\s*\}\s*:\s*undefined\s*\)/g)];
  assert.equal(matches.length, 2);
});
