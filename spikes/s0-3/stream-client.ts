// NOTE: This script is an EL-executed client probe, NOT server code.
// setInterval/setTimeout are permitted here for real-time 20ms PCM audio streaming over 15 minutes.

import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_MAX_PENDING_FRAMES, pushDropOldest } from './frame-buffer.js';
import { RollingSocket } from './rolling-socket.js';

const SAMPLE_RATE_HZ = 16_000;
const BYTES_PER_SAMPLE = 2; // 16-bit mono
const FRAME_DURATION_MS = 20;
const END_WAIT_MS = 10_000; // how long to wait for `ended` after sending `end`
const PCM_FRAME_BYTES = (SAMPLE_RATE_HZ * BYTES_PER_SAMPLE * FRAME_DURATION_MS) / 1000; // 640B

function writeLine(event: string, data: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`);
}

function buildAudioFrame(seq: number, pcmSlice: Buffer): Buffer {
  const frame = Buffer.allocUnsafe(4 + pcmSlice.length);
  frame.writeUInt32BE(seq >>> 0, 0);
  pcmSlice.copy(frame, 4);
  return frame;
}

async function main(): Promise<void> {
  const wsUrl = process.env.SPIKE_LIVE_WS_URL;
  const internalSecret = process.env.ONCALL_V2_INTERNAL_SECRET;
  const pcmPath = process.env.SPIKE_PCM_PATH;

  const missing: string[] = [];
  if (!wsUrl || wsUrl.trim().length === 0) missing.push('SPIKE_LIVE_WS_URL');
  if (!internalSecret || internalSecret.trim().length === 0) missing.push('ONCALL_V2_INTERNAL_SECRET');
  if (!pcmPath || pcmPath.trim().length === 0) missing.push('SPIKE_PCM_PATH');

  if (missing.length > 0) {
    writeLine('stream_client_missing_env', { missing });
    process.exit(1);
    return;
  }

  const resolvedPcmPath = path.resolve(pcmPath!);
  const pcmBuffer = await fs.readFile(resolvedPcmPath);
  if (pcmBuffer.length < PCM_FRAME_BYTES) {
    writeLine('stream_client_pcm_too_short', { bytes: pcmBuffer.length, min_bytes: PCM_FRAME_BYTES });
    process.exit(1);
    return;
  }

  const durationMinutes = Number(process.env.SPIKE_STREAM_MINUTES ?? 15);
  const targetDurationMs = Math.max(1, durationMinutes) * 60 * 1000;
  const injectAtSec = Number(process.env.SPIKE_INJECT_TEXT_AT_SEC ?? 60);
  const injectTextPrompt =
    process.env.SPIKE_INJECT_TEXT_PROMPT ??
    'Guide the user naturally to ask about checking in without giving the answer away.';
  const callId = process.env.SPIKE_CALL_ID ?? `s0-3-live-${Date.now()}`;

  const startedAtMs = Date.now();
  let seq = 0;
  let offset = 0;
  let injectedTextSent = false;
  let completedNormally = false;
  let frameTimer: ReturnType<typeof setInterval> | null = null;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  let endTimer: ReturnType<typeof setTimeout> | null = null;

  const cleanupTimers = (): void => {
    if (endTimer) {
      clearTimeout(endTimer);
      endTimer = null;
    }
    if (frameTimer) {
      clearInterval(frameTimer);
      frameTimer = null;
    }
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
  };

  const rolloverSec = Number(process.env.SPIKE_ROLLOVER_SEC ?? 240);
  let gapFrames = 0; // oldest buffered frames dropped because the gap outlasted the buffer
  let goAwayResumes = 0; // Gemini-side resume signals, counted separately from socket rollovers
  let endedReceived = false;
  let endRequested = false;
  const pendingFrames: Buffer[] = [];

  const sendFrame = (frame: Buffer): void => {
    if (!rolling.send(frame)) {
      gapFrames += pushDropOldest(pendingFrames, frame, DEFAULT_MAX_PENDING_FRAMES);
    }
  };

  const flushPending = (): void => {
    while (pendingFrames.length > 0 && rolling.isOpen()) {
      rolling.send(pendingFrames.shift()!);
    }
  };

  // The server treats `end` as idempotent, so it is re-sent on every ready until `ended` arrives
  // (an end written to a socket that was cut right after can be lost).
  const sendEnd = (): void => {
    rolling.send(JSON.stringify({ type: 'end', end_reason: 'limit_reached' }));
  };

  const startStreaming = (): void => {
    if (frameTimer || endRequested) return; // after the target time, ready only re-sends end
    frameTimer = setInterval(() => {
      if (offset + PCM_FRAME_BYTES > pcmBuffer.length) {
        offset = 0; // Loop source PCM cleanly to sustain full 15-minute run
      }
      const slice = pcmBuffer.subarray(offset, offset + PCM_FRAME_BYTES);
      offset += PCM_FRAME_BYTES;
      seq += 1;
      flushPending();
      sendFrame(buildAudioFrame(seq, slice));

      const elapsedSec = (Date.now() - startedAtMs) / 1000;
      if (!injectedTextSent && injectAtSec > 0 && elapsedSec >= injectAtSec) {
        injectedTextSent = rolling.send(
          JSON.stringify({ type: 'inject_text', kind: 'nudge', text: injectTextPrompt }),
        );
        if (injectedTextSent) {
          writeLine('stream_inject_text_sent', { elapsed_ms: Date.now() - startedAtMs });
        }
      }
    }, FRAME_DURATION_MS);

    stopTimer = setTimeout(() => {
      endRequested = true;
      cleanupTimers();
      writeLine('stream_target_duration_reached', {
        elapsed_ms: Date.now() - startedAtMs,
        frames_sent: seq,
      });
      sendEnd();
      endTimer = setTimeout(() => {
        endTimer = null;
        if (endedReceived) return;
        completedNormally = false;
        writeLine('stream_end_timeout', { elapsed_ms: Date.now() - startedAtMs, timeout_ms: END_WAIT_MS });
        rolling.stop('end_timeout');
      }, END_WAIT_MS);
    }, targetDurationMs);
  };

  const finish = (code: number, reason: string): void => {
    cleanupTimers();
    writeLine('stream_ws_closed', {
      elapsed_ms: Date.now() - startedAtMs,
      close_code: code,
      close_reason: reason,
      completed_normally: completedNormally,
      ended_received: endedReceived,
      frames_sent: seq,
      gap_frames_dropped: gapFrames,
      client_socket_rollovers: rolling.rollovers,
      client_socket_reconnects: rolling.reconnects,
      attach_attempts_failed: rolling.attachAttemptsFailed,
      unexpected_socket_closes: rolling.unexpectedCloses,
      gemini_resume_events_seen: goAwayResumes,
      socket_closes: rolling.closes,
    });
    process.exit(completedNormally && endedReceived ? 0 : 1);
  };

  const rolling = new RollingSocket({
    url: wsUrl!,
    headers: { 'X-Internal-Secret': internalSecret! },
    rolloverMs: Math.max(1, rolloverSec) * 1000,
    isReady: (m) => m.type === 'ready',
    onSocketOpen: (ws, info) => {
      writeLine('stream_ws_open', {
        call_id: callId,
        reason: info.reason,
        socket_index: info.index,
        elapsed_ms: Date.now() - startedAtMs,
        duration_minutes: durationMinutes,
        pcm_bytes: pcmBuffer.length,
      });
      ws.send(JSON.stringify({ type: 'init', call_id: callId }));
    },
    onReady: (info) => {
      writeLine('stream_live_ready', {
        elapsed_ms: Date.now() - startedAtMs,
        socket_index: info.index,
        reason: info.reason,
        classification: info.classification,
      });
      // The server counts rollovers/reconnects from this, once per promoted socket.
      rolling.send(JSON.stringify({ type: 'attach_class', attach_reason: info.classification }));
      startStreaming();
      flushPending();
      if (endRequested && !endedReceived) sendEnd();
    },
    onMessage: (m) => {
      if (m.type === 'resumed') goAwayResumes += 1;
      if (m.type === 'ended') {
        endedReceived = true;
        if (endRequested) completedNormally = true;
        rolling.stop('ended');
      }
      if (m.type === 'resuming' || m.type === 'resumed' || m.type === 'inject_text_result' || m.type === 'ended') {
        writeLine('stream_control_event', { elapsed_ms: Date.now() - startedAtMs, event_type: m.type });
      }
    },
    onLog: (event, data) => writeLine(`stream_${event}`, { elapsed_ms: Date.now() - startedAtMs, ...data }),
    onFinalClose: ({ code, reason }) => finish(code, reason),
  });
  rolling.start();
}

void main();
