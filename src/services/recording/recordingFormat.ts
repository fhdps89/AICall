/**
 * File extension that matches what MediaRecorder really produced (CL-17). Safari records audio/mp4, so a
 * ".webm" name on those bytes mislabelled the file; webm stays the default for anything unknown.
 */
export function recordingExtension(mimeType: string | null | undefined): "webm" | "m4a" | "ogg" {
  const t = String(mimeType || "").toLowerCase();
  if (t.includes("mp4") || t.includes("m4a") || t.includes("aac")) return "m4a";
  if (t.includes("ogg")) return "ogg";
  return "webm";
}

/** Storage path of one 10-second recording chunk. The server relay accepts the same three extensions. */
export function chunkStoragePath(
  sessionId: string,
  index: number,
  timestamp: number,
  mimeType: string | null | undefined
): string {
  return `recordings/${sessionId}/chunk_${String(index).padStart(4, "0")}_${timestamp}.${recordingExtension(mimeType)}`;
}
