import { defineConfig } from 'vitest/config';

// `npm run test:emu`: Firestore 에뮬레이터 위에서 실제 Admin SDK 트랜잭션으로 도는 시험(tests/emu). 기본 `npm test`는 이 폴더를 뺀다.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/emu/**/*.test.ts'],
    testTimeout: 60_000,
  },
});
