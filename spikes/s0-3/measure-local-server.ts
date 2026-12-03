// NOTE: Local measurement server, NOT the deployed server. Mounts only ws-echo + Live relay +
// live report, so a 15-minute proxy-cut measurement needs no Firebase/Drive secrets.
// Env: ONCALL_V2_INTERNAL_SECRET (required), a Gemini key env (see models.ts), PORT (default 18080).
import http from 'node:http';
import express from 'express';
import { SystemClock } from '../../server/adapters/clock.js';
import { createSpikeLogger } from '../s0-1/logger.js';
import { attachSpikeWebSocket } from '../s0-1/server.js';
import { buildGeminiConnectLive } from '../s0-1/main.js';
import { resolveGeminiApiKey } from '../s0-1/models.js';
import { attachLiveRelay } from './relay.js';

const clock = new SystemClock();
const logger = createSpikeLogger(clock);
const secret = process.env.ONCALL_V2_INTERNAL_SECRET ?? '';
const key = resolveGeminiApiKey(process.env);
if (!secret || !key) {
  logger.error('measure_server_missing_env', { has_secret: Boolean(secret), has_key: Boolean(key) });
  process.exit(1);
}

const app = express();
const server = http.createServer(app);
attachSpikeWebSocket(server, { env: process.env, clock, logger }, { allowLiveRelayPath: true });
attachLiveRelay(
  { app, server },
  { connectLive: buildGeminiConnectLive(key!.apiKey), clock, logger, internalSecret: secret },
  { rejectOtherPaths: false },
);
const port = Number(process.env.PORT ?? 18080);
server.listen(port, '127.0.0.1', () => logger.info('measure_server_listening', { port }));
