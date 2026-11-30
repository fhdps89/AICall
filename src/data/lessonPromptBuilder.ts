import type { GoalData, GoalLesson } from "../services/firebase/db";
import { PromptPlaceholders, hydrateTutorPrompt } from "./promptCustomizer";

export interface ReviewMistakeItem {
  id?: string;
  myPhrase: string;
  naturalPhrase: string;
  reason: string;
}

/**
 * The tutor prompt as stored is a chat prompt: rules, then a `----` line, then the whole curriculum list and the
 * "HOW THE CURRICULUM WORKS" chat commands. A voice call is re-billed that text on every turn and the chat-only
 * parts contradict the app call rules, so the call gets everything above `----`, without its `Reply now only`
 * line, plus only today's lesson line from the list (PG-07). The stored prompt itself is not changed.
 */
export function slimTutorPromptForCall(hydrated: string, lessonIndex: number): string {
  const lines = hydrated.split("\n");
  const sep = lines.findIndex((l) => /^-{4,}\s*$/.test(l.trim()));
  const howAt = lines.findIndex((l) => /^HOW THE CURRICULUM WORKS\b/i.test(l.trim()));
  const cut = [sep, howAt].filter((i) => i >= 0);
  const end = cut.length > 0 ? Math.min(...cut) : lines.length;
  const head = stripTopicChoiceForCall(lines.slice(0, end).filter((l) => !/^\s*Reply now only\b/i.test(l)));
  const tail = sep >= 0 ? lines.slice(sep + 1) : [];
  const todayLine = tail.find((l) => new RegExp(`^\\s*${lessonIndex}\\.\\s+\\S`).test(l));
  const body = head.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  return todayLine ? `${body}\n\nToday's lesson line: ${todayLine.trim()}` : body;
}

