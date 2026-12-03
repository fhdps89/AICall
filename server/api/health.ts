import { Router } from 'express';

export function createHealthRouter({ version }: { version: string }): Router {
  const router = Router();
  // API-37: 읽기 전용, 부작용 없음. `status`는 업무지시서 API-37 표기, `ok`는 단순 확인용.
  router.get('/api/health', (_req, res) => {
    res.status(200).json({ ok: true, status: 'ok', version });
  });
  return router;
}
