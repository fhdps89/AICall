import type { Clock } from '../../server/adapters/clock.js';

export type SpikeLogLevel = 'info' | 'warn' | 'error';

export interface SpikeLogger {
  info(event: string, meta?: Record<string, unknown>): void;
  warn(event: string, meta?: Record<string, unknown>): void;
  error(event: string, meta?: Record<string, unknown>): void;
}

/**
 * Single JSON-line logger for spikes/s0-1 (avoids direct console.* calls).
 * Callers must never pass secret values in meta.
 */
export function createSpikeLogger(
  clock: Clock,
  writeLine: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  },
): SpikeLogger {
  const emit = (level: SpikeLogLevel, event: string, meta?: Record<string, unknown>): void => {
    const entry = {
      ts: clock.now().toISOString(),
      level,
      event,
      ...(meta ?? {}),
    };
    writeLine(JSON.stringify(entry));
  };

  return {
    info: (event, meta) => emit('info', event, meta),
    warn: (event, meta) => emit('warn', event, meta),
    error: (event, meta) => emit('error', event, meta),
  };
}
