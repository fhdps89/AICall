/**
 * B-3 Background 10-Second Audio Chunk Recorder
 * 
 * - Records continuous 10-second audio segments via MediaRecorder.
 * - Saves each chunk immediately to IndexedDB before upload.
 * - Uploads immediately to Cloud Storage, deleting from IndexedDB upon success (a chunk that only
 *   reached the server relay keeps its IndexedDB copy until the review is saved; CL-03).
 * - Runs independently of Live connection state (continues during reconnects/GoAway/proxy fallback).
 * - Triggers 1-minute asynchronous partial transcription via gemini-3.5-transcribe VERBATIM.
 */

import { chunkStoragePath } from "./recordingFormat";
import {
  saveChunkLocally,
  deleteChunkLocally,
  LocalRecordingChunk,
} from "./chunkIndexedDb";
import { uploadAudioFile } from "../firebase/storage";
import { isServerRelayUrl } from "../firebase/uploadPolicy";
import {
  appendSessionChunk,
  appendSessionSttPartial,
  RecordingChunkMeta,
  SttPartialItem,
} from "../firebase/db";
import { authFetch } from "../api/authFetch";
import { mergeChunksToWav } from "./audioMerge";
import { recordUsage } from "../usage/usageService";

export interface ChunkRecorderOptions {
  userId: string;
  sessionId: string;
  enablePartialTranscribe?: boolean;
  onChunkRecorded?: (chunk: RecordingChunkMeta) => void;
  onPartialStt?: (stt: SttPartialItem) => void;
  onError?: (err: Error) => void;
}

/** Storage / network steps, replaceable in tests (defaults: IndexedDB, Cloud Storage, Firestore, server). */
export interface ChunkRecorderDeps {
  saveChunkLocally: typeof saveChunkLocally;
  deleteChunkLocally: typeof deleteChunkLocally;
  uploadAudioFile: typeof uploadAudioFile;
  appendSessionChunk: typeof appendSessionChunk;
  appendSessionSttPartial: typeof appendSessionSttPartial;
  authFetch: typeof authFetch;
  mergeChunksToWav: typeof mergeChunksToWav;
  recordPartialSttMinutes?: (userId: string, minutes: number) => void;
}

const DEFAULT_DEPS: ChunkRecorderDeps = {
  saveChunkLocally,
  deleteChunkLocally,
  uploadAudioFile,
  appendSessionChunk,
  appendSessionSttPartial,
  authFetch,
  mergeChunksToWav,
  recordPartialSttMinutes: (userId, minutes) => {
    void recordUsage(userId, { partialSttMinutes: minutes });
  },
};

export class ChunkRecorder {
  private deps: ChunkRecorderDeps;
  private stream: MediaStream | null = null;
  private currentRecorder: MediaRecorder | null = null;
  private isRunning: boolean = false;
  private chunkIndex: number = 0;
  private options: ChunkRecorderOptions | null = null;
  private segmentTimer: NodeJS.Timeout | null = null;
  private accumulatedBlobsForMinute: Blob[] = [];
  private accumulatedChunkIndices: number[] = [];
  private minuteBatchIndex: number = 0;
  private mimeType: string = "audio/webm";
  private sessionRecordedBlobs: Blob[] = [];
  /** Session the counters above belong to (a restart in the same call keeps counting). */
  private countersSessionId: string | null = null;
  /** Settles when the current segment's blob has been collected (its onstop ran). */
  private currentSegmentDone: Promise<void> = Promise.resolve();

  constructor(deps: Partial<ChunkRecorderDeps> = {}) {
    this.deps = { ...DEFAULT_DEPS, ...deps };
    // Detect preferred audio mimeType
    if (typeof MediaRecorder !== "undefined") {
      if (MediaRecorder.isTypeSupported("audio/webm;codecs=opus")) {
        this.mimeType = "audio/webm;codecs=opus";
      } else if (MediaRecorder.isTypeSupported("audio/webm")) {
        this.mimeType = "audio/webm";
      } else if (MediaRecorder.isTypeSupported("audio/mp4")) {
        this.mimeType = "audio/mp4";
      } else if (MediaRecorder.isTypeSupported("audio/ogg")) {
        this.mimeType = "audio/ogg";
      }
    }
  }

  /**
   * Start 10-second chunk recording using a clone of the microphone stream
   */
  public async start(stream: MediaStream, options: ChunkRecorderOptions): Promise<void> {
    if (this.isRunning) return;

    this.isRunning = true;
    this.options = options;
    // Restarting in the same call ("다시 시도") must continue the chunk numbering and keep the
    // audio already recorded; otherwise two chunks share an index and the review mixes them up.
    if (this.countersSessionId !== options.sessionId) {
      this.countersSessionId = options.sessionId;
      this.chunkIndex = 0;
      this.minuteBatchIndex = 0;
      this.accumulatedBlobsForMinute = [];
      this.accumulatedChunkIndices = [];
      this.sessionRecordedBlobs = [];
    }

    // Clone audio tracks so that Live reconnects/cleanups don't stop our background recording
    const audioTracks = stream.getAudioTracks().map((track) => track.clone());
    this.stream = new MediaStream(audioTracks);

    console.log(`[ChunkRecorder] Starting 10-second chunk recording for session ${options.sessionId} (${this.mimeType})`);
    this.recordNextSegment();
  }

