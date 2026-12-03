import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GoogleGenAI } from '@google/genai';
import { SystemClock, type Clock } from '../../server/adapters/clock.js';
import { judgeParrot } from '../../server/domain/parrot.js';
import { createSpikeLogger, type SpikeLogger } from '../s0-1/logger.js';
import { resolveGeminiApiKey, SPIKE_MODEL_IDS } from '../s0-1/models.js';

// E-13 MistakeCategory + AskedPhrase ('asked')
export const MISTAKE_CATEGORIES = [
  'grammar',
  'blocked',
  'korean_fallback',
  'too_simple',
] as const;

export type MistakeCategory = (typeof MISTAKE_CATEGORIES)[number];
export type GoldenReviewItemType = MistakeCategory | 'asked';
export type RetrievalResultKind =
  | 'self_correct'
  | 'hinted_correct'
  | 'failed'
  | 'not_elicited'
  | '';

export type TurnSpeaker = 'user' | 'ai' | 'system_nudge';
export type TurnSource = 'verbatim_stt' | 'live_output' | 'server';

// E-10 TranscriptTurn
export interface TranscriptTurn {
  seq: number;
  speaker: TurnSpeaker;
  source: TurnSource;
  text: string;
  offset_ms: number;
  pause_ms: number;
}

export interface GoldenCallEntry {
  call_id: string;
  userPcmPath: string;
}

export type ParrotBlockedValue = 'true' | 'false' | 'not_judgeable';

export interface ReviewDraftItem {
  type: GoldenReviewItemType;
  user_phrase: string;
  natural_phrase: string;
  reason_ko?: string;
  evidence?: string;
  retrieval_result?: RetrievalResultKind;
}

export interface ReviewDraftOutput {
  items?: ReviewDraftItem[];
  mistakes?: ReviewDraftItem[];
  asked_phrases?: Array<Omit<ReviewDraftItem, 'type'> & { type?: 'asked'; korean_text?: string }>;
}

export interface GoldenCsvRow {
  call_id: string;
  type: GoldenReviewItemType;
  user_phrase: string;
  natural_phrase: string;
  retrieval_result: RetrievalResultKind;
  parrot_similarity: string;
  parrot_blocked: ParrotBlockedValue;
  chansik_verdict: '';
}

export interface GoldenRunDeps {
  listGoldenCalls: () => Promise<GoldenCallEntry[]> | GoldenCallEntry[];
  stt: {
    transcribeVerbatim: (userPcmPath: string) => Promise<TranscriptTurn[] | string>;
  };
  loadCallTurns?: (
    callId: string,
  ) => Promise<TranscriptTurn[] | null> | TranscriptTurn[] | null;
  llm: {
    generateJson: <T = ReviewDraftOutput>(req: {
      role: 'review';
      prompt: string;
      schema: unknown;
      timeoutMs: number;
    }) => Promise<{ data: T; cost_usd?: number }>;
  };
  loadPrompt: () => Promise<string> | string;
  clock: Clock;
  log: SpikeLogger;
  reviewTimeoutMs?: number;
}

export interface GoldenRunResult {
  csv: string;
  rows: GoldenCsvRow[];
  skippedCalls: string[];
  failedCalls: Array<{ call_id: string; error_class: string }>;
  parrotSummary: {
    judgeable: number;
    not_judgeable: number;
    blocked: number;
  };
}

export const CSV_HEADERS = [
  'call_id',
  'type',
  'user_phrase',
  'natural_phrase',
  'retrieval_result',
  'parrot_similarity',
  'parrot_blocked',
  'chansik_verdict',
] as const;

export const REVIEW_DRAFT_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['grammar', 'blocked', 'korean_fallback', 'too_simple', 'asked'],
          },
          user_phrase: { type: 'string' },
          natural_phrase: { type: 'string' },
          reason_ko: { type: 'string' },
          evidence: { type: 'string' },
          retrieval_result: {
            type: 'string',
            enum: ['self_correct', 'hinted_correct', 'failed', 'not_elicited', ''],
          },
        },
        required: ['type', 'user_phrase', 'natural_phrase'],
      },
    },
  },
  required: ['items'],
} as const;

