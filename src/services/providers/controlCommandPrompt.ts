import type { LiveCommand } from "./types";

/**
 * Text the control buttons send to the tutor (CL-16). OPIc lessons ask for the AL-grade feedback and model
 * answer; every other track gets wording that fits conversation practice instead of an exam answer.
 */
export function controlCommandPrompt(command: LiveCommand, goalType?: string | null): string {
  const isOpic = goalType === "opic";
  switch (command) {
    case "Done":
      return isOpic
        ? "Done. (I have finished my answer. Please provide concise feedback, estimated level, and AL upgrade expression under 40 seconds.)"
        : "Done. (I have finished my answer. Please give short feedback on my English and one more natural way to say it, under 30 seconds.)";
    case "Feedback":
      return "Feedback. (Please provide quick feedback on what I just said.)";
    case "Model answer":
      return isOpic
        ? "Model answer. (Please give a 60-second AL model answer to this question using my details.)"
        : "Model answer. (Please say how a native speaker would answer this in a few sentences, then let me try it again.)";
    case "Pause":
      return "Pause. (Let's pause here. How did I sound in this scene?)";
    case "Slow":
      return "Please speak a bit slower and enunciate clearly.";
    default:
      return command;
  }
}