  /**
   * Stop chunk recording and flush active chunk
   */
  public async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.isRunning = false;

    if (this.segmentTimer) {
      clearTimeout(this.segmentTimer);
      this.segmentTimer = null;
    }

    const recorder = this.currentRecorder;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // ignore
      }
    }
    // Wait until the last segment has been collected (also when its 10 s timer had just
    // stopped it), so getSessionRecordedBlobs() right after stop() includes the final words.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.currentSegmentDone,
      new Promise<void>((r) => (timeout = setTimeout(r, 3000))),
    ]);
    if (timeout) clearTimeout(timeout);

    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }

    console.log("[ChunkRecorder] Stopped 10-second chunk recording.");
  }

  public getIsRunning(): boolean {
    return this.isRunning;
  }

  public getChunkCount(): number {
    return this.chunkIndex;
  }

  public getSessionRecordedBlobs(): Blob[] {
    return [...this.sessionRecordedBlobs];
  }

  public getMimeType(): string {
    return this.mimeType;
  }

  private recordNextSegment(): void {
    if (!this.isRunning || !this.stream) return;

    // Check if audio tracks are still active
    const activeTracks = this.stream.getAudioTracks().filter((t) => t.readyState === "live");
    if (activeTracks.length === 0) {
      console.warn("[ChunkRecorder] No active audio tracks available to record chunk.");
      return;
    }

    const currentIdx = this.chunkIndex++;
    const chunks: Blob[] = [];
    let segmentDone: () => void = () => {};
    this.currentSegmentDone = new Promise<void>((r) => (segmentDone = r));

    try {
      const recorder = new MediaRecorder(this.stream, { mimeType: this.mimeType });
      this.currentRecorder = recorder;

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          chunks.push(event.data);
        }
      };

      recorder.onstop = async () => {
        if (chunks.length > 0) {
          const finalBlob = new Blob(chunks, { type: this.mimeType });
          // processChunk adds the blob to sessionRecordedBlobs synchronously, before any await.
          this.processChunk(currentIdx, finalBlob).catch((err) =>
            console.warn(`[ChunkRecorder] Chunk ${currentIdx} could not be saved:`, err)
          );
        }
        segmentDone();

        // Loop to next segment if still running
        if (this.isRunning) {
          this.recordNextSegment();
        }
      };

      recorder.start();

      // Stop recorder after exactly 10 seconds to generate a complete standalone chunk
      this.segmentTimer = setTimeout(() => {
        if (recorder.state === "recording") {
          recorder.stop();
        }
      }, 10000);
    } catch (err: any) {
      console.error("[ChunkRecorder] Error recording 10-second segment:", err);
      segmentDone();
      this.options?.onError?.(err instanceof Error ? err : new Error(String(err)));
      if (this.isRunning) {
        // Retry in 2 seconds
        this.segmentTimer = setTimeout(() => this.recordNextSegment(), 2000);
      }
    }
  }

  /**
   * Process a 10s chunk:
   * 1. Save to IndexedDB
   * 2. Upload to Cloud Storage
   * 3. On success: delete from IndexedDB & append to session doc in Firestore
   * (The 1-minute batch for the backup transcript is collected first, before any upload.)
   */
  private async processChunk(index: number, blob: Blob): Promise<void> {
    if (!this.options) return;
    const { userId, sessionId } = this.options;
    this.sessionRecordedBlobs.push(blob);

    // Collect the 1-minute batch right away, in recording order. Doing this after the upload
    // (as before) let a slow or hanging upload reorder the chunks or hold the minute back, so
    // the in-call backup transcript came out scrambled or not at all on a weak connection.
    this.accumulatedBlobsForMinute.push(blob);
    this.accumulatedChunkIndices.push(index);
    if (this.accumulatedBlobsForMinute.length >= 6) {
      const blobsToTranscribe = this.accumulatedBlobsForMinute;
      const indicesToTranscribe = this.accumulatedChunkIndices;
      const minuteIdx = this.minuteBatchIndex++;
      this.accumulatedBlobsForMinute = [];
      this.accumulatedChunkIndices = [];
      if (this.options.enablePartialTranscribe === true) {
        this.triggerPartialTranscription(minuteIdx, blobsToTranscribe, indicesToTranscribe);
      }
    }

    const timestamp = Date.now();
    const chunkId = `${sessionId}_chunk_${index}`;
    const storagePath = chunkStoragePath(sessionId, index, timestamp, this.mimeType);

    const localChunk: LocalRecordingChunk = {
      id: chunkId,
      sessionId,
      userId,
      index,
      blob,
      mimeType: this.mimeType,
      durationSeconds: 10,
      timestamp,
      createdAt: new Date(timestamp).toISOString(),
      uploaded: false,
    };

    // 1) Save to IndexedDB first (guarantees persistence across crashes). A failure here (private
    // mode, full disk) only costs the local safety copy: the upload and the metadata still run (CL-14).
    let savedLocally = true;
    try {
      await this.deps.saveChunkLocally(localChunk);
    } catch (localErr) {
      savedLocally = false;
      console.warn(`[ChunkRecorder] Chunk ${index} could not be saved to IndexedDB; uploading anyway:`, localErr);
    }

    // 2) Upload to Cloud Storage
    let storageUrl: string | undefined;
    let uploadedSuccessfully = false;

    try {
      storageUrl = await this.deps.uploadAudioFile(userId, storagePath, blob);
      uploadedSuccessfully = true;
    } catch (uploadErr: any) {
      console.warn(`[ChunkRecorder] Chunk ${index} upload failed, retained in IndexedDB for retry:`, uploadErr);
    }

    // 3) Once uploaded, remove from IndexedDB. The server relay keeps the file only in the
    // container's local folder (lost on restart), so such a chunk stays on the device until the
    // review is saved and is only marked as no longer waiting for an upload (CL-03, X-09).
    if (uploadedSuccessfully && savedLocally) {
      try {
        if (isServerRelayUrl(storageUrl)) {
          await this.deps.saveChunkLocally({ ...localChunk, uploaded: true, relayUploaded: true });
        } else {
          await this.deps.deleteChunkLocally(chunkId);
        }
      } catch (localErr) {
        console.warn(`[ChunkRecorder] Chunk ${index} local copy bookkeeping failed:`, localErr);
      }
    }

    // 4) Record metadata in Firestore session document
    const chunkMeta: RecordingChunkMeta = {
      index,
      path: storagePath,
      storageUrl,
      timestamp: new Date(timestamp).toISOString(),
      uploaded: uploadedSuccessfully,
      durationSeconds: 10,
      sizeBytes: blob.size,
    };

    try {
      await this.deps.appendSessionChunk(userId, sessionId, chunkMeta);
    } catch (dbErr) {
      console.warn("[ChunkRecorder] Failed to append chunk metadata to Firestore:", dbErr);
    }

    this.options?.onChunkRecorded?.(chunkMeta);
  }

  /**
   * Asynchronous 1-minute partial transcription via gemini-3.5-transcribe VERBATIM
   */
  private async triggerPartialTranscription(
    minuteIndex: number,
    blobs: Blob[],
    chunkIndices: number[]
  ): Promise<void> {
    if (!this.options) return;
    const { userId, sessionId } = this.options;

    const startMin = minuteIndex;
    const endMin = minuteIndex + 1;
    const timeRange = `${String(startMin).padStart(2, "0")}:00 - ${String(endMin).padStart(2, "0")}:00`;

    try {
      // Combine 6 standalone chunks into one 1-minute WAV (byte-joining WebM files loses audio)
      const merged = await this.deps.mergeChunksToWav(blobs);
      const combinedBlob = merged ? merged.wav : new Blob(blobs, { type: this.mimeType });
      const base64Audio = await this.blobToBase64(combinedBlob);

      console.log(`[ChunkRecorder] Requesting 1-min partial transcribe for ${timeRange} (${blobs.length} chunks)`);

      const response = await this.deps.authFetch("/api/gemini/transcribe-partial", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId,
          userId,
          minuteIndex,
          timeRange,
          audioBase64: base64Audio,
          mimeType: combinedBlob.type || this.mimeType,
        }),
      });

      if (!response.ok) {
        throw new Error(`Transcribe endpoint returned HTTP ${response.status}`);
      }

      const data = await response.json();
      if (data.ok && typeof data.transcript === "string") {
        this.deps.recordPartialSttMinutes?.(userId, (blobs.length * 10) / 60);

        const sttItem: SttPartialItem = {
          minuteIndex,
          timeRange,
          transcript: data.transcript.trim(),
          timestamp: new Date().toISOString(),
          sourceChunkIndices: chunkIndices,
        };

        // Append to Firestore sessions.sttPartial
        await this.deps.appendSessionSttPartial(userId, sessionId, sttItem);
        this.options.onPartialStt?.(sttItem);
        console.log(`[ChunkRecorder] 1-min partial transcribe complete for ${timeRange}: "${sttItem.transcript.slice(0, 40)}..."`);
      }
    } catch (err) {
      console.warn(`[ChunkRecorder] 1-min partial transcribe for ${timeRange} skipped or failed:`, err);
    }
  }

  private blobToBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = reader.result as string;
        const base64 = result.includes(",") ? result.split(",")[1] : result;
        resolve(base64);
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }
}

// Singleton recorder instance
let activeRecorderInstance: ChunkRecorder | null = null;

export function getChunkRecorder(): ChunkRecorder {
  if (!activeRecorderInstance) {
    activeRecorderInstance = new ChunkRecorder();
  }
  return activeRecorderInstance;
}