const DEFAULT_REVIEW_TIMEOUT_MS = 60_000;

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Distinguishes Korean-only utterances asking for an English expression ('asked' / AskedPhrase)
 * from Korean fallback inside English conversation ('korean_fallback' Mistake) per §5 / v1.8.
 */
export function isAskingEnglishExpression(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return (
    /영어로\s*(뭐라고|어떻게|무슨|뭐예요|뭐야|하나요|말해요|표현)/.test(trimmed) ||
    /영어\s*표현(이|을|은|\s*뭐)/.test(trimmed) ||
    /\bhow\s+(do|can|would)\s+(i|you)\s+say\b/i.test(trimmed)
  );
}

export function resolveReviewItemType(
  userPhrase: string,
  rawType: GoldenReviewItemType,
): GoldenReviewItemType {
  if (rawType === 'asked') {
    return 'asked';
  }
  if (rawType === 'korean_fallback' && isAskingEnglishExpression(userPhrase)) {
    return 'asked';
  }
  return rawType;
}

function escapeCsvField(value: string): string {
  if (
    value.includes('"') ||
    value.includes(',') ||
    value.includes('\n') ||
    value.includes('\r')
  ) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Formats GoldenCsvRow entries using RFC 4180 quoting and '\n' line endings.
 * Rows are deterministically ordered by call_id ascending, preserving original item order.
 */
export function toCsv(rows: readonly GoldenCsvRow[]): string {
  const sorted = [...rows].sort((a, b) => compareCodeUnits(a.call_id, b.call_id));
  const lines: string[] = [CSV_HEADERS.join(',')];
  for (const row of sorted) {
    const fields = [
      row.call_id,
      row.type,
      row.user_phrase,
      row.natural_phrase,
      row.retrieval_result,
      row.parrot_similarity,
      row.parrot_blocked,
      row.chansik_verdict,
    ];
    lines.push(fields.map((field) => escapeCsvField(field)).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function normalizeDraftItems(output: ReviewDraftOutput): ReviewDraftItem[] {
  if (Array.isArray(output.items)) {
    return output.items;
  }
  const combined: ReviewDraftItem[] = [];
  if (Array.isArray(output.mistakes)) {
    combined.push(...output.mistakes);
  }
  if (Array.isArray(output.asked_phrases)) {
    for (const asked of output.asked_phrases) {
      combined.push({
        type: 'asked',
        user_phrase: asked.user_phrase || asked.korean_text || '',
        natural_phrase: asked.natural_phrase,
        retrieval_result: '',
      });
    }
  }
  return combined;
}

function classifyGoldenError(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; status?: unknown; name?: unknown };
    if (typeof rec.code === 'string' && rec.code.length > 0) {
      return rec.code;
    }
    if (typeof rec.status === 'number') {
      return `HTTP_${rec.status}`;
    }
    if (typeof rec.name === 'string' && rec.name.length > 0) {
      return rec.name;
    }
  }
  return 'UNKNOWN_ERROR';
}

function normalizeMatchText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeMatchPlain(text: string): string {
  return normalizeMatchText(text)
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function findUserTurnIndex(sortedTurns: readonly TranscriptTurn[], item: ReviewDraftItem): number {
  const candidates = [item.evidence, item.user_phrase]
    .map((val) => (typeof val === 'string' ? val.trim() : ''))
    .filter((val) => val.length > 0);

  for (const candidate of candidates) {
    const normCand = normalizeMatchText(candidate);
    if (normCand.length > 0) {
      const idx = sortedTurns.findIndex(
        (turn) => turn.speaker === 'user' && normalizeMatchText(turn.text).includes(normCand),
      );
      if (idx !== -1) {
        return idx;
      }
    }

    const plainCand = normalizeMatchPlain(candidate);
    if (plainCand.length > 0) {
      const idx = sortedTurns.findIndex(
        (turn) => turn.speaker === 'user' && normalizeMatchPlain(turn.text).includes(plainCand),
      );
      if (idx !== -1) {
        return idx;
      }
    }
  }

  return -1;
}

/**
 * Builds the parrot evaluation window strictly from TranscriptTurn records:
 * the 3 AI turns immediately preceding the matched user utterance plus preceding system_nudge turns.
 */
export function selectParrotWindowFromTurns(
  sortedTurns: readonly TranscriptTurn[],
  item: Pick<ReviewDraftItem, 'user_phrase' | 'evidence'>,
): { previousAiTurns: string[]; nudgeTurns: string[] } {
  const matchIdx = findUserTurnIndex(sortedTurns, {
    type: 'grammar',
    user_phrase: item.user_phrase,
    natural_phrase: '',
    evidence: item.evidence,
  });
  const scope = matchIdx !== -1 ? sortedTurns.slice(0, matchIdx) : sortedTurns;
  const previousAiTurns: string[] = [];
  const nudgeTurns: string[] = [];

  for (const turn of scope) {
    const text = turn.text.trim();
    if (text.length === 0) {
      continue;
    }
    if (turn.speaker === 'ai') {
      previousAiTurns.push(text);
    } else if (turn.speaker === 'system_nudge') {
      nudgeTurns.push(text);
    }
  }

  return {
    previousAiTurns: previousAiTurns.slice(-3),
    nudgeTurns,
  };
}

function sortNonEmptyTurns(turns: readonly TranscriptTurn[]): TranscriptTurn[] {
  return [...turns]
    .filter((turn) => turn.text.trim().length > 0)
    .sort((a, b) => a.seq - b.seq || a.offset_ms - b.offset_ms);
}

function extractTranscriptData(sttResult: TranscriptTurn[] | string): {
  userTranscript: string;
  sortedTurns: TranscriptTurn[];
  hasAiTurns: boolean;
  isEmpty: boolean;
} {
  if (typeof sttResult === 'string') {
    const trimmed = sttResult.trim();
    return {
      userTranscript: trimmed,
      sortedTurns: [],
      hasAiTurns: false,
      isEmpty: trimmed.length === 0,
    };
  }

  const sortedTurns = sortNonEmptyTurns(sttResult);

  const userLines: string[] = [];
  let hasAiTurns = false;

  for (const turn of sortedTurns) {
    const text = turn.text.trim();
    if (turn.speaker === 'user') {
      userLines.push(text);
    } else if (turn.speaker === 'ai' || turn.speaker === 'system_nudge') {
      hasAiTurns = true;
    }
  }

  return {
    userTranscript: userLines.join('\n'),
    sortedTurns,
    hasAiTurns,
    isEmpty: userLines.length === 0,
  };
}

function resolveCallTranscript(
  sttResult: TranscriptTurn[] | string,
  sidecarTurns: TranscriptTurn[] | null,
): {
  userTranscript: string;
  sortedTurns: TranscriptTurn[];
  hasAiTurns: boolean;
  coachTurnsText: string;
  isEmpty: boolean;
} {
  const base = extractTranscriptData(sttResult);
  const sortedTurns = sidecarTurns !== null ? sortNonEmptyTurns(sidecarTurns) : base.sortedTurns;
  const coachLines: string[] = [];
  let hasAiTurns = false;

  for (const turn of sortedTurns) {
    if (turn.speaker === 'ai' || turn.speaker === 'system_nudge') {
      hasAiTurns = true;
      coachLines.push(`[seq=${turn.seq}][${turn.speaker}] ${turn.text.trim()}`);
    }
  }

  return {
    userTranscript: base.userTranscript,
    sortedTurns,
    hasAiTurns,
    coachTurnsText: coachLines.join('\n'),
    isEmpty: base.isEmpty,
  };
}

/**
 * Runs the S0-3 golden review pipeline:
 * VERBATIM STT (user track) + optional sidecar AI/nudge turns -> review_draft prompt -> parrot check -> deterministic CSV.
 */
export async function runGolden(deps: GoldenRunDeps): Promise<GoldenRunResult> {
  const calls = [...(await deps.listGoldenCalls())].sort((a, b) =>
    compareCodeUnits(a.call_id, b.call_id),
  );
  const basePrompt = await deps.loadPrompt();
  const timeoutMs = deps.reviewTimeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS;

  const rows: GoldenCsvRow[] = [];
  const skippedCalls: string[] = [];
  const failedCalls: Array<{ call_id: string; error_class: string }> = [];
  let totalJudgeable = 0;
  let totalNotJudgeable = 0;
  let totalBlocked = 0;

  for (const call of calls) {
    const sttStartMs = deps.clock.now().getTime();
    let sttResult: TranscriptTurn[] | string;
    let sidecarTurns: TranscriptTurn[] | null = null;
    try {
      sttResult = await deps.stt.transcribeVerbatim(call.userPcmPath);
      if (deps.loadCallTurns) {
        sidecarTurns = await deps.loadCallTurns(call.call_id);
      }
    } catch (err) {
      const errorClass = classifyGoldenError(err);
      skippedCalls.push(call.call_id);
      failedCalls.push({ call_id: call.call_id, error_class: errorClass });
      deps.log.warn('golden_call_stt_failed', {
        call_id: call.call_id,
        error_class: errorClass,
      });
      continue;
    }

    const extracted = resolveCallTranscript(sttResult, sidecarTurns);

    if (extracted.isEmpty) {
      skippedCalls.push(call.call_id);
      deps.log.info('golden_empty_transcript', {
        call_id: call.call_id,
        stt_ms: Math.max(0, deps.clock.now().getTime() - sttStartMs),
      });
      continue;
    }

    const coachContextSection =
      extracted.coachTurnsText.length > 0
        ? `\n\n## Coach (AI) & System Nudge Turns\n${extracted.coachTurnsText}`
        : '';
    const prompt = `${basePrompt}\n\n## Call ID: ${call.call_id}\n## User VERBATIM Transcript\n${extracted.userTranscript}${coachContextSection}`;
    let items: ReviewDraftItem[];
    try {
      const llmRes = await deps.llm.generateJson<ReviewDraftOutput>({
        role: 'review',
        prompt,
        schema: REVIEW_DRAFT_SCHEMA,
        timeoutMs,
      });
      items = normalizeDraftItems(llmRes.data);
    } catch (err) {
      const errorClass = classifyGoldenError(err);
      skippedCalls.push(call.call_id);
      failedCalls.push({ call_id: call.call_id, error_class: errorClass });
      deps.log.warn('golden_call_json_failed', {
        call_id: call.call_id,
        error_class: errorClass,
      });
      continue;
    }

    let blockedCount = 0;
    let notJudgeableCount = 0;

    for (const item of items) {
      const resolvedType = resolveReviewItemType(item.user_phrase, item.type);
      let parrotSimilarity = '';
      let parrotBlocked: ParrotBlockedValue = 'not_judgeable';

      if (extracted.hasAiTurns) {
        const window = selectParrotWindowFromTurns(extracted.sortedTurns, item);
        const parrot = judgeParrot({
          target: item.natural_phrase,
          previousAiTurns: window.previousAiTurns,
          nudgeTurns: window.nudgeTurns,
        });
        parrotSimilarity = parrot.similarity.toFixed(4);
        parrotBlocked = parrot.blocked ? 'true' : 'false';
        totalJudgeable += 1;
        if (parrot.blocked) {
          blockedCount += 1;
          totalBlocked += 1;
        }
      } else {
        notJudgeableCount += 1;
        totalNotJudgeable += 1;
      }

      const retrievalResult: RetrievalResultKind =
        resolvedType === 'asked' || !extracted.hasAiTurns ? '' : (item.retrieval_result ?? '');

      rows.push({
        call_id: call.call_id,
        type: resolvedType,
        user_phrase: item.user_phrase,
        natural_phrase: item.natural_phrase,
        retrieval_result: retrievalResult,
        parrot_similarity: parrotSimilarity,
        parrot_blocked: parrotBlocked,
        chansik_verdict: '',
      });
    }

    deps.log.info('golden_call_reviewed', {
      call_id: call.call_id,
      item_count: items.length,
      blocked_count: blockedCount,
      not_judgeable_count: notJudgeableCount,
      elapsed_ms: Math.max(0, deps.clock.now().getTime() - sttStartMs),
    });
  }

  return {
    csv: toCsv(rows),
    rows,
    skippedCalls,
    failedCalls,
    parrotSummary: {
      judgeable: totalJudgeable,
      not_judgeable: totalNotJudgeable,
      blocked: totalBlocked,
    },
  };
}

function wrapPcm16kAsWav(pcm: Buffer): Buffer {
  const sampleRateHz = 16000;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRateHz, 24);
  header.writeUInt32LE(sampleRateHz * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export const SUPPORTED_GOLDEN_AUDIO_MIME_TYPES: Readonly<Record<string, string>> = {
  '.pcm': 'audio/wav', // wrapped as 16kHz 16-bit mono WAV before STT upload
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
};

/**
 * Maps supported golden audio file paths or extensions to Gemini STT MIME types.
 * Returns null for unsupported extensions.
 */
export function getGoldenAudioMimeType(filePathOrExt: string): string | null {
  const isBareExt =
    filePathOrExt.startsWith('.') &&
    !filePathOrExt.includes('/') &&
    !filePathOrExt.includes('\\') &&
    filePathOrExt.indexOf('.', 1) === -1;
  const ext = isBareExt ? filePathOrExt.toLowerCase() : path.extname(filePathOrExt).toLowerCase();
  return SUPPORTED_GOLDEN_AUDIO_MIME_TYPES[ext] ?? null;
}

export async function listGoldenFiles(goldenDir: string): Promise<GoldenCallEntry[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(goldenDir);
  } catch {
    return [];
  }
  const calls: GoldenCallEntry[] = [];
  for (const name of entries) {
    if (getGoldenAudioMimeType(name) === null) {
      continue;
    }
    calls.push({
      call_id: path.basename(name, path.extname(name)),
      userPcmPath: path.join(goldenDir, name),
    });
  }
  return calls;
}

/**
 * Loads E-10 TranscriptTurn[] sidecar from spikes/golden/<call_id>.turns.json.
 * Returns null if the sidecar file does not exist (caller treats call as not_judgeable).
 */
export async function loadGoldenSidecarTurns(
  goldenDir: string,
  callId: string,
): Promise<TranscriptTurn[] | null> {
  const sidecarPath = path.join(goldenDir, `${callId}.turns.json`);
  let raw: string;
  try {
    raw = await fs.readFile(sidecarPath, 'utf8');
  } catch (err) {
    if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid golden turns sidecar format for ${callId}`);
  }

  return parsed
    .filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry) &&
        typeof entry === 'object' &&
        typeof (entry as { text?: unknown }).text === 'string' &&
        ((entry as { speaker?: unknown }).speaker === 'ai' ||
          (entry as { speaker?: unknown }).speaker === 'system_nudge' ||
          (entry as { speaker?: unknown }).speaker === 'user'),
    )
    .map((entry, idx) => {
      const speaker = entry.speaker as TurnSpeaker;
      const source: TurnSource =
        entry.source === 'verbatim_stt' || entry.source === 'live_output' || entry.source === 'server'
          ? entry.source
          : speaker === 'user'
            ? 'verbatim_stt'
            : speaker === 'system_nudge'
              ? 'server'
              : 'live_output';
      return {
        seq: typeof entry.seq === 'number' ? entry.seq : idx + 1,
        speaker,
        source,
        text: entry.text as string,
        offset_ms: typeof entry.offset_ms === 'number' ? entry.offset_ms : idx * 1000,
        pause_ms: typeof entry.pause_ms === 'number' ? entry.pause_ms : 0,
      };
    });
}

export type GeminiReviewGenerateContentFn = (params: {
  model: string;
  contents: string;
  config?: {
    responseMimeType?: string;
    responseSchema?: unknown;
  };
}) => Promise<{ text?: string }>;

/**
 * Creates the review LLM adapter wired to REVIEW_DRAFT_SCHEMA via responseSchema.
 */
export function createGeminiReviewLlm(
  generateContent: GeminiReviewGenerateContentFn,
): GoldenRunDeps['llm'] {
  return {
    generateJson: async <T = ReviewDraftOutput>(req: {
      role: 'review';
      prompt: string;
      schema: unknown;
      timeoutMs: number;
    }): Promise<{ data: T }> => {
      const response = await generateContent({
        model: SPIKE_MODEL_IDS.flash,
        contents: req.prompt,
        config: {
          responseMimeType: 'application/json',
          responseSchema: req.schema,
        },
      });
      const text = response.text ?? '{"items":[]}';
      return { data: JSON.parse(text) as T };
    },
  };
}

export async function runGoldenMain(): Promise<void> {
  const clock = new SystemClock();
  const logger = createSpikeLogger(clock);

  const resolvedKey = resolveGeminiApiKey(process.env);
  if (!resolvedKey) {
    logger.error('golden_missing_secrets', {
      message: 'Missing required secrets: ONCALL_V2_GEMINI_API_KEY or GEMINI_API_KEY',
    });
    process.exit(1);
    return;
  }

  // AIS server-side pattern (literals kept for the Republish scanner).
  const apiKey = resolvedKey.apiKey || process.env.GEMINI_API_KEY || process.env.API_KEY || '';
  const ai = new GoogleGenAI({ apiKey });
  const goldenDir = path.resolve(process.cwd(), 'spikes/golden');
  const promptPath = path.resolve(process.cwd(), 'prompts/review_draft.md');
  const outPath = process.env.GOLDEN_OUTPUT_PATH ?? path.join(os.tmpdir(), 'onecall-s0-3-golden.csv');

  const result = await runGolden({
    listGoldenCalls: () => listGoldenFiles(goldenDir),
    loadCallTurns: (callId) => loadGoldenSidecarTurns(goldenDir, callId),
    loadPrompt: () => fs.readFile(promptPath, 'utf8'),
    clock,
    log: logger,
    stt: {
      transcribeVerbatim: async (audioPath: string): Promise<string> => {
        const raw = await fs.readFile(audioPath);
        const ext = path.extname(audioPath).toLowerCase();
        const mimeType = getGoldenAudioMimeType(ext);
        if (!mimeType) {
          throw new Error(`Unsupported golden audio extension: ${ext || '(none)'}`);
        }
        const dataBuf = ext === '.pcm' ? wrapPcm16kAsWav(raw) : raw;
        const response = await ai.models.generateContent({
          model: SPIKE_MODEL_IDS.transcribe,
          contents: [
            { text: 'Transcribe this English learner speech verbatim without correcting grammar or omitting hesitations.' },
            { inlineData: { mimeType, data: dataBuf.toString('base64') } },
          ],
        });
        return response.text ?? '';
      },
    },
    llm: createGeminiReviewLlm((params) => ai.models.generateContent(params)),
  });

  await fs.writeFile(outPath, result.csv, 'utf8');
  logger.info('golden_run_complete', {
    row_count: result.rows.length,
    skipped_count: result.skippedCalls.length,
    out_path: outPath,
  });
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  void runGoldenMain().catch((err: unknown) => {
    const logger = createSpikeLogger(new SystemClock());
    logger.error('golden_run_fatal', { error_class: classifyGoldenError(err) });
    process.exit(1);
  });
}
