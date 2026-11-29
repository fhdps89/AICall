/**
 * `usedCorrectly` from the post-call review: which already-known mistakes the learner got
 * right in this call (QZ-03).
 *
 * The model used to return bare ids and a false positive meant a permanent graduation. It now
 * returns `{ id, evidence }` where `evidence` is the learner's own sentence, and a claim only
 * counts when that sentence can be found in the call's learner transcript. The old `string[]`
 * shape is still parsed (an older server/client may send it) but carries no evidence, so it
 * never promotes anything.
 *
 * Shared by `server.ts` (/api/review) and `persistReview.ts`; imports use `.ts` so Node can load it.
 */
import { verifyAgainstTranscript } from "../lecture/lectureSource.ts";

export interface UsedCorrectlyClaim {
  id: string;
  evidence: string;
}

const MAX_EVIDENCE_CHARS = 300;

/** Accept `{id, evidence}[]` and the legacy `string[]`; anything else is ignored. */
export function parseUsedCorrectly(raw: unknown): UsedCorrectlyClaim[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, UsedCorrectlyClaim>();
  for (const entry of raw) {
    let id = "";
    let evidence = "";
    if (typeof entry === "string") {
      id = entry.trim();
    } else if (entry && typeof entry === "object") {
      const e = entry as { id?: unknown; evidence?: unknown };
      if (typeof e.id === "string") id = e.id.trim();
      if (typeof e.evidence === "string") evidence = e.evidence.trim().slice(0, MAX_EVIDENCE_CHARS);
    }
    if (!id) continue;
    const prev = byId.get(id);
    if (!prev || (!prev.evidence && evidence)) byId.set(id, { id, evidence });
  }
  return Array.from(byId.values());
}

/**
 * Keep only claims whose evidence appears in the learner's transcript. An empty corpus or an
 * empty evidence string fails closed: nothing can be promoted without proof.
 */
export function verifiedUsedCorrectly(raw: unknown, corpus: string): UsedCorrectlyClaim[] {
  const text = String(corpus || "");
  return parseUsedCorrectly(raw).filter((c) => c.evidence !== "" && verifyAgainstTranscript(c.evidence, text).ok);
}
