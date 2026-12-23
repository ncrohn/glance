import { isUndecided, lastAuthor, pickedOption, type Annotation } from "./annotations";

export interface PlanTally {
  /** Everything that would go to Claude with an answer. */
  toSend: number;
  /** Those that are picks on a decision card. */
  answers: number;
  /** Decision cards still without an answer. */
  undecided: number;
}

// What would go to Claude: open, and the user spoke last. A card Claude has
// replied to is waiting on the user instead, unless it is a decision with an
// option picked. Matches `plan_comments` in
// glance-mcp, which writes them out.
export function planTally(annotations: Annotation[]): PlanTally {
  const sending = annotations.filter((a) => a.status === "open" && (lastAuthor(a) === "user" || (a.kind === "decision" && pickedOption(a) != null)));
  return {
    toSend: sending.length,
    answers: sending.filter((a) => a.kind === "decision" && pickedOption(a) != null).length,
    undecided: annotations.filter(isUndecided).length,
  };
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

function sendingText(t: PlanTally): string {
  const comments = t.toSend - t.answers;
  return [t.answers && count(t.answers, "answer"), comments && count(comments, "comment")].filter(Boolean).join(" and ");
}

export function planBarText(t: PlanTally): string {
  const parts = ["Claude is waiting on this plan."];
  if (t.undecided) parts.push(`${count(t.undecided, "decision")} to make.`);
  if (t.toSend) parts.push(`${sendingText(t)} to send.`);
  return parts.join(" ");
}

export type PlanDecision = "approve" | "send_back" | "release";

export function decisionToast(decision: PlanDecision, t: PlanTally): string {
  switch (decision) {
    case "approve": {
      const sent = t.toSend ? `Plan approved, with ${sendingText(t)} for Claude to follow.` : "Plan approved.";
      return t.undecided ? `${sent} Claude will use its recommendation for ${count(t.undecided, "open decision")}.` : sent;
    }
    case "send_back":
      return t.toSend ? `Plan sent back with ${sendingText(t)}.` : "Plan sent back.";
    case "release":
      return t.toSend
        ? `Claude is asking for approval in its own window now. It won't see your ${sendingText(t)}.`
        : "Claude is asking for approval in its own window now.";
  }
}
