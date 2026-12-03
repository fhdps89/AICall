import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  esbuild: { jsx: 'automatic' },
  // 로컬 로그인 시험용: 개발 서버(`npx vite --config client/vite.config.ts`)가 /api를 `npm run serve:v2`(8081)로 넘긴다. 빌드에는 영향이 없다.
  server: { proxy: { '/api': 'http://localhost:8081' } },
  build: {
    outDir: path.resolve(root, '../dist/client'),
    emptyOutDir: true,
  },
});
