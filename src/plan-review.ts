import type { Annotation } from "./annotations";

// Comments that would go to Claude with an answer: open, and the user spoke
// last. One Claude has replied to is waiting on the user instead. Matches
// `plan_comments` in glance-mcp, which writes them out.
export function commentsForClaude(annotations: Annotation[]): number {
  return annotations.filter((a) => {
    const last = a.replies?.[a.replies.length - 1];
    return a.status === "open" && (last ?? a).author === "user";
  }).length;
}

const count = (n: number) => (n === 1 ? "1 comment" : `${n} comments`);

export function planBarText(comments: number): string {
  return comments
    ? `Claude is waiting on this plan. ${count(comments)} to send.`
    : "Claude is waiting on this plan.";
}

export type PlanDecision = "approve" | "send_back" | "release";

export function decisionToast(decision: PlanDecision, comments: number): string {
  switch (decision) {
    case "approve":
      return comments ? `Plan approved, with ${count(comments)} for Claude to follow.` : "Plan approved.";
    case "send_back":
      return comments ? `Plan sent back with ${count(comments)}.` : "Plan sent back.";
    case "release":
      return comments
        ? `Claude is asking for approval in its own window now. It won't see your ${count(comments)}.`
        : "Claude is asking for approval in its own window now.";
  }
}
