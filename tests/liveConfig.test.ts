import { test } from "node:test";
import assert from "node:assert/strict";
import { LIVE_MODEL } from "../src/config/models.ts";
import { DEFAULT_VOICE, LIVE_LANGUAGE_CODE, VOICE_OPTIONS } from "../src/config/voices.ts";
import { buildDirectSetup } from "../src/services/providers/liveWire.ts";
import {
  UPSTREAM_CLOSED_WS_CODE,
  UPSTREAM_CLOSED_WS_REASON,
  buildLiveConfigAttempts,
  buildSpeechConfig,
  closeClientOnUpstreamEnd,
  finishUpstreamAttempt,
  isActiveUpstreamAttempt,
} from "../server/liveConfig.ts";

test("buildLiveConfigAttempts speechConfig matches buildDirectSetup across all attempts and voices", () => {
  const inputs: Array<string | undefined> = [
    ...VOICE_OPTIONS.map((v) => v.id),
    "  puck  ",
    "ZEPHYR",
    "InvalidVoice",
    "",
    undefined,
  ];

  for (const voiceInput of inputs) {
    const direct = buildDirectSetup({
      model: LIVE_MODEL,
      voiceName: voiceInput ?? "",
      systemInstruction: "You are a tutor.",
      resumeHandle: "resume-123",
      languageCode: LIVE_LANGUAGE_CODE,
    }) as any;
    const directSpeechConfig = direct.setup.generationConfig.speechConfig;

    const attempts = buildLiveConfigAttempts({
      voiceName: voiceInput,
      systemInstruction: "You are a tutor.",
      resumeHandle: "resume-123",
    });

    assert.equal(attempts.length, 2);
    for (const attempt of attempts) {
      const attemptSpeechConfig = attempt.config.speechConfig as Record<string, unknown>;
      assert.deepEqual(attemptSpeechConfig, directSpeechConfig);
      assert.equal("languageCode" in attemptSpeechConfig, false);
    }
  }
});

test("out-of-list voiceName normalizes to Kore in both direct setup and server liveConfig", () => {
  const direct = buildDirectSetup({
    model: LIVE_MODEL,
    voiceName: "NotSupportedVoice",
    systemInstruction: "sys",
    resumeHandle: null,
    languageCode: LIVE_LANGUAGE_CODE,
  }) as any;

  const attempts = buildLiveConfigAttempts({
    voiceName: "NotSupportedVoice",
    systemInstruction: "sys",
    resumeHandle: null,
  });

  const expected = buildSpeechConfig(DEFAULT_VOICE);
  assert.deepEqual(direct.setup.generationConfig.speechConfig, expected);
  assert.deepEqual(attempts[0].config.speechConfig, expected);
  assert.deepEqual(attempts[1].config.speechConfig, expected);
  assert.equal(expected.voiceConfig && (expected.voiceConfig as any).prebuiltVoiceConfig.voiceName, "Kore");
});

test("buildLiveConfigAttempts preserves attempt 1 resumption/compression and attempt 2 standard structure", () => {
  const attempts = buildLiveConfigAttempts({
    voiceName: "Charon",
    systemInstruction: "sys",
    resumeHandle: "h-1",
  });

  assert.deepEqual(attempts[0].config.sessionResumption, { handle: "h-1" });
  // H1-보수: explicit 12k trigger / 6k target (API default 80% of the window never fires in 10 minutes).
  assert.deepEqual(attempts[0].config.contextWindowCompression, {
    triggerTokens: "12000",
    slidingWindow: { targetTokens: "6000" },
  });
  // PR-12 (CL-05): the plain fallback keeps sessionResumption (same handle); only compression is dropped.
  assert.deepEqual(attempts[1].config.sessionResumption, { handle: "h-1" });
  assert.equal("contextWindowCompression" in attempts[1].config, false);
});

