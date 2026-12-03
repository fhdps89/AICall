export interface GeminiLiveServerMessageLike {
  sessionResumptionUpdate?: {
    resumable?: boolean;
    newHandle?: string;
  };
  goAway?: {
    timeLeft?: string;
  };
  usageMetadata?: {
    promptTokenCount?: number;
    totalTokenCount?: number;
  };
  serverContent?: {
    modelTurn?: {
      parts?: Array<{
        inlineData?: {
          data?: string;
        };
      }>;
    };
    turnComplete?: boolean;
    interrupted?: boolean;
  };
}

export interface GeminiLiveMessageHandlers {
  onResumeHandle?: (handle: string) => void;
  onGoAway: (info: { timeLeft?: string }) => void;
  onUsage: (usage: { promptTokenCount: number | null; totalTokens?: number }) => void;
  onAudio: (pcm24k: Uint8Array) => void;
  onTurnComplete: (offsetMs: number) => void;
}

/**
 * Maps a Gemini Live server message to relay callbacks in deterministic order:
 * resume handle -> goAway -> usage -> audio parts -> turnComplete / interrupted.
 */
export function mapGeminiServerMessage(
  msg: GeminiLiveServerMessageLike,
  handlers: GeminiLiveMessageHandlers,
): void {
  if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) {
    handlers.onResumeHandle?.(msg.sessionResumptionUpdate.newHandle);
  }
  if (msg.goAway) {
    handlers.onGoAway({ timeLeft: msg.goAway.timeLeft });
  }
  if (msg.usageMetadata) {
    handlers.onUsage({
      promptTokenCount: msg.usageMetadata.promptTokenCount ?? null,
      totalTokens: msg.usageMetadata.totalTokenCount,
    });
  }
  const parts = msg.serverContent?.modelTurn?.parts ?? [];
  for (const part of parts) {
    if (part.inlineData?.data) {
      handlers.onAudio(new Uint8Array(Buffer.from(part.inlineData.data, 'base64')));
    }
  }
  if (msg.serverContent?.turnComplete || msg.serverContent?.interrupted) {
    handlers.onTurnComplete(0);
  }
}
