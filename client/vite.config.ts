import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  esbuild: { jsx: 'automatic' },
  // 로컬 시험용: 개발 서버(`npx vite --config client/vite.config.ts`)가 /api와 통화 WS(/ws/call, S2-2)를 `npm run serve:v2`(8081)로 넘긴다. 빌드에는 영향이 없다.
  server: { proxy: { '/api': 'http://localhost:8081', '/ws': { target: 'http://localhost:8081', ws: true } } },
  build: {
    outDir: path.resolve(root, '../dist/client'),
    emptyOutDir: true,
  },
});
