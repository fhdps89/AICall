import { afterEach, describe, expect, it } from 'vitest';
import { buildMistakeStats, estimateLevel, type MistakeStatInput } from '../../../server/domain/coach/levelEstimate.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { chat, planOf, progressOf, signUpCoachUser } from '../../helpers/coachFixtures.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-04T00:00:00.000Z');

function make(spec: Partial<Record<MistakeStatInput['category'], number>>, graduated = 0, ageDays = 1): MistakeStatInput[] {
  const out: MistakeStatInput[] = [];
  for (const [category, n] of Object.entries(spec) as Array<[MistakeStatInput['category'], number]>) {
    for (let i = 0; i < n; i += 1) out.push({ category, status: 'due_call', created_at_ms: NOW - ageDays * DAY });
  }
  for (let i = 0; i < graduated && i < out.length; i += 1) (out[i] as MistakeStatInput).status = 'graduated';
  return out;
}

/** 고정 입력 → 레벨 결과표(PR 보고서에 붙인다). */
export const LEVEL_FIXTURES: Array<{ name: string; input: MistakeStatInput[]; level: string; sample_small: boolean }> = [
  { name: '표본 0건', input: [], level: 'B1_low', sample_small: true },
  { name: '4건(표본 부족)', input: make({ blocked: 4 }), level: 'B1_low', sample_small: true },
  { name: '말 막힘 3 + 한국어 2 + 문법 1 (막힘 비율 0.83)', input: make({ blocked: 3, korean_fallback: 2, grammar: 1 }), level: 'A2', sample_small: false },
  { name: '막힘 2 + 문법 4 + 단순 2 (0.25)', input: make({ blocked: 2, grammar: 4, too_simple: 2 }), level: 'B1_low', sample_small: false },
  { name: '문법 8 + 막힘 1 (0.11), 졸업 2', input: make({ grammar: 8, blocked: 1 }, 2), level: 'B1_high', sample_small: false },
  { name: '단순 6 + 문법 4, 졸업 5 (졸업률 0.5·단순 0.6)', input: make({ too_simple: 6, grammar: 4 }, 5), level: 'B2', sample_small: false },
  { name: '단순 6 + 문법 4, 졸업 4 (졸업률 0.4)', input: make({ too_simple: 6, grammar: 4 }, 4), level: 'B1_high', sample_small: false },
  { name: '31일 지난 막힘 10건만', input: make({ blocked: 10 }, 0, 31), level: 'B1_low', sample_small: true },
];

describe('acceptance 9: levelEstimate is deterministic and never stored', () => {
  for (const f of LEVEL_FIXTURES) {
    it(`fixture: ${f.name} → ${f.level}`, () => {
      const stats = buildMistakeStats(f.input, NOW);
      expect(estimateLevel(stats)).toEqual({ level: f.level, sample_small: f.sample_small });
      // 같은 통계 → 같은 레벨(반복 호출·복사본).
      expect(estimateLevel(JSON.parse(JSON.stringify(stats)))).toEqual(estimateLevel(stats));
    });
  }

  it('dismissed mistakes are excluded from the stats', () => {
    const input = make({ blocked: 6 });
    for (const m of input) m.status = 'dismissed';
    expect(buildMistakeStats(input, NOW).total).toBe(0);
  });

  const open: AuthedRequest[] = [];
  const envs: TestEnv[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((c) => c.close()));
    envs.splice(0).forEach((e) => e.dispose());
  });

  it('computing the level through get_mistake_stats writes nothing level-related and leaves Plan/Progress unchanged', async () => {
    const env = createTestEnv();
    envs.push(env);
    const client = await signUpCoachUser(env);
    open.push(client);
    const plan = planOf(env);
    const progress = progressOf(env);
    let round = 0;
    env.llm.setChatWithTools(() => {
      round += 1;
      return round === 1 ? { text: '', toolCalls: [{ name: 'get_mistake_stats', args: {} }], cost_usd: 0 } : { text: '잘하고 있어요.', toolCalls: [], cost_usd: 0 };
    });
    env.store.resetWrites();
    await chat(client, '내 실수 경향 알려줘');
    const touched = env.store.writes.map((w) => w.path.split('/').slice(0, 3).join('/'));
    // 쓰기는 사용량(메시지 수)과 대화 2건뿐이다.
    expect(touched.every((p) => /usage_daily|coach_messages/.test(p))).toBe(true);
    expect(env.store.writes.some((w) => /"level"|B1_low|B1_high|"A2"|"B2"/.test(JSON.stringify(w.data ?? {})))).toBe(false);
    expect(planOf(env)).toEqual(plan);
    expect(progressOf(env)).toEqual(progress);
  });
});
