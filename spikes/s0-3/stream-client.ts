// NOTE: This script is an EL-executed client probe, NOT server code.
// setInterval/setTimeout are permitted here for real-time 20ms PCM audio streaming over 15 minutes.

import fs from 'node:fs/promises';
import path from 'node:path';
import WebSocket from 'ws';

const SAMPLE_RATE_HZ = 16_000;
const BYTES_PER_SAMPLE = 2; // 16-bit mono
const FRAME_DURATION_MS = 20;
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

  const cleanupTimers = (): void => {
    if (frameTimer) {
      clearInterval(frameTimer);
      frameTimer = null;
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
    writeLine('stream_ws_open', {
      call_id: callId,
      duration_minutes: durationMinutes,
      pcm_bytes: pcmBuffer.length,
    });
    ws.send(JSON.stringify({ type: 'init', call_id: callId }));
  });

  ws.on('message', (data) => {
    const text = typeof data === 'string' ? data : data.toString('utf8');
    let parsed: { type?: string } = {};
    try {
      parsed = JSON.parse(text) as { type?: string };
    } catch {
      return;
    }

    if (parsed.type === 'ready' && !frameTimer) {
      writeLine('stream_live_ready', { elapsed_ms: Date.now() - startedAtMs });

      frameTimer = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) {
          return;
        }
        if (offset + PCM_FRAME_BYTES > pcmBuffer.length) {
          offset = 0; // Loop source PCM cleanly to sustain full 15-minute run
        }
        const slice = pcmBuffer.subarray(offset, offset + PCM_FRAME_BYTES);
        offset += PCM_FRAME_BYTES;
        seq += 1;
        ws.send(buildAudioFrame(seq, slice));

        const elapsedSec = (Date.now() - startedAtMs) / 1000;
        if (!injectedTextSent && injectAtSec > 0 && elapsedSec >= injectAtSec) {
          injectedTextSent = true;
          ws.send(
            JSON.stringify({
              type: 'inject_text',
              kind: 'nudge',
              text: injectTextPrompt,
            }),
          );
          writeLine('stream_inject_text_sent', { elapsed_ms: Date.now() - startedAtMs });
        }
      }, FRAME_DURATION_MS);

      stopTimer = setTimeout(() => {
        completedNormally = true;
        cleanupTimers();
        writeLine('stream_target_duration_reached', {
          elapsed_ms: Date.now() - startedAtMs,
          frames_sent: seq,
        });
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'end', end_reason: 'limit_reached' }));
        }
      }, targetDurationMs);
      return;
    }

    if (parsed.type === 'resuming' || parsed.type === 'resumed' || parsed.type === 'inject_text_result' || parsed.type === 'ended') {
      writeLine('stream_control_event', {
        elapsed_ms: Date.now() - startedAtMs,
        event_type: parsed.type,
      });
    }
  });

  ws.on('close', (code, reasonBuf) => {
    cleanupTimers();
    writeLine('stream_ws_closed', {
      elapsed_ms: Date.now() - startedAtMs,
      close_code: code,
      close_reason: reasonBuf.toString('utf8'),
      completed_normally: completedNormally,
      frames_sent: seq,
    });
    process.exit(completedNormally ? 0 : 1);
  });

  ws.on('error', (err) => {
    writeLine('stream_ws_error', {
      elapsed_ms: Date.now() - startedAtMs,
      error_name: err.name,
      error_message: err.message,
    });
  });
}

void main();
