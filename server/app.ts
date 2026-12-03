import express, { type Express } from 'express';
import { createHealthRouter } from './api/health.js';

export function createApp({ version }: { version: string }): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(createHealthRouter({ version }));
  return app;
}
