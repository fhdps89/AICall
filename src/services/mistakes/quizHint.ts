/**
 * Quiz hint helpers (QZ-10). The hint is the `reason` text, which explains why naturalPhrase is
 * better and can quote the answer; mask any English word of the answer before showing it.
 */
const ENGLISH_WORD_RE = /[A-Za-z][A-Za-z'’]*/g;

export const HINT_MASK = "___";

function englishWords(text: string): string[] {
  return (String(text || "").match(ENGLISH_WORD_RE) || []).map((w) => w.toLowerCase().replace(/’/g, "'"));
}

/** Replace every English word of `naturalPhrase` found in `reason` with a blank. */
export function maskNaturalTokens(reason: string, naturalPhrase: string): string {
  const secret = new Set(englishWords(naturalPhrase));
  if (secret.size === 0) return String(reason || "");
  return String(reason || "").replace(ENGLISH_WORD_RE, (word) =>
    secret.has(word.toLowerCase().replace(/’/g, "'")) ? HINT_MASK : word
  );
}
