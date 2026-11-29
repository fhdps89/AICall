/**
 * Gemini Live context window compression (H1-보수, docs/plan/live-cost-optimization-proposal.md 3·6장 2단계).
 *
 * gemini-3.8-live has no context caching, so every turn re-bills the whole conversation so far.
 * Without explicit values the API compresses only at 80% of the model's context window (~105k tokens),
 * which a 10-minute call (~22.5k tokens) never reaches. 12k/6k keeps the re-billed context between
 * ~6k and ~12k tokens (about 2 compressions per 10-minute call).
 *
 * API (https://ai.google.dev/api/live#ContextWindowCompressionConfig):
 *   contextWindowCompression: { triggerTokens: int64, slidingWindow: { targetTokens: int64 } }
 * The sliding window drops the oldest turns; system instructions always stay at the start.
 * int64 values are sent as decimal strings (proto3 JSON form; @google/genai types them as string).
 */
export const LIVE_COMPRESSION_DEFAULT = { trigger: 12_000, target: 6_000 } as const;
/** Experiment arm of the A/B (CL-10): the tutor forgetting the lesson flow may come from 12k/6k being too tight. */
export const LIVE_COMPRESSION_EXPERIMENT = { trigger: 24_000, target: 12_000 } as const;

const MIN_TRIGGER = 4_000;
const MAX_TRIGGER = 100_000;

function intOrNull(v: string | null | undefined): number | null {
  if (typeof v !== "string" || !/^\d+$/.test(v.trim())) return null;
  const n = Number(v.trim());
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Thresholds for one run. `profile`: "experiment" / "24k" picks 24k/12k; anything else is the default 12k/6k.
 * `trigger` and `target` (both needed) override either profile for finer experiments. Invalid values (not integers,
 * outside 4k-100k, target not below trigger) fall back to the default instead of breaking the call setup.
 * Pure; the module constants below feed it from the environment.
 */
export function resolveLiveCompression(flags: {
  profile?: string | null;
  trigger?: string | null;
  target?: string | null;
}): { trigger: number; target: number } {
  const base = /^(experiment|24k)$/i.test((flags.profile ?? "").trim())
    ? LIVE_COMPRESSION_EXPERIMENT
    : LIVE_COMPRESSION_DEFAULT;
  const given = (v: string | null | undefined) => typeof v === "string" && v.trim() !== "";
  if (!given(flags.trigger) && !given(flags.target)) return { trigger: base.trigger, target: base.target };
  const trigger = intOrNull(flags.trigger);
  const target = intOrNull(flags.target);
  if (
    trigger !== null &&
    target !== null &&
    trigger >= MIN_TRIGGER &&
    trigger <= MAX_TRIGGER &&
    target >= 1_000 &&
    target < trigger
  ) {
    return { trigger, target };
  }
  return { trigger: LIVE_COMPRESSION_DEFAULT.trigger, target: LIVE_COMPRESSION_DEFAULT.target };
}

/**
 * Where the A/B flag comes from: the server env (LIVE_COMPRESSION_PROFILE / _TRIGGER_TOKENS / _TARGET_TOKENS, read by
 * the proxy relay) or, in the browser, the build env (VITE_LIVE_COMPRESSION_*) and then the localStorage key
 * `onecall.liveCompression` ("experiment") for the direct connection. All unset = 12k/6k, as before.
 */
function readCompressionFlags(): { profile?: string | null; trigger?: string | null; target?: string | null } {
  let profile: string | null | undefined;
  let trigger: string | null | undefined;
  let target: string | null | undefined;
  try {
    const env = typeof process !== "undefined" ? process.env : undefined;
    profile = env?.LIVE_COMPRESSION_PROFILE;
    trigger = env?.LIVE_COMPRESSION_TRIGGER_TOKENS;
    target = env?.LIVE_COMPRESSION_TARGET_TOKENS;
  } catch {
    /* no process in the browser */
  }
  try {
    const viteEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    profile = profile ?? viteEnv?.VITE_LIVE_COMPRESSION_PROFILE;
    trigger = trigger ?? viteEnv?.VITE_LIVE_COMPRESSION_TRIGGER_TOKENS;
    target = target ?? viteEnv?.VITE_LIVE_COMPRESSION_TARGET_TOKENS;
  } catch {
    /* import.meta.env is only there under Vite */
  }
  try {
    if (!profile && typeof localStorage !== "undefined") profile = localStorage.getItem("onecall.liveCompression");
  } catch {
    /* storage can be blocked */
  }
  return { profile, trigger, target };
}

const RESOLVED_COMPRESSION = resolveLiveCompression(readCompressionFlags());
export const LIVE_COMPRESSION_TRIGGER_TOKENS = RESOLVED_COMPRESSION.trigger;
export const LIVE_COMPRESSION_TARGET_TOKENS = RESOLVED_COMPRESSION.target;

export interface LiveContextWindowCompression {
  triggerTokens: string;
  slidingWindow: { targetTokens: string };
}

/** Fresh object each call so callers can't mutate a shared config. */
export function buildLiveContextWindowCompression(): LiveContextWindowCompression {
  return {
    triggerTokens: String(LIVE_COMPRESSION_TRIGGER_TOKENS),
    slidingWindow: { targetTokens: String(LIVE_COMPRESSION_TARGET_TOKENS) },
  };
}

/**
 * Average re-billed history used by the duration-based estimate (usageService/learningLog).
 * After the first compression the history saw-tooths between target and trigger, so the mean is
 * about (target + trigger) / 2. Matches the proposal's 12k/6k figure (~$1.03 Live per 10-min call).
 */
export const LIVE_COMPRESSED_CONTEXT_AVG_TOKENS =
  (LIVE_COMPRESSION_TRIGGER_TOKENS + LIVE_COMPRESSION_TARGET_TOKENS) / 2;

export type LiveContextCompressionState = "on" | "off" | "unknown";

/**
 * Per-call compression state across (re)connections. Direct setup always sends compression ("on");
 * the relay reports it in 'ready'. One connection without compression makes the whole call "off".
 */
export function mergeLiveContextCompression(
  prev: LiveContextCompressionState,
  next: LiveContextCompressionState
): LiveContextCompressionState {
  if (prev === "off" || next === "off") return "off";
  if (prev === "on" || next === "on") return "on";
  return "unknown";
}

/** Relay 'ready' payload → state (older servers don't send the field). */
export function compressionFromReady(value: unknown): LiveContextCompressionState {
  return value === true ? "on" : value === false ? "off" : "unknown";
}