test("live compression config: 12k/6k as int64 strings, fresh object, target < trigger, estimate average", async () => {
  const m = await import("../src/config/liveCompression.ts");
  const { USAGE_ASSUMPTIONS } = await import("../src/config/models.ts");
  const a = m.buildLiveContextWindowCompression();
  const b = m.buildLiveContextWindowCompression();
  assert.deepEqual(a, { triggerTokens: "12000", slidingWindow: { targetTokens: "6000" } });
  assert.notEqual(a, b);
  a.slidingWindow.targetTokens = "1";
  assert.equal(b.slidingWindow.targetTokens, "6000");
  assert.ok(m.LIVE_COMPRESSION_TARGET_TOKENS < m.LIVE_COMPRESSION_TRIGGER_TOKENS);
  assert.equal(m.LIVE_COMPRESSED_CONTEXT_AVG_TOKENS, 9000);
  assert.equal(USAGE_ASSUMPTIONS.liveContextWindowTokens, m.LIVE_COMPRESSED_CONTEXT_AVG_TOKENS);
});

test("direct setup sends the same compression config as the server relay", async () => {
  const { buildDirectSetup } = await import("../src/services/providers/liveWire.ts");
  const setup = buildDirectSetup({ model: "gemini-3.8-live", voiceName: "Kore", systemInstruction: "s", resumeHandle: null }) as any;
  const attempts = buildLiveConfigAttempts({ voiceName: "Kore", systemInstruction: "s" });
  assert.deepEqual(setup.setup.contextWindowCompression, attempts[0].config.contextWindowCompression);
});

test("relay attempts report whether they carry compression (ready.contextCompression)", () => {
  const attempts = buildLiveConfigAttempts({ voiceName: "Kore", systemInstruction: "s" });
  assert.equal(attempts[0].contextCompression, true);
  assert.equal("contextWindowCompression" in attempts[0].config, true);
  assert.equal(attempts[1].contextCompression, false);
  assert.equal("contextWindowCompression" in attempts[1].config, false);
});

test("compression state: one connection without compression makes the call off; old servers are unknown", async () => {
  const { mergeLiveContextCompression: merge, compressionFromReady } = await import("../src/config/liveCompression.ts");
  assert.equal(compressionFromReady(true), "on");
  assert.equal(compressionFromReady(false), "off");
  assert.equal(compressionFromReady(undefined), "unknown");
  assert.equal(merge("unknown", "on"), "on");
  assert.equal(merge("on", "on"), "on");
  assert.equal(merge("on", "off"), "off");
  assert.equal(merge("off", "on"), "off");
  assert.equal(merge("unknown", "unknown"), "unknown");
  assert.equal(merge("on", "unknown"), "on");
});

test("CL-01: closeClientOnUpstreamEnd closes open client WS with 4001 once and skips already closed WS", () => {
  const calls: Array<{ code: number | undefined; reason: string | undefined }> = [];
  const openWs = {
    readyState: 1, // WebSocket.OPEN
    close(code?: number, reason?: string) {
      calls.push({ code, reason });
      openWs.readyState = 2; // WebSocket.CLOSING
    },
  };

  assert.equal(closeClientOnUpstreamEnd(openWs, true), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].code, UPSTREAM_CLOSED_WS_CODE);
  assert.equal(calls[0].reason, UPSTREAM_CLOSED_WS_REASON);
  assert.equal(UPSTREAM_CLOSED_WS_CODE, 4001);

  // Calling again when already closing/closed must not call close a second time.
  assert.equal(closeClientOnUpstreamEnd(openWs, true), false);
  assert.equal(calls.length, 1);

  // When isConnected is false (client disconnected first) or WS already closed, never close.
  const closedWs = {
    readyState: 3, // WebSocket.CLOSED
    close(code?: number, reason?: string) {
      calls.push({ code, reason });
    },
  };
  assert.equal(closeClientOnUpstreamEnd(closedWs, true), false);
  assert.equal(closeClientOnUpstreamEnd({ readyState: 1, close: closedWs.close }, false), false);
  assert.equal(calls.length, 1);
});