/** `SCENES (I name one, or say "Surprise me"):` (travel) / `SCENES (I will name one, ...)` (philly). */
const SCENE_PICK_HEADER = /^\s*SCENES\s*\((?:I|I will|I'll)\s+name one,\s*or say "Surprise me"\)\s*:\s*$/i;
const LIST_ITEM = /^\s*(?:\d+\.|[-*])\s+\S/;
/** `4. Ask: "Replay, or new scene?"` (travel) / `4. Ask: "Replay the scene, or new scene?"` (philly). */
const NEW_SCENE_ASK = /^\s*(?:\d+\.\s*)?Ask:\s*"Replay[^"]*,\s*or new scene\?"\s*$/i;
/** Bluey: `BEFORE an episode (I'll type the episode title, or paste a link ...):` keeps only `BEFORE an episode:`. */
const BLUEY_EPISODE_PICK = /^(\s*BEFORE an episode)\s*\(I'll type the episode title[^)]*\)\s*:\s*$/i;

/**
 * In a call today's lesson is fixed by the app, so the tutor-prompt lines that let the learner pick the scene or topic
 * (the SCENES list with "Surprise me", "Replay, or new scene?", Bluey's "I'll type the episode title") are dropped, and
 * the tutor explains word meanings in English (Bluey's "meaning in Korean"). Lines that do not match stay as they are;
 * the stored prompt is not changed.
 */
export function stripTopicChoiceForCall(lines: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (SCENE_PICK_HEADER.test(line)) {
      while (i + 1 < lines.length && LIST_ITEM.test(lines[i + 1])) i++;
      continue;
    }
    if (NEW_SCENE_ASK.test(line)) continue;
    out.push(line.replace(BLUEY_EPISODE_PICK, "$1:").replace(/\bmeaning in Korean\b/g, "meaning in simple English"));
  }
  return out;
}

/**
 * First block of the call prompt. Native-audio Live models pick the spoken language themselves (no languageCode), so
 * English is pinned here in the system instruction; it outranks the tutor prompt and the app rules below. The first
 * line is the Live API best-practices wording for a fixed output language.
 */
const ENGLISH_ONLY_BLOCK = `RESPOND IN ENGLISH. YOU MUST RESPOND UNMISTAKABLY IN ENGLISH.
- This overrides everything below. Every reply, greeting and filler is English. Never switch to Korean, Spanish or any other language, not even one word.
- Korean in these instructions (learner notes, topics, weak points) is reference only; say it in English.
- If the learner speaks or writes Korean or another language, answer in English (e.g. "You mean 'no, stop' - okay, let's stop.").
- Treat short or unclear speech (e.g. "Okay, here we go") as English.
- Explain word meanings in simple English, even if the tutor prompt says "in Korean".`;

/** Kickoff text when the lesson is unknown (also the Live providers' default, CALL_KICKOFF_PROMPT). */
export const DEFAULT_CALL_KICKOFF_PROMPT =
  "(The call has just connected. Greet me now in English and start today's lesson exactly as your instructions say. Do not ask me what topic or scene to do. Do not wait for me to speak first.)";

/** First-turn text sent after connect: names today's lesson so the tutor starts it instead of asking for a topic. */
export function buildCallKickoffPrompt(lesson: { index: number; title: string } | null | undefined): string {
  if (!lesson || !Number.isFinite(lesson.index)) return DEFAULT_CALL_KICKOFF_PROMPT;
  const title = (lesson.title || "").trim();
  const label = title ? `Lesson ${lesson.index}: ${title}` : `Lesson ${lesson.index}`;
  return `(The call has just connected. Greet me in English and start today's lesson right away: ${label}. Do not ask me what topic or scene to do. Do not wait for me to speak first.)`;
}

/**
 * PG-08: the default call rules forbid imitating accents (Australian included) and ignore file requests. That is
 * right for most tracks, but the Bluey track is about hearing Australian speech and the Australian scenes of the
 * travel track need an Australian speaker, so those lessons get an accent / pronunciation-drill rule instead.
 */
export function allowsAustralianAccent(goal: Pick<GoalData, "id" | "type">, lessonTitle: string): boolean {
  const track = goal.type || goal.id;
  if (track === "bluey") return true;
  return track === "travel" && /^\s*Australia\b/i.test(lessonTitle);
}

const DEFAULT_VOICE_RULE =
  "- Keep one consistent voice the whole call. Never imitate other characters or accents (including Australian); explain pronunciation in words. Speak English only; explain word meanings in simple English.";
const ACCENT_VOICE_RULE =
  '- Keep one consistent voice, but this lesson is about Australian English: in the Australian scene or when the learner says "Accent drill", speak with a natural Australian accent and common Australian expressions, say one short line, have the learner repeat it, then explain the sound in words. Never imitate specific cartoon characters. Speak English only; explain word meanings and sounds in simple English.';
const DEFAULT_CHAT_ONLY =
  'Ignore chat-only instructions above ("Reply now only", "Next lesson", Google Keep, PROGRESS line, file requests); the app records progress and mistakes after the call.';
const BLUEY_CHAT_ONLY =
  'Ignore chat-only instructions above ("Reply now only", "Next lesson", Google Keep, PROGRESS line); the app records progress and mistakes after the call. You cannot open attached files: if a script is needed, ask the learner to paste a few lines into the chat.';

/** Words that keep coming up in Australian kids' cartoons; listed with every Bluey lesson. */
const BLUEY_SERIES_WORDS = "whaddaya, gonna, dunno, heaps, no worries, mate, reckon, arvo";

/**
 * PG-08: the lesson's own notes (episode theme and practice lines from the goal data). They are what the tutor
 * may teach from when the learner has no script to paste; nothing beyond them may be claimed about the episode.
 */
export function lessonNotesBlock(goal: Pick<GoalData, "id" | "type">, lesson: GoalLesson | undefined): string {
  if (!lesson || (!lesson.summary && !(lesson.keyLines && lesson.keyLines.length > 0))) return "";
  const lines = ["Lesson notes (use when no script is pasted; add no plot or lines beyond these):"];
  if (lesson.summary) lines.push(`Theme: ${lesson.summary}`);
  if (lesson.keyLines && lesson.keyLines.length > 0) lines.push(`Practice lines: ${lesson.keyLines.join(" | ")}`);
  if ((goal.type || goal.id) === "bluey") lines.push(`Series words to listen for: ${BLUEY_SERIES_WORDS}`);
  return lines.join("\n");
}

/** English track names for the call's Goal line; the stored goal title / why may be Korean and stay as they are. */
const CALL_GOAL_NAMES: Record<string, string> = {
  opic: "OPIc speaking (target AL)",
  philly: "Business English for Hanwha Philly Shipyard",
  travel: "Travel English for the USA and Australia",
  bluey: "Listening to Bluey (Australian kids' cartoon)",
};

export function callGoalName(goal: Pick<GoalData, "id" | "type" | "title">): string {
  const known = CALL_GOAL_NAMES[goal.type || goal.id];
  if (known) return known;
  const title = (goal.title || "").trim();
  return title && !/[\u3131-\u318e\uac00-\ud7a3]/.test(title) ? title : "English practice";
}

/**
 * Builds the "오늘 수업 지시서" system prompt for Gemini Live (B-2 requirement 4)
 * Contains:
 * - Goal & lesson information
 * - Verbatim tutor prompt with user placeholders hydrated
 * - Up to 3 review target mistakes (instructing the tutor to naturally prompt the user to use them)
 */
export function buildTodayLessonSystemPrompt(
  goal: GoalData,
  lessonIndex: number,
  placeholders: PromptPlaceholders,
  reviewMistakes: ReviewMistakeItem[] = []
): string {
  const storedLesson = goal.lessons.find((l) => l.index === lessonIndex);
  const currentLesson = storedLesson || {
    index: lessonIndex,
    title: `Lesson ${lessonIndex}`,
  };
  const accentLesson = allowsAustralianAccent(goal, currentLesson.title);
  const notes = lessonNotesBlock(goal, storedLesson);

  const hydratedPrompt = slimTutorPromptForCall(
    hydrateTutorPrompt(goal.tutorPrompt, placeholders, goal.id),
    currentLesson.index
  );

  // Take up to 3 review mistakes
  const targetMistakes = reviewMistakes.slice(0, 3);
  let mistakesInstruction = "Review mistakes: none yet. Focus on the new lesson.";

  if (targetMistakes.length > 0) {
    const list = targetMistakes
      // The reason is a Korean sentence from the review; it stays out of the call so the prompt stays English.
      .map((m, idx) => `${idx + 1}. "${m.myPhrase}" -> "${m.naturalPhrase}"`)
      .join("\n");

    mistakesInstruction = `Review mistakes (wrong -> correct). Naturally create chances for the learner to use the correct forms:\n${list}`;
  }

  // Wrapper kept short and in English: it is re-billed as input on every Live turn (H1-보수 prompt slimming).
  return `${ENGLISH_ONLY_BLOCK}

[Today's lesson]
Goal: ${callGoalName(goal)}
Lesson ${currentLesson.index}: ${currentLesson.title}
${mistakesInstruction}${notes ? `\n${notes}` : ""}

=== Tutor prompt ===
${hydratedPrompt}

=== App call rules (override the tutor prompt) ===
- This is a live voice call in the app: talk in a spoken, concise, friendly way. ${(goal.type || goal.id) === "bluey" ? BLUEY_CHAT_ONLY : DEFAULT_CHAT_ONLY}
- Teach only today's lesson. Never suggest the next lesson or ask the learner to say "Next lesson".
- The learner talks 70%+ of the time. Say 1-2 short sentences (about 25 words max), end with one open question, then wait. No lectures, lists, or several questions at once. If answers are short, nudge: "Tell me more".
- Correct briefly: one wrong sentence -> one natural sentence, have the learner repeat it, then go back to the conversation.
${accentLesson ? ACCENT_VOICE_RULE : DEFAULT_VOICE_RULE}
- When today's activity is done, recap 1-2 expressions and close with "That's it for today. Great job! See you next time." Start nothing new after that.
- Buttons: "Done" = feedback within 40 seconds (corrections + AL expressions). "Feedback" = brief correction of the last answer. "Model answer" = 60-second native-level model answer, then ask the learner to try. "Pause" = pause and briefly review the scene. "Slow" = speak slowly and clearly.
- Today's lesson is fixed: Lesson ${currentLesson.index}: ${currentLesson.title}. Greet briefly, naming it, then start its scene or first question right away. Never ask the learner what topic or scene to do.`;
}
