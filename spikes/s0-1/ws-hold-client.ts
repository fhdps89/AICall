// NOTE: This script is an EL-executed client probe, NOT server code.
// setInterval/setTimeout are permitted here for the 15-minute WebSocket hold measurement.

import { RollingSocket } from '../s0-3/rolling-socket.js';

function writeLine(event: string, data: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`);
}

function main(): void {
  const wsUrl = process.env.SPIKE_WS_URL;
  const internalSecret = process.env.ONCALL_V2_INTERNAL_SECRET;

  const missing: string[] = [];
  if (!wsUrl || wsUrl.trim().length === 0) missing.push('SPIKE_WS_URL');
  if (!internalSecret || internalSecret.trim().length === 0) missing.push('ONCALL_V2_INTERNAL_SECRET');

  if (missing.length > 0) {
    writeLine('ws_hold_missing_env', { missing });
    process.exit(1);
    return;
  }

  const holdMinutes = Number(process.env.SPIKE_HOLD_MINUTES ?? 15);
  const pingIntervalSec = Number(process.env.SPIKE_PING_INTERVAL_SEC ?? 10);
  const holdDurationMs = Math.max(1, holdMinutes) * 60 * 1000;
  const pingIntervalMs = Math.max(1, pingIntervalSec) * 1000;

  const startedAtMs = Date.now();
  let seq = 0;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  let completedNormally = false;

  const cleanupTimers = (): void => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
  };

  const rolloverSec = Number(process.env.SPIKE_ROLLOVER_SEC ?? 240);
  let missedPings = 0; // pings that found no ready socket
  let echoesReceived = 0;

  const finish = (code: number, reason: string): void => {
    cleanupTimers();
    writeLine('ws_closed', {
      elapsed_ms: Date.now() - startedAtMs,
      close_code: code,
      close_reason: reason,
      completed_normally: completedNormally,
      pings_sent: seq,
      echoes_received: echoesReceived,
      missed_pings: missedPings,
      client_socket_rollovers: rolling.rollovers,
      client_socket_reconnects: rolling.reconnects,
      attach_attempts_failed: rolling.attachAttemptsFailed,
      unexpected_socket_closes: rolling.unexpectedCloses,
      socket_closes: rolling.closes,
    });
    process.exit(completedNormally ? 0 : 1);
  };

  const startTimers = (): void => {
    if (pingTimer) return;
    pingTimer = setInterval(() => {
      seq += 1;
      if (!rolling.send(JSON.stringify({ seq, client_ts_iso: new Date().toISOString() }))) {
        missedPings += 1;
      }
    }, pingIntervalMs);

    stopTimer = setTimeout(() => {
      completedNormally = true;
      cleanupTimers();
      writeLine('ws_hold_target_reached', { elapsed_ms: Date.now() - startedAtMs, pings_sent: seq });
      rolling.stop('hold_complete');
    }, holdDurationMs);
  };

  const rolling = new RollingSocket({
    url: wsUrl!,
    headers: { 'X-Internal-Secret': internalSecret! },
    rolloverMs: Math.max(1, rolloverSec) * 1000,
    isReady: (m) => m.type === 'connected',
    onSocketOpen: (_ws, info) => {
      writeLine('ws_open', {
        socket_index: info.index,
        reason: info.reason,
        elapsed_ms: Date.now() - startedAtMs,
        hold_minutes: holdMinutes,
        ping_interval_sec: pingIntervalSec,
      });
    },
    onReady: () => startTimers(),
    onMessage: (m, from) => {
      if (m.type === 'echo') echoesReceived += 1;
      writeLine('ws_message', { elapsed_ms: Date.now() - startedAtMs, socket_index: from, message: JSON.stringify(m) });
    },
    onLog: (event, data) => writeLine(`ws_${event}`, { elapsed_ms: Date.now() - startedAtMs, ...data }),
    onFinalClose: ({ code, reason }) => finish(code, reason),
  });
  rolling.start();
}

main();
