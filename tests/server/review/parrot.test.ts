import { describe, expect, it } from 'vitest';
import { judgeParrot } from '../../../server/domain/parrot.js';
import { parrotWindow } from '../../../server/modules/review/graduation.js';
import { turns } from '../../helpers/reviewFixtures.js';

// S3-2는 S0-3의 server/domain/parrot.ts를 그대로 쓴다. 이 파일은 복기 전사에서 창을 고르는 부분을 본다.
describe('parrot window from the merged transcript', () => {
  const list = turns(
    ['system_nudge', 'nudge one'],
    ['ai', 'a1'],
    ['ai', 'a2'],
    ['user', 'u1'],
    ['ai', 'a3'],
    ['ai', 'a4'],
    ['user', 'answer'],
    ['ai', 'after'],
    ['system_nudge', 'nudge two'],
  );

  it('takes the 3 AI turns right before the answer and every system_nudge turn of the call', () => {
    expect(parrotWindow(list, 6)).toEqual({ previousAiTurns: ['a2', 'a3', 'a4'], nudgeTurns: ['nudge one', 'nudge two'] });
  });

  it('normalizes pronouns and contractions so I/you swaps still match', () => {
    const result = judgeParrot({ target: "I'd like a window seat", previousAiTurns: ['So you would like a window seat?'], nudgeTurns: [] });
    expect(result.blocked).toBe(true);
    expect(result.similarity).toBe(1);
  });
});
