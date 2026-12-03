// NOTE: This script is an EL-executed client probe, NOT server code.
// setInterval/setTimeout are permitted here for the 15-minute WebSocket hold measurement.

import WebSocket from 'ws';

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

  const ws = new WebSocket(wsUrl!, {
    headers: {
      'X-Internal-Secret': internalSecret!,
    },
  });

  ws.on('open', () => {
    writeLine('ws_open', {
      hold_minutes: holdMinutes,
      ping_interval_sec: pingIntervalSec,
    });

    pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        seq += 1;
        ws.send(JSON.stringify({ seq, client_ts_iso: new Date().toISOString() }));
      }
    }, pingIntervalMs);

    stopTimer = setTimeout(() => {
      completedNormally = true;
      cleanupTimers();
      writeLine('ws_hold_target_reached', {
        elapsed_ms: Date.now() - startedAtMs,
        pings_sent: seq,
      });
      ws.close(1000, 'hold_complete');
    }, holdDurationMs);
  });

  ws.on('message', (data) => {
    const text = typeof data === 'string' ? data : data.toString('utf8');
    writeLine('ws_message', {
      elapsed_ms: Date.now() - startedAtMs,
      message: text,
    });
  });

  ws.on('close', (code, reasonBuf) => {
    cleanupTimers();
    const elapsedMs = Date.now() - startedAtMs;
    const reason = reasonBuf.toString('utf8');
    writeLine('ws_closed', {
      elapsed_ms: elapsedMs,
      close_code: code,
      close_reason: reason,
      completed_normally: completedNormally,
      pings_sent: seq,
    });
    process.exit(completedNormally ? 0 : 1);
  });

  ws.on('error', (err) => {
    writeLine('ws_error', {
      elapsed_ms: Date.now() - startedAtMs,
      error_name: err.name,
      error_message: err.message,
    });
  });
}

main();
