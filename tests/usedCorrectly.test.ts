import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUsedCorrectly, verifiedUsedCorrectly } from '../src/services/review/usedCorrectly.ts';

const CORPUS = 'Yesterday I went to the airport early.\nThen we talked about the weekend plans.';

test('parseUsedCorrectly accepts objects and legacy strings, dedupes by id, drops junk', () => {
  const got = parseUsedCorrectly([
    { id: 'a', evidence: ' I went to the airport early ' },
    'b',
    { id: 'b', evidence: 'talked about the weekend plans' },
    { id: 'a' },
    { evidence: 'no id' },
    42,
    null,
    '',
  ]);
  assert.deepEqual(got, [
    { id: 'a', evidence: 'I went to the airport early' },
    { id: 'b', evidence: 'talked about the weekend plans' },
  ]);
  assert.deepEqual(parseUsedCorrectly('a'), []);
  assert.deepEqual(parseUsedCorrectly(undefined), []);
});

test('verifiedUsedCorrectly keeps only claims whose evidence is in the transcript', () => {
  const got = verifiedUsedCorrectly(
    [
      { id: 'ok', evidence: 'I went to the airport early' },
      { id: 'fake', evidence: 'I enjoy skiing in the Alps every winter' },
      { id: 'empty', evidence: '' },
    ],
    CORPUS
  );
  assert.deepEqual(got.map((c) => c.id), ['ok']);
});

test('verifiedUsedCorrectly: legacy string[] and an empty corpus promote nothing', () => {
  assert.deepEqual(verifiedUsedCorrectly(['a', 'b'], CORPUS), []);
  assert.deepEqual(verifiedUsedCorrectly([{ id: 'a', evidence: 'I went to the airport early' }], ''), []);
});

test('verifiedUsedCorrectly: very short evidence cannot pass', () => {
  assert.deepEqual(verifiedUsedCorrectly([{ id: 'a', evidence: 'went' }], CORPUS), []);
});
