import { describe, expect, it } from 'vitest';
import { classifyLlmTransient } from '../../../server/adapters/llm.js';
import { GeminiLlmError } from '../../../server/adapters/llm/gemini.js';

describe('S4-1 LLM transient classification', () => {
  it.each([
    [Object.assign(new Error('a'), { name: 'AbortError' }), 'STEP_TIMEOUT'],
    [Object.assign(new Error('t'), { name: 'TimeoutError' }), 'STEP_TIMEOUT'],
    [Object.assign(new Error('q'), { status: 429 }), 'RATE_LIMITED'],
    [Object.assign(new Error('q'), { code: 429 }), 'RATE_LIMITED'],
    [Object.assign(new Error('s'), { status: 500 }), null],
    [new Error('schema'), null],
    ['not an error', null],
  ])('%o → %s', (error, expected) => {
    expect(classifyLlmTransient(error)).toBe(expected);
  });

  it('the Gemini adapter keeps the original error as cause so 429 and timeouts survive wrapping', () => {
    const wrapped = new GeminiLlmError('generateJson request failed: Error', 'LLM_GENERATE_FAILED', { cause: Object.assign(new Error('q'), { status: 429 }) });
    expect(wrapped.code).toBe('LLM_GENERATE_FAILED');
    expect(classifyLlmTransient(wrapped)).toBe('RATE_LIMITED');
    expect(classifyLlmTransient(new GeminiLlmError('x', 'LLM_INVALID_JSON'))).toBeNull();
  });
});
