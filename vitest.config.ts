import { configDefaults, defineConfig } from 'vitest/config';

// 기본 `npm test`는 에뮬레이터가 필요한 규칙 테스트(tests/rules)와 에뮬레이터 트랜잭션 시험(tests/emu)을 뺀다. `npm run test:rules`·`npm run test:emu`가 따로 돌린다.
export default defineConfig({
  // 클라이언트 화면 테스트(tests/client/**/*.tsx)가 react-dom/server로 그리도록 JSX를 자동 변환한다.
  esbuild: { jsx: 'automatic' },
  test: {
    exclude: [...configDefaults.exclude, 'tests/rules/**', 'tests/emu/**'],
  },
});
