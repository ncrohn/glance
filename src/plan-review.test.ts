import { describe, it, expect } from "vitest";
import type { Annotation } from "./annotations";
import { decisionToast, planBarText, planTally } from "./plan-review";

const ann = (over: Partial<Annotation>): Annotation => ({
  id: "a", quote: "q", prefix: "", suffix: "", lineHint: { start: 1, end: 1 }, note: "n",
  status: "open", author: "user", createdAt: "t", number: 1, ...over,
});
const reply = (author: "user" | "claude", text = "r") => ({ author, text, createdAt: "t" });
const decision = (over: Partial<Annotation> = {}) => ann({ author: "claude", kind: "decision", options: ["Redis", "Postgres"], ...over });
const none = { toSend: 0, answers: 0, undecided: 0 };

describe("plan review", () => {
  it("counts open cards the user spoke last on", () => {
    expect(planTally([
      ann({}),
      ann({ status: "resolved" }),
      ann({ replies: [reply("claude")] }),
      ann({ replies: [reply("claude"), reply("user")] }),
      ann({ author: "claude" }),
      ann({ author: "claude", kind: "risk" }),
    ])).toEqual({ toSend: 2, answers: 0, undecided: 0 });
  });

  it("tells picks from written answers and unanswered decisions", () => {
    expect(planTally([
      decision(),
      decision({ status: "resolved" }),
      decision({ replies: [reply("user", "Postgres")] }),
      decision({ replies: [reply("user", "neither, use SQLite")] }),
      decision({ replies: [reply("user", "Postgres"), reply("claude", "Which version?")] }),
      decision({ replies: [reply("user", "what does it cost?"), reply("claude", "Nothing")] }),
    ])).toEqual({ toSend: 3, answers: 2, undecided: 2 });
  });

  it("says what is waiting and what was sent", () => {
    expect(planBarText(none)).toBe("Claude is waiting on this plan.");
    expect(planBarText({ toSend: 3, answers: 1, undecided: 2 })).toBe("Claude is waiting on this plan. 2 decisions to make. 1 answer and 2 comments to send.");
    expect(decisionToast("send_back", { ...none, toSend: 2 })).toBe("Plan sent back with 2 comments.");
    expect(decisionToast("approve", none)).toBe("Plan approved.");
    expect(decisionToast("approve", { toSend: 1, answers: 1, undecided: 1 })).toBe("Plan approved, with 1 answer for Claude to follow. Claude will use its recommendation for 1 open decision.");
    expect(decisionToast("release", none)).toBe("Claude is asking for approval in its own window now.");
    expect(decisionToast("release", { toSend: 3, answers: 1, undecided: 1 })).toContain("It won't see your 1 answer and 2 comments.");
  });
});
