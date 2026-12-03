import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { FixedClock } from '../../../server/adapters/clock.js';
import { createSpikeLogger } from '../../../spikes/s0-1/logger.js';
import {
  createGeminiReviewLlm,
  CSV_HEADERS,
  getGoldenAudioMimeType,
  loadGoldenSidecarTurns,
  REVIEW_DRAFT_SCHEMA,
  runGolden,
  selectParrotWindowFromTurns,
  toCsv,
  type GoldenCallEntry,
  type ReviewDraftOutput,
  type TranscriptTurn,
} from '../../../spikes/s0-3/golden-run.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

const FORBIDDEN_AUDIO_EXTS = new Set([
  '.wav',
  '.mp3',
  '.pcm',
  '.m4a',
  '.webm',
  '.ogg',
  '.flac',
]);

const TRANSCRIPT_ARTIFACT_EXTS = new Set(['.txt', '.json', '.csv']);

function findForbiddenTrackedFiles(trackedFiles: readonly string[]): string[] {
  return trackedFiles.filter((rawPath) => {
    const relPath = rawPath.replace(/\\/g, '/');
    const ext = path.extname(relPath).toLowerCase();
    if (FORBIDDEN_AUDIO_EXTS.has(ext)) {
      return true;
    }
    if (relPath.startsWith('spikes/golden/')) {
      return true;
    }
    if (
      TRANSCRIPT_ARTIFACT_EXTS.has(ext) &&
      (relPath.startsWith('spikes/golden/') || path.basename(relPath).toLowerCase().includes('transcript'))
    ) {
      return true;
    }
    return false;
  });
}

async function listGitTrackedFiles(repoRoot: string): Promise<string[]> {
  const { stdout } = await execFileAsync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.split('\0').filter((entry) => entry.length > 0);
}