test("upstream attempt ownership: attempt 1 timeout + late onclose is ignored after attempt 2 establishes, while attempt 2 onclose closes client with 4001", async () => {
  assert.equal(isActiveUpstreamAttempt(null, 1), false);
  assert.equal(isActiveUpstreamAttempt(undefined, 1), false);
  assert.equal(isActiveUpstreamAttempt(0, 0), false);
  assert.equal(isActiveUpstreamAttempt(2, 1), false);
  assert.equal(isActiveUpstreamAttempt(2, 2), true);

  const sent: string[] = [];
  const closeCalls: Array<{ code: number | undefined; reason: string | undefined }> = [];
  const clientWs = {
    readyState: 1,
    send(data: string) {
      sent.push(data);
    },
    close(code?: number, reason?: string) {
      closeCalls.push({ code, reason });
      clientWs.readyState = 2;
    },
  };

  let activeAttemptId: number | null = null;
  let nextAttemptId = 0;
  let liveSession: { id: string; close: () => void } | null = null;
  let sessionEstablished = false;
  let isConnected = true;

  const finishUpstream = (attemptId: number, payload: Record<string, string>) => {
    const result = finishUpstreamAttempt({
      activeAttemptId,
      attemptId,
      sessionEstablished,
      isConnected,
      clientWs,
      payload,
    });
    if (!result.handled) return false;
    liveSession = null;
    isConnected = result.isConnected;
    return true;
  };

  type Callbacks = {
    onmessage: (msg: unknown) => void;
    onerror: (err: unknown) => void;
    onclose: () => void;
  };

  const createCallbacks = (attemptId: number): Callbacks => ({
    onmessage: (msg: unknown) => {
      if (!isActiveUpstreamAttempt(activeAttemptId, attemptId)) return;
      if (!isConnected) return;
      clientWs.send(JSON.stringify(msg));
    },
    onerror: () => {
      if (!isActiveUpstreamAttempt(activeAttemptId, attemptId)) return;
      finishUpstream(attemptId, { type: "error", error: "live_session_error" });
    },
    onclose: () => {
      if (!isActiveUpstreamAttempt(activeAttemptId, attemptId)) return;
      finishUpstream(attemptId, { type: "sessionClosed" });
    },
  });

  // Attempt 1 starts and times out before resolving.
  const attempt1Id = ++nextAttemptId;
  const cb1 = createCallbacks(attempt1Id);
  let resolveAttempt1!: (s: { id: string; close: () => void }) => void;
  const connectPromise1 = new Promise<{ id: string; close: () => void }>((res) => {
    resolveAttempt1 = res;
  });
  let timedOut1 = false;
  connectPromise1.then((late) => {
    if (timedOut1) late.close();
  });
  timedOut1 = true;

  // Attempt 2 starts and succeeds.
  const attempt2Id = ++nextAttemptId;
  const cb2 = createCallbacks(attempt2Id);
  const session2 = { id: "session-2", close: () => cb2.onclose() };
  liveSession = session2;
  sessionEstablished = true;
  activeAttemptId = attempt2Id;

  // Attempt 1 resolves late -> late.close() triggers cb1.onclose(), plus stale onerror/onmessage.
  const session1 = { id: "session-1", close: () => cb1.onclose() };
  resolveAttempt1(session1);
  await Promise.resolve();
  cb1.onerror(new Error("late error"));
  cb1.onmessage({ type: "stale" });

  assert.equal(closeCalls.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(liveSession, session2);
  assert.equal(isConnected, true);

  // Active attempt 2 onclose is handled -> 4001 close once and session cleared.
  cb2.onclose();
  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0].code, UPSTREAM_CLOSED_WS_CODE);
  assert.equal(closeCalls[0].reason, UPSTREAM_CLOSED_WS_REASON);
  assert.equal(liveSession, null);
  assert.equal(isConnected, false);
  assert.deepEqual(sent, [JSON.stringify({ type: "sessionClosed" })]);
});
