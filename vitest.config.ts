import { configDefaults, defineConfig } from 'vitest/config';

// 기본 `npm test`는 에뮬레이터가 필요한 규칙 테스트(tests/rules)와 에뮬레이터 트랜잭션 시험(tests/emu)을 뺀다. `npm run test:rules`·`npm run test:emu`가 따로 돌린다.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'tests/rules/**', 'tests/emu/**'],
  },
});
