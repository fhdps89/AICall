// NOTE: Client-side probe helper, NOT server code.
//
// Bounded buffer for frames produced while no socket can carry them. When full, the oldest
// frame is dropped so the newest audio (closest to real time) is the one that survives.

export const DEFAULT_MAX_PENDING_FRAMES = 500;

/**
 * Appends `frame`, dropping the oldest entries first if `buffer` is already at `maxFrames`.
 * Returns how many frames were dropped (the new frame itself when `maxFrames` <= 0).
 */
export function pushDropOldest<T>(buffer: T[], frame: T, maxFrames: number): number {
  if (maxFrames <= 0) return 1;
  let dropped = 0;
  while (buffer.length >= maxFrames) {
    buffer.shift();
    dropped += 1;
  }
  buffer.push(frame);
  return dropped;
}
