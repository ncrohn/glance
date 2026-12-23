import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRecoveryKeeper, launchNotice, planRecovery, type Recovery } from "./recovery";

const copy = (text: string, base: string): Recovery => ({ docPath: "/a.md", text, base, savedAt: "" });
const doc = (editorContent: string, diskContent = "disk", absPath = "/a.md") => ({ absPath, editorContent, diskContent });

describe("planRecovery", () => {
  it("restores over the file it was made from, asks when it changed, notices when it's gone", () => {
    expect(planRecovery(copy("mine", "old"), "old")).toBe("restore");
    expect(planRecovery(copy("mine", "old"), "new")).toBe("conflict");
    expect(planRecovery(copy("mine", "old"), "mine")).toBe("none");
    expect(planRecovery(copy("mine", "old"), null)).toBe("missing");
  });
});

describe("launchNotice", () => {
  const a = { path: "/a.md", error: "bad" };
  const b = { path: "/b.md", error: "gone" };
  it("covers failures and kept copies together, naming a file in both only once", () => {
    expect(launchNotice([], [])).toBeNull();
    const both = launchNotice([a, b], [a])!;
    expect(both).toContain("Couldn't open /b.md: gone.");
    expect(both).not.toContain("Couldn't open /a.md");
    expect(both).toContain("a file it can't read now: /a.md (bad)");
    expect(launchNotice([], [a, b])).toContain("files it can't read now: /a.md (bad), /b.md (gone). It will offer them once the files open again.");
  });
});

describe("createRecoveryKeeper", () => {
  let log: string[];
  let fail: boolean;
  let block: Promise<void> | null;
  const errors: string[] = [];
  const make = () => createRecoveryKeeper({
    write: async (p, text, base) => { await block; if (fail) throw new Error("full"); log.push(`write ${p} ${text}|${base}`); },
    clear: async (p) => { await block; if (fail) throw new Error("full"); log.push(`clear ${p}`); },
  }, { quietMs: 100, maxMs: 300, onError: (p) => errors.push(p) });

  beforeEach(() => { vi.useFakeTimers(); log = []; fail = false; block = null; errors.length = 0; });
  afterEach(() => { vi.useRealTimers(); });

  it("writes once typing pauses, not on every keystroke", async () => {
    const k = make();
    for (const t of ["a", "ab", "abc"]) { k.sync([doc(t)]); await vi.advanceTimersByTimeAsync(50); }
    expect(log).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    k.sync([doc("abc")]);
    await vi.advanceTimersByTimeAsync(500);
    expect(log).toEqual(["write /a.md abc|disk"]);
  });

  it("still writes during typing that never pauses", async () => {
    const k = make();
    for (let i = 0; i < 8; i++) { k.sync([doc(`t${i}`)]); await vi.advanceTimersByTimeAsync(50); }
    expect(log).toHaveLength(1);
  });

  it("clears at once when the doc turns clean or its tab closes, and only what it stored", async () => {
    const k = make();
    k.sync([doc("disk")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual([]);
    k.sync([doc("x")]);
    await vi.advanceTimersByTimeAsync(100);
    k.sync([doc("x", "x")]);
    await vi.advanceTimersByTimeAsync(0);
    k.sync([doc("y", "x")]);
    await vi.advanceTimersByTimeAsync(100);
    k.sync([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(["write /a.md x|disk", "clear /a.md", "write /a.md y|x", "clear /a.md"]);
  });

  it("edits undone before the first write don't stop later ones being kept and cleared", async () => {
    const k = make();
    for (const t of ["x", "disk", "y"]) k.sync([doc(t)]);
    await vi.advanceTimersByTimeAsync(100);
    k.sync([doc("disk")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(["write /a.md y|disk", "clear /a.md"]);
  });

  it("a clear asked for during a write runs after it", async () => {
    const k = make();
    let release!: () => void;
    block = new Promise((r) => { release = r; });
    k.sync([doc("x")]);
    await vi.advanceTimersByTimeAsync(100);
    k.sync([]);
    release();
    await k.settled("/a.md");
    expect(log).toEqual(["write /a.md x|disk", "clear /a.md"]);
  });

  it("a held copy is left alone until released", async () => {
    const k = make();
    k.hold("/a.md", { text: "mine", base: "old" });
    k.sync([doc("disk")]);
    await k.stop();
    expect(log).toEqual([]);
    k.resume();
    k.release("/a.md");
    k.sync([doc("disk")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(["clear /a.md"]);
  });

  it("stop clears every copy and drops pending writes; resume protects the edits again", async () => {
    const k = make();
    k.sync([doc("x")]);
    await vi.advanceTimersByTimeAsync(100);
    k.sync([doc("xy")]);
    await k.stop();
    k.sync([doc("xyz")]);
    await vi.advanceTimersByTimeAsync(500);
    expect(log).toEqual(["write /a.md x|disk", "clear /a.md"]);
    k.resume();
    k.sync([doc("xyz")]);
    await vi.advanceTimersByTimeAsync(100);
    expect(log[2]).toBe("write /a.md xyz|disk");
  });

  it("reports a failed write and tries again on the next sync", async () => {
    const k = make();
    fail = true;
    k.sync([doc("x")]);
    await vi.advanceTimersByTimeAsync(100);
    expect(errors).toEqual(["/a.md"]);
    fail = false;
    k.sync([doc("x")]);
    await vi.advanceTimersByTimeAsync(100);
    expect(log).toEqual(["write /a.md x|disk"]);
  });
});