describe('spikes/s0-3/golden-run', () => {
  it('produces byte-identical RFC 4180 CSV ordered by call_id with parrot checks, Korean rules, and empty transcript skipping', async () => {
    const clock = new FixedClock('2026-12-03T01:00:00.000Z');
    const logLines: string[] = [];
    const log = createSpikeLogger(clock, (line) => logLines.push(line));

    // Deliberately unsorted call_id list to verify deterministic call_id ascending sort
    const calls: GoldenCallEntry[] = [
      { call_id: 'call_02', userPcmPath: '/tmp/FAKE_call_02.pcm' },
      { call_id: 'call_03_empty', userPcmPath: '/tmp/FAKE_call_03.pcm' },
      { call_id: 'call_01', userPcmPath: '/tmp/FAKE_call_01.pcm' },
    ];

    const transcripts: Record<string, TranscriptTurn[] | string> = {
      '/tmp/FAKE_call_01.pcm': [
        {
          seq: 1,
          speaker: 'ai',
          source: 'live_output',
          text: 'Good morning, welcome!',
          offset_ms: 0,
          pause_ms: 0,
        },
        {
          seq: 2,
          speaker: 'user',
          source: 'verbatim_stt',
          text: 'He said, "I go yesterday" and then 어제 체크인 했어요. 체크인을 영어로 뭐라고 해요?',
          offset_ms: 1200,
          pause_ms: 150,
        },
      ],
      '/tmp/FAKE_call_02.pcm': [
        {
          seq: 1,
          speaker: 'ai',
          source: 'live_output',
          text: 'Maybe you would like to check in at the front desk',
          offset_ms: 0,
          pause_ms: 0,
        },
        {
          seq: 2,
          speaker: 'user',
          source: 'verbatim_stt',
          text: 'I want check in.',
          offset_ms: 1000,
          pause_ms: 0,
        },
      ],
      '/tmp/FAKE_call_03.pcm': [],
    };

    const llmCalls: string[] = [];
    const llmResponses: Record<string, ReviewDraftOutput> = {
      call_01: {
        items: [
          {
            type: 'grammar',
            user_phrase: 'He said, "I go yesterday"',
            natural_phrase: 'He said, "I went yesterday"',
            retrieval_result: 'self_correct',
          },
          {
            type: 'korean_fallback',
            user_phrase: '어제 체크인 했어요',
            natural_phrase: 'I checked in yesterday',
            retrieval_result: '',
          },
          {
            type: 'korean_fallback',
            user_phrase: '체크인을 영어로 뭐라고 해요?',
            natural_phrase: 'How do I say check in?',
            retrieval_result: '',
          },
        ],
      },
      call_02: {
        items: [
          {
            type: 'too_simple',
            user_phrase: 'I want check in',
            natural_phrase: "I'd like to check in",
            retrieval_result: 'self_correct',
          },
        ],
      },
    };

    const result = await runGolden({
      listGoldenCalls: () => calls,
      loadPrompt: () => 'FAKE_REVIEW_PROMPT',
      clock,
      log,
      stt: {
        transcribeVerbatim: async (pcmPath) => {
          clock.advanceBy(100);
          return transcripts[pcmPath] ?? '';
        },
      },
      llm: {
        generateJson: async <T = ReviewDraftOutput>(req: {
          role: 'review';
          prompt: string;
          schema: unknown;
          timeoutMs: number;
        }) => {
          expect(req.role).toBe('review');
          const match = /## Call ID: (\S+)/.exec(req.prompt);
          const callId = match?.[1] ?? '';
          llmCalls.push(callId);
          return { data: llmResponses[callId] as T };
        },
      },
    });

    const expectedCsv =
      [
        CSV_HEADERS.join(','),
        'call_01,grammar,"He said, ""I go yesterday""","He said, ""I went yesterday""",self_correct,0.0000,false,',
        'call_01,korean_fallback,어제 체크인 했어요,I checked in yesterday,,0.0000,false,',
        'call_01,asked,체크인을 영어로 뭐라고 해요?,How do I say check in?,,0.0000,false,',
        'call_02,too_simple,I want check in,I\'d like to check in,self_correct,1.0000,true,',
      ].join('\n') + '\n';

    expect(result.csv).toBe(expectedCsv);
    expect(Buffer.from(result.csv, 'utf8')).toEqual(Buffer.from(expectedCsv, 'utf8'));
    expect(result.skippedCalls).toEqual(['call_03_empty']);
    expect(llmCalls).toEqual(['call_01', 'call_02']);

    // Verify empty transcript logged without raw transcript text
    const emptyLog = logLines.find((l) => l.includes('golden_empty_transcript'));
    expect(emptyLog).toBeDefined();
    expect(emptyLog).toContain('call_03_empty');
    expect(logLines.join('\n')).not.toContain('어제 체크인 했어요');
  });

  it('escapes commas, quotes, and newlines per RFC 4180 in toCsv', () => {
    const csv = toCsv([
      {
        call_id: 'b_call',
        type: 'blocked',
        user_phrase: 'line1\nline2',
        natural_phrase: 'say, "hello"',
        retrieval_result: 'failed',
        parrot_similarity: '0.2500',
        parrot_blocked: 'false',
        chansik_verdict: '',
      },
      {
        call_id: 'a_call',
        type: 'grammar',
        user_phrase: 'simple',
        natural_phrase: 'clean',
        retrieval_result: 'not_elicited',
        parrot_similarity: '0.0000',
        parrot_blocked: 'false',
        chansik_verdict: '',
      },
    ]);

    const expected =
      [
        CSV_HEADERS.join(','),
        'a_call,grammar,simple,clean,not_elicited,0.0000,false,',
        'b_call,blocked,"line1\nline2","say, ""hello""",failed,0.2500,false,',
      ].join('\n') + '\n';

    expect(csv).toBe(expected);
  });

  it('keeps spikes/golden/ ignored in .gitignore and contains zero tracked audio, golden, or transcript files via git ls-files', async () => {
    const gitignore = await fs.readFile(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    const gitignoreLines = gitignore.split(/\r?\n/).map((line) => line.trim());
    expect(gitignoreLines).toContain('spikes/golden/');

    const trackedFiles = await listGitTrackedFiles(REPO_ROOT);
    expect(trackedFiles.length).toBeGreaterThan(0);
    expect(findForbiddenTrackedFiles(trackedFiles)).toEqual([]);

    // Confirm check logic ignores untracked working-tree files and catches forbidden tracked entries
    expect(
      findForbiddenTrackedFiles(['spikes/s0-3/golden-run.ts', 'prompts/review_draft.md', 'package.json']),
    ).toEqual([]);
    expect(
      findForbiddenTrackedFiles([
        'spikes/golden/sample.wav',
        'spikes/golden/notes.txt',
        'tmp/call_transcript.json',
        'data/user_transcript.csv',
        'audio/sample.mp3',
      ]),
    ).toEqual([
      'spikes/golden/sample.wav',
      'spikes/golden/notes.txt',
      'tmp/call_transcript.json',
      'data/user_transcript.csv',
      'audio/sample.mp3',
    ]);
  });

  it('selects only the 3 AI turns and system_nudge turns immediately preceding the target user turn in seq order', async () => {
    const clock = new FixedClock('2026-12-03T01:30:00.000Z');
    const log = createSpikeLogger(clock, () => {});

    // Deliberately unsorted input to verify seq-based ordering
    const turns: TranscriptTurn[] = [
      {
        seq: 7,
        speaker: 'ai',
        source: 'live_output',
        text: 'post utterance later zebra turn',
        offset_ms: 6000,
        pause_ms: 0,
      },
      {
        seq: 2,
        speaker: 'ai',
        source: 'live_output',
        text: 'second prior bravo phrase',
        offset_ms: 1000,
        pause_ms: 0,
      },
      {
        seq: 6,
        speaker: 'user',
        source: 'verbatim_stt',
        text: 'I want check out late please',
        offset_ms: 5000,
        pause_ms: 100,
      },
      {
        seq: 3,
        speaker: 'system_nudge',
        source: 'server',
        text: 'nudge mention delta receipt',
        offset_ms: 2000,
        pause_ms: 0,
      },
      {
        seq: 1,
        speaker: 'ai',
        source: 'live_output',
        text: 'oldest excluded alpha phrase',
        offset_ms: 0,
        pause_ms: 0,
      },
      {
        seq: 5,
        speaker: 'ai',
        source: 'live_output',
        text: 'fourth prior echo phrase',
        offset_ms: 4000,
        pause_ms: 0,
      },
      {
        seq: 4,
        speaker: 'ai',
        source: 'live_output',
        text: 'third prior charlie phrase',
        offset_ms: 3000,
        pause_ms: 0,
      },
    ];

    const window = selectParrotWindowFromTurns(
      [...turns].sort((a, b) => a.seq - b.seq),
      { user_phrase: 'I want check out late' },
    );
    expect(window.previousAiTurns).toEqual([
      'second prior bravo phrase',
      'third prior charlie phrase',
      'fourth prior echo phrase',
    ]);
    expect(window.nudgeTurns).toEqual(['nudge mention delta receipt']);

    const result = await runGolden({
      listGoldenCalls: () => [{ call_id: 'call_seq', userPcmPath: '/tmp/FAKE_seq.pcm' }],
      loadPrompt: () => 'FAKE_PROMPT',
      clock,
      log,
      stt: { transcribeVerbatim: async () => turns },
      llm: {
        generateJson: async <T = ReviewDraftOutput>() => ({
          data: {
            items: [
              {
                type: 'too_simple',
                user_phrase: 'I want check out late',
                natural_phrase: 'oldest excluded alpha phrase',
                retrieval_result: 'self_correct',
              },
              {
                type: 'too_simple',
                user_phrase: 'I want check out late',
                natural_phrase: 'post utterance later zebra turn',
                retrieval_result: 'self_correct',
              },
              {
                type: 'too_simple',
                user_phrase: 'I want check out late',
                natural_phrase: 'second prior bravo phrase',
                retrieval_result: 'self_correct',
              },
              {
                type: 'too_simple',
                user_phrase: 'I want check out late',
                natural_phrase: 'nudge mention delta receipt',
                retrieval_result: 'self_correct',
              },
            ],
          } as T,
        }),
      },
    });

    expect(result.rows.map((r) => r.parrot_blocked)).toEqual(['false', 'false', 'true', 'true']);
  });

  it('marks parrot_blocked as not_judgeable and excludes from false-positive aggregation when AI turns are absent', async () => {
    const clock = new FixedClock('2026-12-03T01:40:00.000Z');
    const log = createSpikeLogger(clock, () => {});

    const result = await runGolden({
      listGoldenCalls: () => [
        { call_id: 'call_str', userPcmPath: '/tmp/str.wav' },
        { call_id: 'call_user_only', userPcmPath: '/tmp/user_only.wav' },
        { call_id: 'call_with_ai', userPcmPath: '/tmp/with_ai.wav' },
      ],
      loadPrompt: () => 'FAKE_PROMPT',
      clock,
      log,
      stt: {
        transcribeVerbatim: async (p) => {
          if (p.endsWith('str.wav')) return 'I go yesterday';
          if (p.endsWith('user_only.wav')) {
            return [
              {
                seq: 1,
                speaker: 'user',
                source: 'verbatim_stt',
                text: 'I go yesterday',
                offset_ms: 0,
                pause_ms: 0,
              },
            ];
          }
          return [
            { seq: 1, speaker: 'ai', source: 'live_output', text: 'Tell me about your trip.', offset_ms: 0, pause_ms: 0 },
            { seq: 2, speaker: 'user', source: 'verbatim_stt', text: 'I go yesterday', offset_ms: 500, pause_ms: 0 },
          ];
        },
      },
      llm: {
        generateJson: async <T = ReviewDraftOutput>() => ({
          data: {
            items: [
              {
                type: 'grammar',
                user_phrase: 'I go yesterday',
                natural_phrase: 'I went yesterday',
                retrieval_result: 'self_correct',
              },
            ],
          } as T,
        }),
      },
    });

    const rowByCall = new Map(result.rows.map((r) => [r.call_id, r]));
    expect(rowByCall.get('call_str')?.parrot_blocked).toBe('not_judgeable');
    expect(rowByCall.get('call_str')?.parrot_similarity).toBe('');
    expect(rowByCall.get('call_user_only')?.parrot_blocked).toBe('not_judgeable');
    expect(rowByCall.get('call_user_only')?.parrot_similarity).toBe('');
    expect(rowByCall.get('call_with_ai')?.parrot_blocked).toBe('false');
    expect(rowByCall.get('call_with_ai')?.parrot_similarity).toBe('0.3333');

    expect(result.parrotSummary).toEqual({
      judgeable: 1,
      not_judgeable: 2,
      blocked: 0,
    });
  });

  it('maps supported audio extensions to exact MIME types and rejects unsupported extensions', () => {
    expect(getGoldenAudioMimeType('.wav')).toBe('audio/wav');
    expect(getGoldenAudioMimeType('.mp3')).toBe('audio/mpeg');
    expect(getGoldenAudioMimeType('.m4a')).toBe('audio/mp4');
    expect(getGoldenAudioMimeType('.ogg')).toBe('audio/ogg');
    expect(getGoldenAudioMimeType('.flac')).toBe('audio/flac');
    expect(getGoldenAudioMimeType('.webm')).toBe('audio/webm');
    expect(getGoldenAudioMimeType('.pcm')).toBe('audio/wav');
    expect(getGoldenAudioMimeType('/tmp/golden/CALL_01.MP3')).toBe('audio/mpeg');
    expect(getGoldenAudioMimeType('/tmp/golden/call_02.M4A')).toBe('audio/mp4');
    expect(getGoldenAudioMimeType('.txt')).toBeNull();
    expect(getGoldenAudioMimeType('.aac')).toBeNull();
    expect(getGoldenAudioMimeType('no_ext')).toBeNull();
  });

  it('wires REVIEW_DRAFT_SCHEMA into generateContent config and skips only calls whose JSON parsing fails', async () => {
    const clock = new FixedClock('2026-12-03T01:50:00.000Z');
    const logLines: string[] = [];
    const log = createSpikeLogger(clock, (line) => logLines.push(line));
    const capturedConfigs: Array<{ responseMimeType?: string; responseSchema?: unknown } | undefined> = [];

    const llm = createGeminiReviewLlm(async (params) => {
      capturedConfigs.push(params.config);
      if (params.contents.includes('Call ID: call_bad_json')) {
        return { text: '{ invalid json' };
      }
      return {
        text: JSON.stringify({
          items: [
            {
              type: 'grammar',
              user_phrase: 'I go home',
              natural_phrase: 'I went home',
              retrieval_result: 'not_elicited',
            },
          ],
        }),
      };
    });

    const result = await runGolden({
      listGoldenCalls: () => [
        { call_id: 'call_bad_json', userPcmPath: '/tmp/bad.wav' },
        { call_id: 'call_good', userPcmPath: '/tmp/good.wav' },
      ],
      loadPrompt: () => 'FAKE_PROMPT',
      clock,
      log,
      stt: {
        transcribeVerbatim: async () => [
          { seq: 1, speaker: 'ai', source: 'live_output', text: 'Where did you go?', offset_ms: 0, pause_ms: 0 },
          { seq: 2, speaker: 'user', source: 'verbatim_stt', text: 'I go home', offset_ms: 500, pause_ms: 0 },
        ],
      },
      llm,
    });

    expect(capturedConfigs).toHaveLength(2);
    for (const cfg of capturedConfigs) {
      expect(cfg?.responseMimeType).toBe('application/json');
      expect(cfg?.responseSchema).toEqual(REVIEW_DRAFT_SCHEMA);
    }

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.call_id).toBe('call_good');
    expect(result.skippedCalls).toEqual(['call_bad_json']);
    expect(result.failedCalls).toEqual([{ call_id: 'call_bad_json', error_class: 'SyntaxError' }]);
    const failLog = logLines.find((l) => l.includes('golden_call_json_failed'));
    expect(failLog).toBeDefined();
    expect(failLog).toContain('call_bad_json');
    expect(failLog).not.toContain('{ invalid json');
  });

  it('loads sidecar turns via loadCallTurns for judgeable rows and coach prompt context, while marking missing sidecar as not_judgeable', async () => {
    const clock = new FixedClock('2026-12-03T01:55:00.000Z');
    const log = createSpikeLogger(clock, () => {});
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'onecall-golden-sidecar-'));

    try {
      const sidecarTurns: TranscriptTurn[] = [
        {
          seq: 1,
          speaker: 'ai',
          source: 'live_output',
          text: 'Could you try saying I would like to check in?',
          offset_ms: 0,
          pause_ms: 0,
        },
        {
          seq: 2,
          speaker: 'system_nudge',
          source: 'server',
          text: 'Prompt user for check-in phrase.',
          offset_ms: 800,
          pause_ms: 0,
        },
        {
          seq: 3,
          speaker: 'user',
          source: 'verbatim_stt',
          text: 'I want check in.',
          offset_ms: 1500,
          pause_ms: 100,
        },
      ];
      await fs.writeFile(
        path.join(tempDir, 'call_with_sidecar.turns.json'),
        JSON.stringify(sidecarTurns),
        'utf8',
      );

      const capturedPrompts = new Map<string, string>();
      const result = await runGolden({
        listGoldenCalls: () => [
          { call_id: 'call_no_sidecar', userPcmPath: path.join(tempDir, 'call_no_sidecar.wav') },
          { call_id: 'call_with_sidecar', userPcmPath: path.join(tempDir, 'call_with_sidecar.wav') },
        ],
        loadCallTurns: (callId) => loadGoldenSidecarTurns(tempDir, callId),
        loadPrompt: () => 'FAKE_PROMPT',
        clock,
        log,
        stt: {
          transcribeVerbatim: async () => 'I want check in.',
        },
        llm: {
          generateJson: async <T = ReviewDraftOutput>(req: {
            role: 'review';
            prompt: string;
            schema: unknown;
            timeoutMs: number;
          }) => {
            const match = /## Call ID: (\S+)/.exec(req.prompt);
            const callId = match?.[1] ?? '';
            capturedPrompts.set(callId, req.prompt);
            return {
              data: {
                items: [
                  {
                    type: 'too_simple',
                    user_phrase: 'I want check in.',
                    natural_phrase: "I'd like to check in",
                    retrieval_result: 'self_correct',
                  },
                ],
              } as T,
            };
          },
        },
      });

      expect(capturedPrompts.get('call_with_sidecar')).toContain('## Coach (AI) & System Nudge Turns');
      expect(capturedPrompts.get('call_with_sidecar')).toContain(
        'Could you try saying I would like to check in?',
      );
      expect(capturedPrompts.get('call_no_sidecar')).not.toContain('## Coach (AI) & System Nudge Turns');

      const rowByCall = new Map(result.rows.map((r) => [r.call_id, r]));
      expect(rowByCall.get('call_with_sidecar')?.parrot_blocked).toBe('true');
      expect(rowByCall.get('call_with_sidecar')?.parrot_similarity).toBe('1.0000');
      expect(rowByCall.get('call_with_sidecar')?.retrieval_result).toBe('self_correct');

      expect(rowByCall.get('call_no_sidecar')?.parrot_blocked).toBe('not_judgeable');
      expect(rowByCall.get('call_no_sidecar')?.parrot_similarity).toBe('');
      expect(rowByCall.get('call_no_sidecar')?.retrieval_result).toBe('');
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('isolates per-call STT exceptions into failedCalls (error_class only) and outputs CSV for remaining calls', async () => {
    const clock = new FixedClock('2026-12-03T01:58:00.000Z');
    const logLines: string[] = [];
    const log = createSpikeLogger(clock, (line) => logLines.push(line));

    const result = await runGolden({
      listGoldenCalls: () => [
        { call_id: 'call_stt_fail', userPcmPath: '/tmp/fail.wav' },
        { call_id: 'call_ok', userPcmPath: '/tmp/ok.wav' },
      ],
      loadCallTurns: (callId) =>
        callId === 'call_ok'
          ? [
              {
                seq: 1,
                speaker: 'ai',
                source: 'live_output',
                text: 'Where did you travel?',
                offset_ms: 0,
                pause_ms: 0,
              },
              {
                seq: 2,
                speaker: 'user',
                source: 'verbatim_stt',
                text: 'I go yesterday.',
                offset_ms: 500,
                pause_ms: 0,
              },
            ]
          : null,
      loadPrompt: () => 'FAKE_PROMPT',
      clock,
      log,
      stt: {
        transcribeVerbatim: async (audioPath) => {
          if (audioPath.endsWith('fail.wav')) {
            throw Object.assign(new Error('SECRET_RAW_ERROR_DETAIL_429'), { status: 429 });
          }
          return 'I go yesterday.';
        },
      },
      llm: {
        generateJson: async <T = ReviewDraftOutput>() => ({
          data: {
            items: [
              {
                type: 'grammar',
                user_phrase: 'I go yesterday',
                natural_phrase: 'I went yesterday',
                retrieval_result: 'self_correct',
              },
            ],
          } as T,
        }),
      },
    });

    expect(result.failedCalls).toEqual([{ call_id: 'call_stt_fail', error_class: 'HTTP_429' }]);
    expect(Object.keys(result.failedCalls[0] ?? {})).toEqual(['call_id', 'error_class']);
    expect(result.skippedCalls).toEqual(['call_stt_fail']);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.call_id).toBe('call_ok');
    expect(result.csv).toContain('call_ok,grammar,I go yesterday,I went yesterday,self_correct,0.3333,false,');
    expect(result.csv).not.toContain('call_stt_fail');
    expect(logLines.join('\n')).not.toContain('SECRET_RAW_ERROR_DETAIL_429');
    expect(logLines.some((line) => line.includes('golden_call_stt_failed') && line.includes('HTTP_429'))).toBe(true);
  });

  it('exits 1 when both Gemini keys are missing and logs only their names', async () => {
    const decoy = 'FAKE_GOLDEN_DECOY_SECRET_VALUE';
    const env: NodeJS.ProcessEnv = { ...process.env, ONCALL_V2_INTERNAL_SECRET: decoy, PORT: '8098' };
    delete env.ONCALL_V2_GEMINI_API_KEY;
    delete env.GEMINI_API_KEY;
    const tsxBin = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
    const { code, out } = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(tsxBin, ['spikes/s0-3/golden-run.ts'], {
        cwd: REPO_ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      const onData = (buf: Buffer) => {
        out += buf.toString('utf8');
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`golden-run timed out\n${out}`));
      }, 15_000);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, out });
      });
    });
    expect(code).toBe(1);
    expect(out).toContain('Missing required secrets: ONCALL_V2_GEMINI_API_KEY or GEMINI_API_KEY');
    expect(out).not.toContain(decoy);
  });

});
