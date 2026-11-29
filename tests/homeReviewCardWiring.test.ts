import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

test("HomeScreen wires MistakeLoadState and avoids duplicate getDueMistakes read", () => {
  const homeSrc = fs.readFileSync(path.join(root, "src/ui/home/HomeScreen.tsx"), "utf8");

  assert.ok(homeSrc.includes("initialMistakeState("));
  assert.equal(homeSrc.includes("getDueMistakes("), false);
  assert.ok(homeSrc.includes('data-testid="review-card-loading"'));
  assert.ok(homeSrc.includes('data-testid="review-card-retry"'));
});

test("QZ-01 / NEW-04: HomeScreen memoizes reviewCardView and QuizModal initializes only on open without resetting on dueMistakes changes", () => {
  const homeSrc = fs.readFileSync(path.join(root, "src/ui/home/HomeScreen.tsx"), "utf8");
  const quizSrc = fs.readFileSync(path.join(root, "src/ui/quiz/QuizModal.tsx"), "utf8");

  assert.match(homeSrc, /useMemo\(\(\)\s*=>\s*reviewCardView\(mistakeState,\s*today\),\s*\[mistakeState,\s*today\]\)/);

  assert.match(quizSrc, /dueMistakesRef\s*=\s*useRef/);
  assert.match(quizSrc, /dueMistakesRef\.current\s*=\s*dueMistakes/);
  assert.match(quizSrc, /dueMistakesRef\.current\.slice\(0,\s*10\)/);
  // Initialization effect must depend on [isOpen], not [isOpen, dueMistakes].
  assert.match(quizSrc, /\},\s*\[isOpen\]\)/);
  assert.equal(/setQueue\(initialItems\)[\s\S]*?\},\s*\[isOpen,\s*dueMistakes\]\)/.test(quizSrc), false);
  // Meaning map update must use functional updater to avoid stale closure overwrites.
  assert.match(quizSrc, /setMeaningMap\(\(prev\)\s*=>\s*\(\{\s*\.\.\.prev,\s*\.\.\.added\s*\}\)\)/);
});
