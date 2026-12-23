import { describe, it, expect } from "vitest";
import type { Annotation } from "./annotations";
import { commentsForClaude, decisionToast, planBarText } from "./plan-review";

const ann = (over: Partial<Annotation>): Annotation => ({
  id: "a", quote: "q", prefix: "", suffix: "", lineHint: { start: 1, end: 1 }, note: "n",
  status: "open", author: "user", createdAt: "t", number: 1, ...over,
});
const reply = (author: "user" | "claude") => ({ author, text: "r", createdAt: "t" });

describe("plan review", () => {
  it("counts open comments the user spoke last on", () => {
    expect(commentsForClaude([
      ann({}),
      ann({ status: "resolved" }),
      ann({ replies: [reply("claude")] }),
      ann({ replies: [reply("claude"), reply("user")] }),
      ann({ author: "claude" }),
      ann({ author: "claude", replies: [reply("user")] }),
    ])).toBe(3);
  });

  it("says what is waiting and what was sent", () => {
    expect(planBarText(0)).toBe("Claude is waiting on this plan.");
    expect(planBarText(1)).toContain("1 comment to send");
    expect(decisionToast("send_back", 2)).toBe("Plan sent back with 2 comments.");
    expect(decisionToast("release", 0)).toBe("Claude is asking for approval in its own window now.");
    expect(decisionToast("release", 2)).toContain("It won't see your 2 comments.");
    expect(decisionToast("approve", 0)).toBe("Plan approved.");
  });
});
