import { configDefaults, defineConfig } from 'vitest/config';

// 기본 `npm test`는 에뮬레이터가 필요한 규칙 테스트(tests/rules)를 뺀다. `npm run test:rules`가 따로 돌린다.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'tests/rules/**'],
  },
});
