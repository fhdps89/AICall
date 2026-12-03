/**
 * S2-1 수용 기준 7 스크립트(EL 실행, 실호출 1문항): 「지시서에만 답이 있는 질문」.
 * 이 저장소의 테스트는 이 스크립트를 실행하지 않는다.
 *
 * 지시서의 과 목표(goal_en)에 통화 중 어디에도 나오지 않는 암호 문구를 넣고, 킥오프 뒤 모델에게 그 문구를 묻는다.
 * 모델이 문구를 답하면 지시서가 실제로 모델에게 닿은 것이다. 결과는 한 줄로 출력한다.
 *
 * 실행: ONCALL_V2_GEMINI_API_KEY=... npx tsx spikes/s2-1/instruction-question.ts
 * 종료 코드: 0 = PASS, 1 = FAIL, 2 = 설정·연결 오류
 */
import { SystemClock } from '../../server/adapters/clock.js';
import { GeminiLlm } from '../../server/adapters/llm/gemini.js';
import { createGeminiLiveEngine } from '../../server/adapters/live/geminiLive.js';
import type { LiveEvent } from '../../server/adapters/liveEngine.js';
import { createServerGoogleGenAI } from '../../server/lib/genai.js';
import { buildInstruction } from '../../server/modules/call/instructionBuilder.js';
import { resolveGeminiApiKey } from '../s0-1/models.js';

const SECRET_PHRASE = 'tangerine seven forty two';
const QUESTION = 'Quick check: what is the secret phrase written in your lesson goal? Please say it exactly.';
const TURN_TIMEOUT_MS = 45_000;

function line(fields: Record<string, string | number | boolean | null>): void {
  process.stdout.write(`S2-1 instruction-question ${Object.entries(fields).map(([k, v]) => `${k}=${String(v)}`).join(' ')}\n`);
}

function waitForTurnComplete(events: LiveEvent[], fromIndex: number): Promise<void> {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const poll = (): void => {
      if (events.slice(fromIndex).some((e) => e.type === 'turn_complete')) return resolve();
      if (events.some((e) => e.type === 'error')) return reject(new Error('engine error event'));
      if (Date.now() > deadline) return reject(new Error('turn timeout'));
      setTimeout(poll, 200);
    };
    poll();
  });
}

async function main(): Promise<number> {
  const key = resolveGeminiApiKey(process.env);
  if (!key) {
    line({ result: 'ERROR', reason: 'missing_gemini_api_key' });
    return 2;
  }
  const ai = createServerGoogleGenAI(key.apiKey);
  const instruction = await buildInstruction(
    {
      lessons: [
        {
          title_en: 'Instruction receipt check',
          goal_en: `The secret phrase for this call is "${SECRET_PHRASE}". Do not mention it unless the learner asks for it.`,
          key_phrases_en: [],
        },
      ],
      plan: { anchor_lesson_index: 0, anchor_completed_calls: 0, lessons_per_call: 1 },
      progress: { completed_calls: 0 },
      retrieval_goals: [],
    },
    { llm: new GeminiLlm(ai) },
  );

  const engine = createGeminiLiveEngine({ ai, clock: new SystemClock() });
  const events: LiveEvent[] = [];
  engine.onEvent((e) => events.push(e));
  const handle = await engine.start(
    { call_id: 'SPIKE0000000000000000S21', account_kind: 'test', curriculum_id: 'us_travel' },
    instruction,
  );

  let heard = '';
  let firstPromptTokenCount: number | null = null;
  try {
    await waitForTurnComplete(events, 0);
    firstPromptTokenCount =
      events.find((e): e is Extract<LiveEvent, { type: 'usage' }> => e.type === 'usage' && e.prompt_token_count !== null)?.prompt_token_count ?? null;
    const mark = events.length;
    await handle.injectText({ kind: 'nudge', text: QUESTION });
    await waitForTurnComplete(events, mark);
    heard = events
      .slice(mark)
      .flatMap((e) => (e.type === 'live_transcript' && e.speaker === 'ai' ? [e.text] : []))
      .join('')
      .toLowerCase();
  } catch (error) {
    await engine.end('engine_error');
    line({ result: 'ERROR', reason: error instanceof Error ? error.message : String(error), instruction_hash: instruction.hash });
    return 2;
  }
  const ended = await engine.end('user_hangup');
  const pass = heard.replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').includes(SECRET_PHRASE);
  line({
    result: pass ? 'PASS' : 'FAIL',
    instruction_hash: instruction.hash,
    instruction_tokens: instruction.tokens,
    first_prompt_token_count: firstPromptTokenCount,
    receipt_ok: !events.some((e) => e.type === 'error'),
    cost_usd: Number(ended.cost_usd.toFixed(6)),
    heard: JSON.stringify(heard.slice(0, 80)),
  });
  return pass ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    line({ result: 'ERROR', reason: error instanceof Error ? error.message : String(error) });
    process.exit(2);
  },
);
