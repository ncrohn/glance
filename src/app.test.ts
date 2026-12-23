// @vitest-environment jsdom
// Drives the real app.ts start() against a fake Tauri backend (./ipc mocked).
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Annotation } from "./annotations";
import type { Recovery } from "./recovery";

type Handler = (payload: any) => any;
const env = {
  fs: new Map<string, string>(),
  handlers: new Map<string, Handler>(),
  launch: [] as string[],
  writes: [] as Array<[string, string]>,
  writeGate: null as null | Promise<void>,
  // Files the backend can't read, and so won't replace unasked.
  unreadable: new Set<string>(),
  watchFails: false,
  readGates: new Map<string, Promise<void>>(),
  annotations: new Map<string, Annotation[]>(),
  storeError: null as null | string,
  calls: [] as string[],
  aliases: new Map<string, string>(),
  watched: [] as string[],
  unwatched: [] as string[],
  storeGate: null as null | Promise<void>,
  update: null as null | "no-manifest" | "broken" | {
    version: string; currentVersion: string;
    download(cb?: (done: number, total?: number) => void): Promise<void>; install(): Promise<void>; close(): Promise<void>;
  },
  latestRelease: null as unknown,
  version: "0.0.0-test",
  unsaved: new Map<string, boolean>(),
  released: [] as string[],
  copies: new Map<string, Recovery>(),
  resolved: [] as string[],
  finder: false,
  wake: "unowned" as string,
  wakeAsked: [] as string[],
  plans: new Map<string, string>(),
  answers: [] as string[][],
  lingering: false,
  holdPlanReview: null as Promise<void> | null,
  answerFails: false,
  replyGate: null as Promise<void> | null,
};

function resetEnv(): void {
  env.aliases = new Map();
  env.watched = [];
  env.unwatched = [];
  env.storeGate = null;
  env.fs = new Map();
  env.handlers = new Map();
  env.launch = [];
  env.writes = [];
  env.writeGate = null;
  env.unreadable = new Set();
  env.watchFails = false;
  env.readGates = new Map();
  env.annotations = new Map();
  env.storeError = null;
  env.calls = [];
  env.update = null;
  env.latestRelease = null;
  env.unsaved = new Map();
  env.released = [];
  env.copies = new Map();
  env.resolved = [];
  env.finder = false;
  env.wake = "unowned";
  env.wakeAsked = [];
  env.plans = new Map();
  env.answers = [];
  env.lingering = false;
  env.holdPlanReview = null;
  env.answerFails = false;
  env.replyGate = null;
  env.version = "0.0.0-test";
}

const on = (name: string) => async (cb: Handler) => { env.handlers.set(name, cb); return () => {}; };
const storeOp = async () => { if (env.storeError) throw env.storeError; };

vi.mock("./ipc", () => ({
  readRecovery: async (p: string) => env.copies.get(p) ?? null,
  writeRecovery: async (p: string, text: string, base: string) => {
    env.copies.set(p, { docPath: p, text, base, savedAt: "2026-12-22T10:00:00Z" });
  },
  clearRecovery: async (p: string) => { env.copies.delete(p); },
  listRecoveries: async () => [...env.copies.keys()],
  appVersion: async () => env.version,
  openExternal: async () => {}, openFileExternal: async () => {},
  localFileUrl: (p: string) => p, resolveWikilink: async () => null,
  setShowInFinderEnabled: async (on: boolean) => { env.finder = on; }, setDocUnsaved: async (p: string, u: boolean) => { env.unsaved.set(p, u); }, planReview: async (p: string) => { await env.holdPlanReview; return env.plans.get(p) ?? null; },
  decidePlan: async (p: string, token: string, decision: string) => {
    if (env.answerFails) throw "Claude is no longer waiting on this plan.";
    env.answers.push([p, token, decision, env.fs.get(p)!]);
    if (!env.lingering) env.plans.delete(p);
  }, releaseDocOwner: async (p: string) => { env.released.push(p); }, wakeStatus: async (p: string) => { env.wakeAsked.push(p); return env.wake; }, revealInFinder: async () => {},
  readFile: async (p: string) => {
    await env.readGates.get(p);
    if (env.unreadable.has(p)) throw new Error("stream did not contain valid UTF-8");
    if (!env.fs.has(p)) throw new Error("No such file or directory (os error 2)");
    return env.fs.get(p)!;
  },
  writeFile: async (p: string, c: string, replaceUnreadable = false) => {
    if (env.writeGate) await env.writeGate;
    if (env.unreadable.has(p) && !replaceUnreadable) return "unreadable";
    env.unreadable.delete(p);
    env.fs.set(p, c);
    env.writes.push([p, c]);
    return "saved";
  },
  watchFile: async (p: string) => {
    if (env.watchFails) throw new Error("too many open files");
    // Like the FSEvents backend, which refuses a path that doesn't exist.
    if (!env.fs.has(p)) throw new Error("No path was found.");
    env.watched.push(p);
  },
  unwatchFile: async (p: string) => { env.unwatched.push(p); },
  onOpenFile: on("open-file"), onFileChanged: on("file-changed"), onFileRemoved: on("file-removed"),
  onFileError: on("file-error"),
  canonicalizePath: async (p: string) => env.aliases.get(p) ?? p,
  takeLaunchArgs: async () => env.launch,
  readAnnotations: async (p: string) => {
    await storeOp();
    return { docPath: p, annotations: env.annotations.get(p) ?? [] };
  },
  addStoredAnnotation: storeOp, removeStoredAnnotation: storeOp,
  updateStoredAnnotation: storeOp, addStoredReply: async (p: string, id: string, text: string) => {
    await env.replyGate;
    await storeOp();
    env.annotations.set(p, (env.annotations.get(p) ?? []).map((a) => {
      const c = a as { id: string; replies?: unknown[] };
      return c.id === id ? { ...c, replies: [...(c.replies ?? []), { author: "user", text, createdAt: "t" }] } : a;
    }) as never);
  },
  resolveAnchors: async (text: string) => { env.resolved.push(text); return []; },
  ensureAnnotationStore: async (p: string) => { await env.storeGate; return "/store" + p; },
  watchAnnotations: async (s: string) => { env.watched.push(s); }, onAnnotationsChanged: on("annotations-changed"),
  onShowIntegrationPicker: on("x1"), listIntegrationTargets: async () => [], runIntegration: async () => [],
  onShowAbout: on("x2"), onShowWhatsNew: on("x3"), onShowTheme: on("x4"), onShowReadingWidth: on("x4w"), onToggleSidebar: on("toggle-sidebar"), setSidebarChecked: async () => {},
  onCheckForUpdates: on("check-for-updates"), fetchLatestRelease: async () => env.latestRelease,
  checkForAppUpdate: async () => {
    if (env.update === "no-manifest") throw new Error("Could not fetch a valid release JSON from the remote");
    if (env.update === "broken") throw new Error("invalid type: expected a string");
    return env.update;
  },
  relaunchApp: async () => { env.calls.push("relaunch"); },
  onCloseActiveTab: on("close-active-tab"), onMenuSave: on("menu-save"), onSelectAll: on("x5"), onMenuFind: on("menu-find"),
  onShowInFinder: on("x6"), onQuitRequested: on("quit-requested"),
  quitApp: async () => { env.calls.push("quit"); },
  readReviewed: async () => null, writeReviewed: async () => {},
}));
// An earlier test's app is still alive and may have a copy waiting to be
// written; keep it out of this test's store.
vi.mock("./recovery", async (original) => {
  const real = await original<typeof import("./recovery")>();
  const createRecoveryKeeper: typeof real.createRecoveryKeeper = (store, opts) => {
    const mine = env.copies;
    return real.createRecoveryKeeper({
      write: async (...args) => { if (env.copies === mine) await store.write(...args); },
      clear: async (...args) => { if (env.copies === mine) await store.clear(...args); },
    }, opts);
  };
  return { ...real, createRecoveryKeeper };
});
vi.mock("./mermaid", () => ({ renderMermaidBlocks: async () => {} }));

const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0)); };

async function boot() {
  vi.resetModules();
  document.body.innerHTML = `<header id="titlebar"><div id="tabs"></div><div id="titlebar-actions"></div></header>
    <div id="workspace"><nav id="sidebar" class="hidden"></nav><main id="content"></main><div id="rail-grip"></div><aside id="rail"></aside></div>
    <div id="modal-root"></div>`;
  const app = await import("./app");
  const started = app.start();
  return started.then(flush);
}

const tabs = () => Array.from(document.querySelectorAll<HTMLElement>("#tabs .tab")).map((t) => t.dataset.id!);
const activeTab = () => document.querySelector<HTMLElement>("#tabs .tab.active")?.dataset.id ?? null;
const savedSession = () => JSON.parse(localStorage.getItem("glance.openPaths") ?? "null");
const toastText = () => document.querySelector(".toast-text")?.textContent ?? "";
const modalText = () => document.getElementById("modal-root")!.textContent ?? "";
const modalCount = () => document.querySelectorAll("#modal-root .modal").length;
const isDirtyTab = (id: string) => !!document.querySelector(`#tabs .tab.dirty[data-id="${id}"]`);
const emit = async (name: string, payload?: unknown) => { void env.handlers.get(name)!(payload); await flush(); };
const diskChange = (path: string, contents: string) => emit("file-changed", { path, contents });

async function click(label: string) {
  const btn = Array.from(document.querySelectorAll<HTMLButtonElement>("#modal-root button"))
    .find((b) => b.textContent === label);
  if (!btn) throw new Error(`no "${label}" button in: ${modalText()}`);
  btn.click();
  await flush();
}

async function selectTab(id: string) {
  document.querySelector<HTMLElement>(`#tabs .tab[data-id="${id}"]`)!.click();
  await flush();
}

async function editorView() {
  const { EditorView } = await import("@codemirror/view");
  if (!document.querySelector(".cm-editor")) {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", metaKey: true }));
    await flush();
  }
  return EditorView.findFromDOM(document.querySelector(".cm-editor") as HTMLElement)!;
}

// Type into the active tab's editor (switching it to Edit first).
async function type(text: string, at: "start" | "end" = "start") {
  const v = await editorView();
  v.dispatch({ changes: { from: at === "end" ? v.state.doc.length : 0, insert: text } });
}

const editorText = async () => (await editorView()).state.doc.toString();

function gate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((r) => { release = r; });
  return { promise, release };
}

beforeEach(() => {
  resetEnv();
  localStorage.clear();
  localStorage.setItem("glance.seenVersion", "0.0.0-test");
  localStorage.setItem("glance.commentHintSeen", "1");
  (globalThis as any).requestAnimationFrame ??= (cb: any) => setTimeout(cb, 0);
  (globalThis as any).ResizeObserver ??= class { observe() {} disconnect() {} };
  (window as any).matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).CSS ??= { escape: (s: string) => s };
  // jsdom has no layout; CodeMirror's measure pass needs these to exist.
  (Range.prototype as any).getClientRects ??= () => [];
  (Range.prototype as any).getBoundingClientRect ??= () => new DOMRect();
});

function annotation(id: string): Annotation {
  return {
    id, number: 1, quote: "a", prefix: "", suffix: "", lineHint: { start: 1, end: 1 }, note: "n",
    status: "open", author: "user", createdAt: "t", replies: [],
  };
}

describe("session restore", () => {
  it("no launch files: restores the saved session", async () => {
    env.fs.set("/a.md", "a\n"); env.fs.set("/b.md", "b\n");
    localStorage.setItem("glance.openPaths", JSON.stringify(["/a.md", "/b.md"]));
    await boot();
    expect(tabs()).toEqual(["/a.md", "/b.md"]);
  });

  it("a cold launch with a file keeps the saved tabs and makes the launched file active", async () => {
    env.fs.set("/a.md", "a\n"); env.fs.set("/b.md", "b\n"); env.fs.set("/c.md", "c\n");
    localStorage.setItem("glance.openPaths", JSON.stringify(["/a.md", "/b.md"]));
    env.launch = ["/c.md"];
    await boot();
    expect(tabs()).toEqual(["/a.md", "/b.md", "/c.md"]);
    expect(activeTab()).toBe("/c.md");
    expect(savedSession()).toEqual(["/a.md", "/b.md", "/c.md"]);
  });

  it("a launched file already in the session is focused, not duplicated", async () => {
    env.fs.set("/a.md", "a\n"); env.fs.set("/b.md", "b\n");
    localStorage.setItem("glance.openPaths", JSON.stringify(["/a.md", "/b.md"]));
    env.launch = ["/a.md"];
    await boot();
    expect(tabs()).toEqual(["/a.md", "/b.md"]);
    expect(activeTab()).toBe("/a.md");
  });

  it("the saved session is not overwritten while the restore is still running", async () => {
    env.fs.set("/a.md", "a\n"); env.fs.set("/b.md", "b\n"); env.fs.set("/c.md", "c\n");
    localStorage.setItem("glance.openPaths", JSON.stringify(["/a.md", "/b.md"]));
    env.launch = ["/c.md"];
    let release!: () => void;
    env.readGates.set("/b.md", new Promise<void>((r) => { release = r; }));
    const booted = boot();
    await flush();
    expect(tabs()).toEqual(["/a.md"]); // mid-restore: /b.md is still loading
    expect(savedSession()).toEqual(["/a.md", "/b.md"]);
    release();
    await booted;
    expect(savedSession()).toEqual(["/a.md", "/b.md", "/c.md"]);
  });
});

describe("unsaved edits on close and quit", () => {
  async function bootWithEdit() {
    env.fs.set("/a.md", "hello\n");
    env.launch = ["/a.md"];
    await boot();
    await type("UNSAVED ");
    expect(isDirtyTab("/a.md")).toBe(true);
  }

  it("an unsaved-changes marker follows the tab's dirty state: edit sets it, save and close clear it", async () => {
    env.fs.set("/a.md", "hello\n");
    env.launch = ["/a.md"];
    await boot();
    expect(env.unsaved.get("/a.md")).toBe(false);
    await type("UNSAVED ");
    await flush();
    expect(env.unsaved.get("/a.md")).toBe(true);
    await emit("menu-save");
    expect(env.unsaved.get("/a.md")).toBe(false);
    await type("AGAIN ");
    await flush();
    expect(env.unsaved.get("/a.md")).toBe(true);
    // The file vanishing on disk doesn't make the edits saved.
    env.fs.delete("/a.md");
    await emit("file-removed", "/a.md");
    expect(env.unsaved.get("/a.md")).toBe(true);
    await emit("close-active-tab");
    await click("Don't Save");
    expect(tabs()).toEqual([]);
    expect(env.unsaved.get("/a.md")).toBe(false);
  });

  it("a save shows \"Claude isn't listening\" while the doc's session has no waiter, and clears it once one listens", async () => {
    env.fs.set("/a.md", "hello\n");
    env.launch = ["/a.md"];
    await boot();
    const notice = () => document.querySelector("#titlebar-actions .wake-notice")?.textContent ?? null;
    env.wake = "not_listening";
    await type("ONE ");
    await emit("menu-save");
    expect(env.wakeAsked).toEqual(["/a.md"]);
    expect(notice()).toBe("Claude isn't listening — this will reach it on your next prompt");
    env.wake = "listening";
    await type("TWO ");
    await emit("menu-save");
    expect(notice()).toBe(null);
    env.wake = "not_listening";
    await type("THREE ");
    await emit("menu-save");
    expect(notice()).not.toBe(null);
    env.wake = "unowned";
    await type("FOUR ");
    await emit("menu-save");
    expect(notice()).toBe(null);
  });

  describe("plan review", () => {
    const bar = () => document.querySelector("#plan-bar");
    const answer = async (label: string) => {
      const btn = Array.from(bar()!.querySelectorAll("button")).find((b) => b.textContent === label)!;
      btn.click();
      await flush();
    };
    const toast = () => document.querySelector(".toast-text")?.textContent ?? "";

    async function bootWithPlan() {
      env.fs.set("/plan.md", "Use Redis.\n");
      env.fs.set("/b.md", "other\n");
      env.plans.set("/plan.md", "t1");
      env.launch = ["/b.md", "/plan.md"];
      await boot();
    }

    it("shows the bar only on the waiting plan, and Approve saves edits before answering", async () => {
      await bootWithPlan();
      expect(bar()?.textContent).toContain("Claude is waiting on this plan.");
      document.querySelector<HTMLElement>('#tabs .tab[data-id="/b.md"]')!.click();
      await flush();
      expect(bar()).toBe(null);
      await emit("open-file", "/plan.md");
      await type("EDITED ");
      await answer("Approve");
      expect(env.answers).toEqual([["/plan.md", "t1", "approve", "EDITED Use Redis.\n"]]);
      expect(bar()).toBe(null);
      expect(toast()).toBe("Plan approved.");
    });

    it("won't send a plan back with nothing to act on, but will once it's edited", async () => {
      await bootWithPlan();
      await answer("Send back");
      expect(env.answers).toEqual([]);
      expect(toast()).toContain("Comment on the plan or edit it first");
      await type("EDITED ");
      await answer("Send back");
      expect(env.answers.map((a) => a[2])).toEqual(["send_back"]);
    });

    it("a revised plan under the same path brings the bar back on the open tab", async () => {
      await bootWithPlan();
      await answer("Answer in Claude");
      expect(env.answers.map((a) => a[2])).toEqual(["release"]);
      expect(bar()).toBe(null);
      env.plans.set("/plan.md", "t2");
      await emit("open-file", "/plan.md");
      await answer("Approve");
      expect(env.answers[env.answers.length - 1].slice(1, 3)).toEqual(["t2", "approve"]);
    });

    it("closing the plan's tab hands the plan back to Claude", async () => {
      await bootWithPlan();
      await emit("close-active-tab");
      expect(env.answers.map((a) => a[2])).toEqual(["release"]);
      expect(tabs()).toEqual(["/b.md"]);
      expect(bar()).toBe(null);
    });

    it("Answer in Claude saves the edits first", async () => {
      await bootWithPlan();
      await type("EDITED ");
      await answer("Answer in Claude");
      expect(env.answers).toEqual([["/plan.md", "t1", "release", "EDITED Use Redis.\n"]]);
    });

    it("closing the plan's tab with Don't Save hands it back without writing the edits", async () => {
      await bootWithPlan();
      await type("EDITED ");
      await emit("close-active-tab");
      await click("Don't Save");
      expect(env.answers).toEqual([["/plan.md", "t1", "release", "Use Redis.\n"]]);
      expect(env.writes).toEqual([]);
    });

    it("an answer the hook hasn't picked up yet doesn't bring the bar back", async () => {
      await bootWithPlan();
      env.lingering = true;
      await answer("Approve");
      await emit("open-file", "/plan.md");
      expect(bar()).toBe(null);
      env.plans.delete("/plan.md");
      await emit("open-file", "/plan.md");
      expect(toast()).toBe("Plan approved.");
    });

    it("a tab closed while the plan is still being looked up hands the plan back", async () => {
      let go = () => {};
      env.holdPlanReview = new Promise((r) => { go = r; });
      await bootWithPlan();
      await emit("close-active-tab");
      expect(env.answers).toEqual([]);
      go();
      await flush();
      expect(env.answers.map((a) => a.slice(0, 3))).toEqual([["/plan.md", "t1", "release"]]);
    });

    describe("with a decision to make", () => {
      const card = {
        id: "d", number: 1, quote: "Use Redis.", prefix: "", suffix: "", lineHint: { start: 1, end: 1 }, note: "Which store?",
        status: "open", author: "claude", createdAt: "t", kind: "decision", options: ["Redis", "Postgres"], source: "plan",
      };
      const options = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".note-option"));
      const bootWithCard = async () => {
        env.annotations.set("/plan.md", [card] as never);
        await bootWithPlan();
      };

      it("Approve closes the card at once, and Claude resolving it doesn't cover the approval message", async () => {
        await bootWithCard();
        await answer("Approve");
        expect(options().map((o) => o.disabled)).toEqual([true, true]);
        expect(toast()).toContain("Claude will use its recommendation for 1 open decision.");
        env.annotations.set("/plan.md", [{ ...card, status: "resolved", resolvedBy: "claude", replies: [{ author: "claude", text: "Going with Redis", createdAt: "t" }] }] as never);
        await emit("annotations-changed", "/plan.md");
        expect(toast()).toContain("Plan approved.");
      });

      it("takes picks only while Claude is waiting on the plan", async () => {
        const disabled = () => options().map((o) => o.disabled);
        await bootWithCard();
        expect(disabled()).toEqual([false, false]);
        await answer("Answer in Claude");
        expect(disabled()).toEqual([true, true]);
        env.plans.set("/plan.md", "t2");
        await emit("open-file", "/plan.md");
        expect(disabled()).toEqual([false, false]);
        env.plans.delete("/plan.md");
        await emit("open-file", "/plan.md");
        expect(toast()).toContain("Claude stopped waiting");
        expect(disabled()).toEqual([true, true]);
      });

      it("an approval that reaches nobody leaves the card open", async () => {
        await bootWithCard();
        env.answerFails = true;
        await answer("Approve");
        expect(options().map((o) => o.disabled)).toEqual([false, false]);
      });

      it("Approve waits for a pick that is still being saved", async () => {
        await bootWithCard();
        let save = () => {};
        env.replyGate = new Promise((r) => { save = r; });
        options()[1].click();
        await answer("Approve");
        expect(env.answers).toEqual([]);
        save();
        await flush();
        expect(env.answers.map((a) => a[2])).toEqual(["approve"]);
        expect(toast()).toContain("with 1 answer");
      });

      it("a pick that couldn't be saved stops the approval", async () => {
        await bootWithCard();
        let save = () => {};
        env.replyGate = new Promise((r) => { save = r; });
        options()[1].click();
        await answer("Approve");
        env.storeError = "disk full";
        save();
        await flush();
        expect(env.answers).toEqual([]);
        expect(toast()).toContain("Couldn't save the comment change");
        expect(bar()).not.toBe(null);
        expect(options().map((o) => o.disabled)).toEqual([false, false]);
      });
    });

    it("says so when the answer reaches nobody, and when Claude stops waiting", async () => {
      await bootWithPlan();
      env.answerFails = true;
      await answer("Approve");
      expect(toast()).toContain("Your answer didn't reach Claude.");
      env.plans.delete("/plan.md");
      await new Promise((r) => setTimeout(r, 1100));
      await flush();
      expect(bar()).toBe(null);
      expect(toast()).toBe("Claude stopped waiting on plan.md.");
    });
  });

  it("Cmd+W on a dirty tab asks first; Cancel keeps the tab and the edits", async () => {
    await bootWithEdit();
    await emit("close-active-tab");
    expect(modalText()).toContain("Save changes to a.md?");
    await emit("close-active-tab"); // a repeat doesn't stack a second prompt
    expect(modalCount()).toBe(1);
    await click("Cancel");
    expect(tabs()).toEqual(["/a.md"]);
    expect(await editorText()).toBe("UNSAVED hello\n");
    expect(env.writes).toEqual([]);
  });

  it("Save writes the edits, then closes the tab", async () => {
    await bootWithEdit();
    await emit("close-active-tab");
    await click("Save");
    expect(env.fs.get("/a.md")).toBe("UNSAVED hello\n");
    expect(tabs()).toEqual([]);
  });

  it("Don't Save closes without writing", async () => {
    await bootWithEdit();
    document.querySelector<HTMLElement>('#tabs .tab[data-id="/a.md"] .close')!.click();
    await flush();
    await click("Don't Save");
    expect(tabs()).toEqual([]);
    expect(env.writes).toEqual([]);
  });

  it("a clean tab closes with no prompt", async () => {
    env.fs.set("/a.md", "hello\n");
    env.launch = ["/a.md"];
    await boot();
    await emit("close-active-tab");
    expect(modalCount()).toBe(0);
    expect(tabs()).toEqual([]);
  });

  it("quit with nothing dirty quits straight away", async () => {
    env.fs.set("/a.md", "hello\n");
    env.launch = ["/a.md"];
    await boot();
    await emit("quit-requested");
    expect(modalCount()).toBe(0);
    expect(env.calls).toEqual(["quit"]);
  });

  it("quit with a dirty doc: Cancel stays, Don't Save quits without writing", async () => {
    await bootWithEdit();
    await emit("quit-requested");
    expect(modalText()).toContain("Save changes to a.md?");
    await click("Cancel");
    expect(env.calls).toEqual([]);
    await emit("quit-requested");
    await click("Don't Save");
    expect(env.writes).toEqual([]);
    expect(env.calls).toEqual(["quit"]);
  });

  it("quit walks every dirty doc and stops at the first Cancel", async () => {
    env.fs.set("/a.md", "a\n"); env.fs.set("/b.md", "b\n"); env.fs.set("/c.md", "c\n");
    env.launch = ["/a.md", "/b.md", "/c.md"];
    await boot();
    await selectTab("/a.md");
    await type("A ");
    await selectTab("/b.md");
    await type("B ");
    await selectTab("/c.md");
    await emit("quit-requested");
    expect(modalText()).toContain("a.md");
    expect(activeTab()).toBe("/a.md");
    await click("Save");
    expect(env.fs.get("/a.md")).toBe("A a\n");
    expect(modalText()).toContain("b.md");
    expect(activeTab()).toBe("/b.md");
    await click("Cancel");
    expect(env.calls).toEqual([]);
    expect(env.fs.get("/b.md")).toBe("b\n");
    expect(tabs()).toEqual(["/a.md", "/b.md", "/c.md"]);
  });

  it("quit doesn't go ahead when the save fails", async () => {
    await bootWithEdit();
    env.writeGate = Promise.reject(new Error("disk full"));
    env.writeGate.catch(() => {});
    await emit("quit-requested");
    await click("Save");
    expect(env.calls).toEqual([]);
    expect(modalText()).toContain("disk full");
  });
});

describe("recovery copies of unsaved edits", () => {
  const pause = () => new Promise((r) => setTimeout(r, 450));
  const copy = (path: string, text: string, base: string): Recovery =>
    ({ docPath: path, text, base, savedAt: "2026-12-22T10:00:00Z" });

  async function bootWithTyped() {
    env.fs.set("/a.md", "a\n");
    env.launch = ["/a.md"];
    await boot();
    await type("typed ");
    await pause();
    await flush();
  }

  it("typing leaves a copy, a killed app offers it at next launch, and Restore brings it back dirty", async () => {
    await bootWithTyped();
    expect(env.copies.get("/a.md")).toMatchObject({ text: "typed a\n", base: "a\n" });
    env.launch = [];
    await boot(); // no quit ran
    expect(modalText()).toContain("Restore unsaved changes to a.md?");
    expect(env.copies.has("/a.md")).toBe(true);
    await click("Restore");
    expect(isDirtyTab("/a.md")).toBe(true);
    expect(await editorText()).toBe("typed a\n");
    expect(env.fs.get("/a.md")).toBe("a\n");
    expect(env.copies.has("/a.md")).toBe(true);
    await emit("menu-save");
    expect(env.fs.get("/a.md")).toBe("typed a\n");
    expect(env.copies.size).toBe(0);
  });

  it("Save and Don't Save delete the copy, on close and on quit", async () => {
    await bootWithTyped();
    await emit("menu-save");
    expect(env.copies.size).toBe(0);
    await type("more ");
    await pause();
    expect(env.copies.size).toBe(1);
    await emit("quit-requested");
    await click("Cancel");
    expect(env.copies.size).toBe(1);
    await emit("quit-requested");
    await click("Don't Save");
    expect(env.calls).toEqual(["quit"]);
    expect(env.copies.size).toBe(0);

    await bootWithTyped();
    await emit("close-active-tab");
    await click("Don't Save");
    expect(env.copies.size).toBe(0);
  });

  it("a file changed since the copy asks which to keep, and touches neither before the answer", async () => {
    env.fs.set("/a.md", "outside\n");
    env.fs.set("/b.md", "outside\n");
    env.copies.set("/a.md", copy("/a.md", "mine\n", "old\n"));
    env.copies.set("/b.md", copy("/b.md", "mine\n", "old\n"));
    env.launch = ["/a.md", "/b.md"];
    await boot();
    expect(modalText()).toContain("changed on disk since");
    expect(env.copies.size).toBe(2);
    expect(env.writes).toEqual([]);
    await click("Use disk version");
    expect(env.copies.has("/a.md")).toBe(false);
    expect(isDirtyTab("/a.md")).toBe(false);
    await click("Restore mine");
    expect(isDirtyTab("/b.md")).toBe(true);
    expect(env.fs.get("/b.md")).toBe("outside\n");
    expect(modalCount()).toBe(0);
  });

  it("a change on disk while the offer is open turns it into a conflict", async () => {
    env.fs.set("/a.md", "a\n");
    env.copies.set("/a.md", copy("/a.md", "mine\n", "a\n"));
    env.launch = ["/a.md"];
    await boot();
    await diskChange("/a.md", "outside\n");
    await click("Restore");
    expect(modalText()).toContain("changed on disk since");
    expect(env.copies.has("/a.md")).toBe(true);
    await click("Restore mine");
    expect(await editorText()).toBe("mine\n");
  });

  it("quitting or Cmd+W with the offer unanswered keeps the copy", async () => {
    env.fs.set("/a.md", "a\n");
    env.copies.set("/a.md", copy("/a.md", "mine\n", "a\n"));
    env.launch = ["/a.md"];
    await boot();
    await emit("close-active-tab");
    expect(tabs()).toEqual(["/a.md"]);
    await emit("quit-requested");
    expect(env.calls).toEqual(["quit"]);
    expect(env.copies.has("/a.md")).toBe(true);
  });

  it("a deleted file's text comes back, and Save recreates the file", async () => {
    env.copies.set("/gone.md", copy("/gone.md", "mine\n", "old\n"));
    await boot();
    expect(modalText()).toContain("no longer on disk");
    await click("Restore");
    env.watched = [];
    await emit("menu-save");
    expect(env.fs.get("/gone.md")).toBe("mine\n");
    expect(env.watched).toEqual(["/gone.md"]);
    expect(env.copies.size).toBe(0);
  });

  it("Don't Restore on a deleted file closes its tab and deletes the copy", async () => {
    env.copies.set("/gone.md", copy("/gone.md", "mine\n", "old\n"));
    await boot();
    await click("Don't Restore");
    expect(tabs()).toEqual([]);
    expect(env.copies.size).toBe(0);
    expect(env.fs.has("/gone.md")).toBe(false);
  });

  it("a doc restored while a quit waits is asked about too", async () => {
    env.fs.set("/a.md", "a\n");
    env.fs.set("/c.md", "c\n");
    env.copies.set("/a.md", copy("/a.md", "A mine\n", "a\n"));
    env.copies.set("/c.md", copy("/c.md", "C mine\n", "c\n"));
    env.launch = ["/a.md", "/c.md"];
    await boot();
    await click("Restore");
    await emit("quit-requested");
    await click("Restore");
    expect(modalText()).toContain("Save changes to a.md?");
    await click("Don't Save");
    expect(modalText()).toContain("Save changes to c.md?");
    expect(env.calls).toEqual([]);
    await click("Save");
    expect(env.calls).toEqual(["quit"]);
    expect(env.fs.get("/c.md")).toBe("C mine\n");
    expect(env.fs.get("/a.md")).toBe("a\n");
    expect(env.copies.size).toBe(0);
  });

  it("the offer names the folder, so same-named files can be told apart", async () => {
    for (const p of ["/one/README.md", "/two/README.md"]) {
      env.fs.set(p, "disk\n");
      env.copies.set(p, copy(p, "mine\n", "disk\n"));
    }
    env.launch = ["/one/README.md", "/two/README.md"];
    await boot();
    expect(modalText()).toContain("in /one,");
    await click("Don't Restore");
    expect([...env.copies.keys()]).toEqual(["/two/README.md"]);
    expect(modalText()).toContain("in /two,");
  });

  it("Save asks first when a restored doc's deleted file has come back", async () => {
    env.copies.set("/gone.md", copy("/gone.md", "mine\n", "old\n"));
    await boot();
    await click("Restore");
    env.fs.set("/gone.md", "came back\n");
    await emit("menu-save");
    expect(modalText()).toContain("changed on disk while you have unsaved edits");
    expect(env.fs.get("/gone.md")).toBe("came back\n");
    expect(env.watched).toContain("/gone.md");
    expect(env.finder).toBe(false);
    await click("Keep mine");
    expect(env.finder).toBe(true);
    expect(env.copies.has("/gone.md")).toBe(true);
    await emit("menu-save");
    expect(env.fs.get("/gone.md")).toBe("mine\n");
  });

  it("Save won't replace a file that came back unreadable", async () => {
    env.copies.set("/gone.md", copy("/gone.md", "mine\n", "old\n"));
    await boot();
    await click("Restore");
    env.unreadable.add("/gone.md");
    await emit("menu-save");
    expect(modalText()).toContain("Glance can't read it");
    expect(env.writes).toEqual([]);
    expect(isDirtyTab("/gone.md")).toBe(true);
  });

  it("comments are placed against the restored text", async () => {
    env.fs.set("/a.md", "a\n");
    env.annotations.set("/a.md", [annotation("n1")]);
    env.copies.set("/a.md", copy("/a.md", "new line\n\na\n", "a\n"));
    env.launch = ["/a.md"];
    await boot();
    await click("Restore");
    expect(env.resolved[env.resolved.length - 1]).toBe("new line\n\na\n");
  });

  it("a copy whose file can't be read is mentioned at launch and kept", async () => {
    env.unreadable.add("/a.md");
    env.copies.set("/a.md", copy("/a.md", "mine\n", "a\n"));
    await boot();
    expect(modalText()).toContain("kept unsaved changes to a file it can't read now: /a.md");
    expect(env.copies.has("/a.md")).toBe(true);
  });

  it("the unreadable-copy notice shows once per copy", async () => {
    env.unreadable.add("/a.md");
    env.copies.set("/a.md", copy("/a.md", "mine\n", "a\n"));
    await boot();
    await click("OK");
    await boot();
    expect(modalCount()).toBe(0);
    env.copies.set("/a.md", { ...copy("/a.md", "newer\n", "a\n"), savedAt: "2026-12-23T10:00:00Z" });
    await boot();
    expect(modalText()).toContain("can't read now: /a.md");
  });

  it("launch problems share one notice, and the update check waits for it", async () => {
    env.unreadable.add("/a.md");
    env.copies.set("/a.md", copy("/a.md", "mine\n", "a\n"));
    env.launch = ["/b.md"];
    env.update = { version: "9.9.9", currentVersion: "0.0.0-test", download: async () => {}, install: async () => {}, close: async () => {} };
    await boot();
    expect(modalText()).toContain("Couldn't open /b.md");
    expect(modalText()).toContain("can't read now: /a.md");
    expect(toastText()).toBe("");
    await click("OK");
    expect(toastText()).toContain("9.9.9 is ready");
  });

  it("saving twice while the first save recreates the file writes both, with no prompt", async () => {
    env.copies.set("/gone.md", copy("/gone.md", "mine\n", "old\n"));
    await boot();
    await click("Restore");
    const g = gate();
    env.writeGate = g.promise;
    await emit("menu-save");
    env.fs.set("/gone.md", "mine\n"); // on disk, but the write call hasn't returned
    await type("more ");
    await emit("menu-save");
    expect(modalCount()).toBe(0);
    g.release();
    await flush();
    expect(env.writes.map(([, text]) => text)).toEqual(["mine\n", "more mine\n"]);
    expect(modalCount()).toBe(0);
  });

  describe("on a plan Claude is waiting on", () => {
    const answer = async (label: string) => {
      Array.from(document.querySelectorAll<HTMLElement>("#plan-bar button")).find((b) => b.textContent === label)!.click();
      await flush();
    };
    // An app left holding a plan keeps polling and redraws over the next boot's
    // page, so each test answers the plan before it boots again or ends.
    async function bootWithTypedPlan(waiting = true) {
      env.fs.set("/plan.md", "Use Redis.\n");
      if (waiting) env.plans.set("/plan.md", "t1");
      env.launch = ["/plan.md"];
      await boot();
      await type("EDITED ");
      await pause();
      await flush();
      expect(env.copies.get("/plan.md")?.text).toBe("EDITED Use Redis.\n");
      expect(modalCount()).toBe(0);
    }

    it.each([["Approve", "approve"], ["Send back", "send_back"], ["Answer in Claude", "release"]])(
      "%s saves the edits and clears their copy, so nothing is offered later", async (label, decision) => {
        await bootWithTypedPlan();
        await answer(label);
        expect(env.answers).toEqual([["/plan.md", "t1", decision, "EDITED Use Redis.\n"]]);
        expect(env.copies.size).toBe(0);
        expect(modalCount()).toBe(0);

        env.fs.set("/plan.md", "Revised.\n");
        env.plans.set("/plan.md", "t2");
        await diskChange("/plan.md", "Revised.\n");
        await emit("open-file", "/plan.md");
        expect(modalCount()).toBe(0);
        await answer("Answer in Claude");
        expect(env.answers[env.answers.length - 1]).toEqual(["/plan.md", "t2", "release", "Revised.\n"]);

        await pause();
        await boot();
        expect(modalCount()).toBe(0);
      });

    it.each([["Save", "EDITED Use Redis.\n"], ["Don't Save", "Use Redis.\n"]])(
      "closing the tab with %s hands the plan back and clears the copy", async (choice, onDisk) => {
        await bootWithTypedPlan();
        await emit("close-active-tab");
        await click(choice);
        expect(env.answers).toEqual([["/plan.md", "t1", "release", onDisk]]);
        expect(env.copies.size).toBe(0);
        await emit("open-file", "/plan.md");
        expect(modalCount()).toBe(0);
      });

    it("edits restored after a crash go to Claude with the answer", async () => {
      await bootWithTypedPlan(false);
      env.plans.set("/plan.md", "t1");
      await boot(); // no quit ran
      expect(modalText()).toContain("Restore unsaved changes to plan.md?");
      await click("Restore");
      await answer("Approve");
      expect(env.answers).toEqual([["/plan.md", "t1", "approve", "EDITED Use Redis.\n"]]);
      expect(env.copies.size).toBe(0);
    });
  });

  describe("when the file has become unreadable", () => {
    const OTHERS = "<bytes Glance can't read>";
    const unreadable = async (path: string) => {
      env.fs.set(path, OTHERS);
      await emit("file-error", { path, message: "it is no longer valid UTF-8 text" });
    };

    it("a refused save leaves the doc dirty and keeps its copy, on save, close and quit; Replace clears it", async () => {
      await bootWithTyped();
      await unreadable("/a.md");
      const untouched = async () => {
        await click("Cancel");
        await pause();
        await flush();
        expect(tabs()).toEqual(["/a.md"]);
        expect(isDirtyTab("/a.md")).toBe(true);
        expect(env.unsaved.get("/a.md")).toBe(true);
        expect(env.copies.get("/a.md")).toMatchObject({ text: "typed a\n", base: "a\n" });
        expect(env.fs.get("/a.md")).toBe(OTHERS);
        expect(env.calls).toEqual([]);
      };
      await emit("menu-save");
      expect(modalText()).toContain("Replace a.md?");
      await untouched();
      for (const leave of ["close-active-tab", "quit-requested"]) {
        await emit(leave);
        await click("Save");
        expect(modalText()).toContain("Replace a.md?");
        await untouched();
      }
      await emit("menu-save");
      await click("Replace");
      expect(env.fs.get("/a.md")).toBe("typed a\n");
      expect(isDirtyTab("/a.md")).toBe(false);
      expect(env.copies.size).toBe(0);
    });

    it.each([["not yet reported", false], ["the watch failed", true]])(
      "%s: a save the write itself refuses keeps the edits, their copy and the plan's answer back", async (_, watchFails) => {
        env.watchFails = watchFails;
        env.fs.set("/plan.md", "Use Redis.\n");
        env.plans.set("/plan.md", "t1");
        env.launch = ["/plan.md"];
        await boot();
        await type("EDITED ");
        await pause();
        await flush();
        env.fs.set("/plan.md", OTHERS);
        env.unreadable.add("/plan.md");
        const approve = async () => {
          Array.from(document.querySelectorAll<HTMLButtonElement>("#plan-bar button")).find((b) => b.textContent === "Approve")!.click();
          await flush();
        };
        for (const save of [() => emit("menu-save"), approve]) {
          await save();
          expect(modalText()).toContain("Replace plan.md?");
          await click("Cancel");
          await pause();
          await flush();
          expect(env.answers).toEqual([]);
          expect(isDirtyTab("/plan.md")).toBe(true);
          expect(env.unsaved.get("/plan.md")).toBe(true);
          expect(env.copies.get("/plan.md")).toMatchObject({ text: "EDITED Use Redis.\n", base: "Use Redis.\n" });
          expect(env.fs.get("/plan.md")).toBe(OTHERS);
        }
        await approve();
        await click("Replace");
        expect(env.answers).toEqual([["/plan.md", "t1", "approve", "EDITED Use Redis.\n"]]);
        expect(env.copies.size).toBe(0);
      });

    it("a report arriving while a save checks a deleted file still asks", async () => {
      await bootWithTyped();
      await emit("file-removed", "/a.md");
      const g = gate();
      env.readGates.set("/a.md", g.promise);
      await emit("menu-save");
      await emit("file-error", { path: "/a.md", message: "it is no longer valid UTF-8 text" });
      g.release(); // the read saw the text from before the change
      await flush();
      expect(modalText()).toContain("Replace a.md?");
      expect(env.writes).toEqual([]);
      await click("Cancel");
      expect(isDirtyTab("/a.md")).toBe(true);
      expect(env.copies.has("/a.md")).toBe(true);
    });

    it.each([["Approve", "approve"], ["Send back", "send_back"], ["Answer in Claude", "release"]])(
      "%s on a plan isn't sent when the save is refused, and is once it's replaced", async (label, decision) => {
        env.fs.set("/plan.md", "Use Redis.\n");
        env.plans.set("/plan.md", "t1");
        env.launch = ["/plan.md"];
        await boot();
        await type("EDITED ");
        await pause();
        await flush();
        await unreadable("/plan.md");
        const answer = async () => {
          Array.from(document.querySelectorAll<HTMLButtonElement>("#plan-bar button")).find((b) => b.textContent === label)!.click();
          await flush();
        };
        await answer();
        expect(modalText()).toContain("Replace plan.md?");
        expect(env.answers).toEqual([]);
        await click("Cancel");
        expect(env.answers).toEqual([]);
        expect(isDirtyTab("/plan.md")).toBe(true);
        expect(env.copies.get("/plan.md")?.text).toBe("EDITED Use Redis.\n");
        expect(env.fs.get("/plan.md")).toBe(OTHERS);
        await answer(); // the bar is still there to use
        await click("Replace");
        expect(env.answers).toEqual([["/plan.md", "t1", decision, "EDITED Use Redis.\n"]]);
        expect(env.copies.size).toBe(0);
      });
  });

  it("a copy that matches the file is dropped without asking", async () => {
    env.fs.set("/a.md", "same\n");
    env.copies.set("/a.md", copy("/a.md", "same\n", "old\n"));
    env.launch = ["/a.md"];
    await boot();
    expect(modalCount()).toBe(0);
    expect(env.copies.size).toBe(0);
  });
});

describe("saving while the file changes on disk", () => {
  it("typing during a save is not reverted by the save's own echo", async () => {
    env.fs.set("/a.md", "base\n");
    env.launch = ["/a.md"];
    await boot();
    await type("ONE ");
    const g = gate();
    env.writeGate = g.promise;
    await emit("menu-save");
    await type("TWO", "end");
    g.release();
    await flush();
    expect(env.fs.get("/a.md")).toBe("ONE base\n");
    expect(isDirtyTab("/a.md")).toBe(true);
    await diskChange("/a.md", "ONE base\n");
    expect(await editorText()).toBe("ONE base\nTWO");
    expect(isDirtyTab("/a.md")).toBe(true);
    expect(modalCount()).toBe(0);
  });

  it("an echo that arrives before the save returns raises no prompt", async () => {
    env.fs.set("/a.md", "base\n");
    env.launch = ["/a.md"];
    await boot();
    await type("ONE ");
    const g = gate();
    env.writeGate = g.promise;
    await emit("menu-save");
    await type("TWO", "end");
    await diskChange("/a.md", "ONE base\n");
    expect(modalCount()).toBe(0);
    g.release();
    await flush();
    expect(await editorText()).toBe("ONE base\nTWO");
    expect(modalCount()).toBe(0);
  });

  it("Save while the reload prompt is open does not overwrite the outside change", async () => {
    env.fs.set("/a.md", "base\n");
    env.launch = ["/a.md"];
    await boot();
    await type("USER ");
    env.fs.set("/a.md", "AGENT\n");
    await diskChange("/a.md", "AGENT\n");
    expect(modalText()).toContain("changed on disk");
    await emit("menu-save");
    expect(env.writes).toEqual([]);
    expect(env.fs.get("/a.md")).toBe("AGENT\n");
    expect(toastText()).toContain("Choose Keep mine or Load disk");
    await click("Load disk");
    expect(await editorText()).toBe("AGENT\n");
    expect(isDirtyTab("/a.md")).toBe(false);
  });

  it("Keep mine, then Save, writes the user's text", async () => {
    env.fs.set("/a.md", "base\n");
    env.launch = ["/a.md"];
    await boot();
    await type("USER ");
    env.fs.set("/a.md", "AGENT\n");
    await diskChange("/a.md", "AGENT\n");
    await click("Keep mine");
    expect(isDirtyTab("/a.md")).toBe(true);
    await emit("menu-save");
    expect(env.fs.get("/a.md")).toBe("USER base\n");
    expect(isDirtyTab("/a.md")).toBe(false);
  });

  it("a second change to the same doc updates the open prompt; Load disk takes the newest", async () => {
    env.fs.set("/a.md", "base\n");
    env.launch = ["/a.md"];
    await boot();
    await type("USER ");
    await diskChange("/a.md", "AGENT 1\n");
    await diskChange("/a.md", "AGENT 2\n");
    expect(modalCount()).toBe(1);
    await click("Load disk");
    expect(modalCount()).toBe(0);
    expect(await editorText()).toBe("AGENT 2\n");
  });

  it("two docs changed on disk each get their own prompt, one after the other", async () => {
    env.fs.set("/a.md", "a\n"); env.fs.set("/b.md", "b\n");
    env.launch = ["/a.md", "/b.md"];
    await boot();
    await selectTab("/a.md");
    await type("USER-A ");
    await selectTab("/b.md");
    await type("USER-B ");
    await diskChange("/a.md", "AGENT-A\n");
    await diskChange("/b.md", "AGENT-B\n");
    expect(modalCount()).toBe(1);
    expect(modalText()).toContain("a.md");
    await click("Load disk");
    expect(modalCount()).toBe(1);
    expect(modalText()).toContain("b.md");
    await click("Keep mine");
    expect(modalCount()).toBe(0);
    await selectTab("/a.md");
    expect(await editorText()).toBe("AGENT-A\n");
    await selectTab("/b.md");
    expect(await editorText()).toBe("USER-B b\n");
  });
});

describe("damaged annotation store", () => {
  it("shows the read error instead of an empty rail with no explanation", async () => {
    env.fs.set("/a.md", "a\n");
    env.launch = ["/a.md"];
    env.storeError = "The annotation store /s.json is damaged (invalid value).";
    await boot();
    expect(tabs()).toEqual(["/a.md"]);
    expect(toastText()).toContain("Couldn't load comments for a.md");
    expect(toastText()).toContain("damaged");
  });

  it("a failed comment change is rolled back and reported", async () => {
    env.fs.set("/a.md", "a\n");
    env.annotations.set("/a.md", [annotation("x")]);
    env.launch = ["/a.md"];
    await boot();
    expect(document.querySelectorAll("#rail .note-card")).toHaveLength(1);
    env.storeError = "The annotation store /s.json is damaged (invalid value).";
    document.querySelector<HTMLElement>('#rail .note-card button.note-action[title="Delete"]')!.click();
    await flush();
    expect(document.querySelectorAll("#rail .note-card")).toHaveLength(1);
    expect(toastText()).toContain("Couldn't save the comment change on a.md");
  });
});

describe("the editor survives re-renders", () => {
  const fifty = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n") + "\n";

  it("Cmd+S and a comment change keep the same editor, cursor and undo history", async () => {
    env.fs.set("/a.md", fifty);
    env.launch = ["/a.md"];
    await boot();
    const { undoDepth } = await import("@codemirror/commands");
    const v1 = await editorView();
    v1.dispatch({ changes: { from: 200, insert: "TYPED" }, selection: { anchor: 205 } });
    const depth = undoDepth(v1.state);
    await emit("menu-save");
    expect(env.fs.get("/a.md")).toContain("TYPED");
    await emit("annotations-changed", "/a.md");
    const v2 = await editorView();
    expect(v2).toBe(v1);
    expect(v2.state.selection.main.head).toBe(205);
    expect(undoDepth(v2.state)).toBe(depth);
  });

  it("an outside change to a clean doc updates the text in place and keeps the cursor", async () => {
    env.fs.set("/a.md", fifty);
    env.launch = ["/a.md"];
    await boot();
    const v1 = await editorView();
    v1.dispatch({ selection: { anchor: 300 } });
    await diskChange("/a.md", "NEW TOP\n" + fifty);
    const v2 = await editorView();
    expect(v2).toBe(v1);
    expect(v2.state.doc.toString()).toBe("NEW TOP\n" + fifty);
    expect(v2.state.selection.main.head).toBe(308);
    expect(isDirtyTab("/a.md")).toBe(false);
  });

  it("undo doesn't revert an outside change", async () => {
    env.fs.set("/a.md", fifty);
    env.launch = ["/a.md"];
    await boot();
    const { undo } = await import("@codemirror/commands");
    const v = await editorView();
    v.dispatch({ changes: { from: 0, insert: "MINE " }, userEvent: "input.type" });
    await emit("menu-save");
    await diskChange("/a.md", "AGENT\n" + env.fs.get("/a.md"));
    undo(v);
    expect(v.state.doc.toString()).toContain("AGENT\n");
    expect(v.state.doc.toString()).not.toContain("MINE ");
  });
});

describe("old-Mac CR files", () => {
  it("an edit keeps lone-CR line endings and a re-render changes nothing", async () => {
    env.fs.set("/m.md", "line1\rline2\r");
    env.launch = ["/m.md"];
    await boot();
    const v = await editorView();
    await emit("annotations-changed", "/m.md");
    expect(isDirtyTab("/m.md")).toBe(false);
    v.dispatch({ changes: { from: 0, insert: "X" } });
    await emit("menu-save");
    expect(env.fs.get("/m.md")).toBe("Xline1\rline2\r");
  });
});

describe("CRLF files", () => {
  it("an edit keeps the file's CRLF line endings on save", async () => {
    env.fs.set("/w.md", "line1\r\nline2\r\nline3\r\n");
    env.launch = ["/w.md"];
    await boot();
    await type("X");
    await emit("menu-save");
    expect(env.fs.get("/w.md")).toBe("Xline1\r\nline2\r\nline3\r\n");
  });

  it("typing then undoing leaves the tab clean", async () => {
    env.fs.set("/w.md", "line1\r\nline2\r\n");
    env.launch = ["/w.md"];
    await boot();
    const { undo } = await import("@codemirror/commands");
    await type("X");
    expect(isDirtyTab("/w.md")).toBe(true);
    undo(await editorView());
    expect(isDirtyTab("/w.md")).toBe(false);
  });
});

describe("opening files", () => {
  it("another spelling of an open file focuses its tab instead of opening a second", async () => {
    env.fs.set("/real/a.md", "a\n"); env.fs.set("/b.md", "b\n");
    env.aliases.set("/link/a.md", "/real/a.md");
    env.launch = ["/real/a.md", "/b.md"];
    await boot();
    await emit("open-file", "/link/a.md");
    expect(tabs()).toEqual(["/real/a.md", "/b.md"]);
    expect(activeTab()).toBe("/real/a.md");
  });

  it("closing a tab while it is still opening releases every watcher it set up", async () => {
    env.fs.set("/a.md", "a\n");
    await boot();
    const g = gate();
    env.storeGate = g.promise;
    await emit("open-file", "/a.md");
    await emit("close-active-tab");
    g.release();
    await flush();
    expect(tabs()).toEqual([]);
    for (const w of env.watched) expect(env.unwatched).toContain(w);
  });

  it("opening from Recent releases the doc's Claude owner; a launch or restore does not", async () => {
    env.fs.set("/a.md", "a\n");
    env.fs.set("/b.md", "b\n");
    env.launch = ["/a.md"];
    localStorage.setItem("glance.recent", JSON.stringify(["/b.md"]));
    await boot();
    expect(env.released).toEqual([]);
    await emit("close-active-tab");
    Array.from(document.querySelectorAll<HTMLElement>("#content .recent li")).find((li) => li.textContent?.includes("b.md"))!.click();
    await flush();
    expect(tabs()).toEqual(["/b.md"]);
    expect(env.released).toEqual(["/b.md"]);
  });

  it("a recent file that no longer exists says so and leaves the list", async () => {
    localStorage.setItem("glance.recent", JSON.stringify(["/gone.md", "/kept.md"]));
    await boot();
    document.querySelector<HTMLElement>("#content .recent li")!.click();
    await flush();
    expect(modalText()).toContain("Couldn't open /gone.md");
    expect(JSON.parse(localStorage.getItem("glance.recent")!)).toEqual(["/kept.md"]);
  });

  it("a watched file that stops being readable text says so", async () => {
    env.fs.set("/a.md", "a\n");
    env.launch = ["/a.md"];
    await boot();
    await emit("file-error", { path: "/a.md", message: "not valid UTF-8" });
    expect(toastText()).toContain("a.md changed on disk but can't be read");
  });
});

describe("saving over a file that became unreadable", () => {
  const OTHERS = "<bytes Glance can't read>";
  const unreadable = async () => {
    env.fs.set("/a.md", OTHERS);
    await emit("file-error", { path: "/a.md", message: "it is no longer valid UTF-8 text" });
  };
  const PROMPT = "Replace a.md?";

  beforeEach(async () => {
    env.fs.set("/a.md", "hello\n");
    env.launch = ["/a.md"];
    await boot();
    await type("MINE ");
    await unreadable();
  });

  it("Save asks first; Cancel leaves the file and the edits alone, and the next Save asks again", async () => {
    await emit("menu-save");
    expect(modalText()).toContain(PROMPT);
    expect(env.writes).toEqual([]);
    await emit("menu-save"); // a repeat doesn't stack a second prompt
    expect(modalCount()).toBe(1);
    await click("Cancel");
    expect(modalCount()).toBe(0);
    expect(env.fs.get("/a.md")).toBe(OTHERS);
    expect(await editorText()).toBe("MINE hello\n");
    expect(isDirtyTab("/a.md")).toBe(true);
    await emit("menu-save");
    expect(modalText()).toContain(PROMPT);
  });

  it("Replace saves the edits, and later saves don't ask", async () => {
    await emit("menu-save");
    await click("Replace");
    expect(env.fs.get("/a.md")).toBe("MINE hello\n");
    expect(isDirtyTab("/a.md")).toBe(false);
    await type("MORE ");
    await emit("menu-save");
    expect(modalCount()).toBe(0);
    expect(env.fs.get("/a.md")).toBe("MORE MINE hello\n");
  });

  it("a failed write keeps asking", async () => {
    await emit("menu-save");
    env.writeGate = Promise.reject("disk full");
    env.writeGate.catch(() => {});
    await click("Replace");
    expect(modalText()).toContain("Couldn't save a.md");
    await click("OK");
    env.writeGate = null;
    await emit("menu-save");
    expect(modalText()).toContain(PROMPT);
  });

  it("cancelling stops the tab from closing", async () => {
    await emit("close-active-tab");
    await click("Save");
    expect(modalText()).toContain(PROMPT);
    await click("Cancel");
    expect(tabs()).toEqual(["/a.md"]);
    expect(env.fs.get("/a.md")).toBe(OTHERS);
    expect(await editorText()).toBe("MINE hello\n");
  });

  it("cancelling stops a quit; replacing lets it finish", async () => {
    await emit("quit-requested");
    await click("Save");
    await click("Cancel");
    expect(env.calls).toEqual([]);
    expect(env.fs.get("/a.md")).toBe(OTHERS);
    await emit("quit-requested");
    await click("Save");
    await click("Replace");
    expect(env.fs.get("/a.md")).toBe("MINE hello\n");
    expect(env.calls).toEqual(["quit"]);
  });

  it("the file going back to the text Glance knows ends the asking", async () => {
    env.fs.set("/a.md", "hello\n");
    await diskChange("/a.md", "hello\n");
    await emit("menu-save");
    expect(modalCount()).toBe(0);
    expect(env.fs.get("/a.md")).toBe("MINE hello\n");
  });

  it("other readable text goes through the changed-on-disk prompt, even with this one open", async () => {
    await emit("menu-save");
    env.fs.set("/a.md", "theirs\n");
    await diskChange("/a.md", "theirs\n");
    await click("Replace");
    expect(env.writes).toEqual([]);
    expect(modalText()).toContain("changed on disk while you have unsaved edits");
    await click("Keep mine");
    await emit("menu-save");
    expect(modalCount()).toBe(0);
    expect(env.fs.get("/a.md")).toBe("MINE hello\n");
  });

  it("answering an older changed-on-disk prompt doesn't end the asking", async () => {
    await diskChange("/a.md", "theirs\n");
    await unreadable();
    await emit("menu-save"); // refused, as ever, while that prompt is open
    await click("Keep mine");
    expect(modalCount()).toBe(0);
    await emit("menu-save");
    expect(modalText()).toContain(PROMPT);
    expect(env.fs.get("/a.md")).toBe(OTHERS);
  });

  it("a file that turns unreadable while a save is being written still asks next time", async () => {
    await emit("menu-save");
    const g = gate();
    env.writeGate = g.promise;
    await click("Replace");
    await emit("file-error", { path: "/a.md", message: "it is no longer valid UTF-8 text" });
    g.release();
    await flush();
    await type("MORE ");
    await emit("menu-save");
    expect(modalText()).toContain(PROMPT);
  });

  it("a save pressed during the close prompt doesn't stop the close", async () => {
    await emit("close-active-tab");
    await emit("menu-save");
    await click("Save");
    await click("Replace");
    expect(env.writes).toEqual([["/a.md", "MINE hello\n"]]);
    expect(tabs()).toEqual([]);
  });

  it("a save pressed during the quit prompt doesn't stop the quit; Cancel does", async () => {
    await emit("quit-requested");
    await emit("menu-save");
    await click("Save");
    await click("Cancel");
    expect(env.calls).toEqual([]);
    await emit("quit-requested");
    await emit("menu-save");
    await click("Save");
    await click("Replace");
    expect(env.writes).toEqual([["/a.md", "MINE hello\n"]]);
    expect(env.calls).toEqual(["quit"]);
  });

  it("closing without saving takes the prompt away with the tab", async () => {
    await emit("close-active-tab");
    await emit("menu-save");
    await click("Don't Save");
    expect(tabs()).toEqual([]);
    expect(modalCount()).toBe(0);
    expect(env.fs.get("/a.md")).toBe(OTHERS);
  });

  it("a deleted file that comes back unreadable is no longer shown as deleted, and Save asks", async () => {
    await emit("file-removed", "/a.md");
    expect(document.querySelector("#tabs .removed")).not.toBeNull();
    await unreadable();
    expect(document.querySelector("#tabs .removed")).toBeNull();
    await emit("menu-save");
    expect(modalText()).toContain(PROMPT);
  });

  it("a file that turns readable during a write that fails ends the asking", async () => {
    await emit("menu-save");
    let fail!: (reason: string) => void;
    env.writeGate = new Promise<void>((_, reject) => { fail = reject; });
    await click("Replace");
    await diskChange("/a.md", "theirs\n");
    fail("disk full");
    await flush();
    env.writeGate = null;
    await click("Keep mine");
    await click("OK");
    await emit("menu-save");
    expect(modalCount()).toBe(0);
    expect(env.fs.get("/a.md")).toBe("MINE hello\n");
  });

  it("closing the tab forgets it", async () => {
    await emit("close-active-tab");
    await click("Don't Save");
    env.fs.set("/a.md", "fresh\n");
    await emit("open-file", "/a.md");
    await type("NEW ");
    await emit("menu-save");
    expect(modalCount()).toBe(0);
    expect(env.fs.get("/a.md")).toBe("NEW fresh\n");
  });
});

describe("saving over an unreadable file the watcher never reported", () => {
  const OTHERS = "<bytes Glance can't read>";
  const PROMPT = "Replace a.md?";
  const overwritten = () => { env.fs.set("/a.md", OTHERS); env.unreadable.add("/a.md"); };

  async function bootEdited() {
    env.fs.set("/a.md", "hello\n");
    env.launch = ["/a.md"];
    await boot();
    await type("MINE ");
    overwritten();
  }

  it.each([["not yet reported", false], ["the watch failed", true]])("%s: Save asks, Cancel keeps both, Replace saves", async (_, watchFails) => {
    env.watchFails = watchFails;
    await bootEdited();
    await emit("menu-save");
    expect(modalText()).toContain(PROMPT);
    await emit("menu-save"); // a repeat shares the question
    expect(modalCount()).toBe(1);
    await click("Cancel");
    expect(env.writes).toEqual([]);
    expect(env.fs.get("/a.md")).toBe(OTHERS);
    expect(await editorText()).toBe("MINE hello\n");
    expect(isDirtyTab("/a.md")).toBe(true);

    await emit("menu-save");
    await click("Replace");
    expect(env.fs.get("/a.md")).toBe("MINE hello\n");
    expect(isDirtyTab("/a.md")).toBe(false);
    expect(modalCount()).toBe(0);
    await type("MORE ");
    await emit("menu-save");
    expect(modalCount()).toBe(0);
    expect(env.fs.get("/a.md")).toBe("MORE MINE hello\n");
  });

  it("after Cancel, a file that reads again saves without asking, even with no watcher to say so", async () => {
    env.watchFails = true;
    await bootEdited();
    await emit("menu-save");
    await click("Cancel");
    env.unreadable.clear();
    await emit("menu-save");
    expect(modalCount()).toBe(0);
    expect(env.fs.get("/a.md")).toBe("MINE hello\n");
  });

  it("the watcher's report arriving under the prompt doesn't ask twice", async () => {
    await bootEdited();
    await emit("menu-save");
    await emit("file-error", { path: "/a.md", message: "it is no longer valid UTF-8 text" });
    await click("Replace");
    expect(modalCount()).toBe(0);
    expect(env.writes).toEqual([["/a.md", "MINE hello\n"]]);
  });

  it("Cancel stops a close and a quit; Replace lets the quit finish", async () => {
    await bootEdited();
    await emit("close-active-tab");
    await click("Save");
    await click("Cancel");
    expect(tabs()).toEqual(["/a.md"]);
    await emit("quit-requested");
    await click("Save");
    await click("Cancel");
    expect(env.calls).toEqual([]);
    await emit("quit-requested");
    await click("Save");
    await click("Replace");
    expect(env.fs.get("/a.md")).toBe("MINE hello\n");
    expect(env.calls).toEqual(["quit"]);
  });
});

describe("click a block to edit its markdown in place", () => {
  const doc = "# Title\n\nFirst para.\n\n- one\n- two\n\nLast para.\n";

  function press(node: Element, opts: MouseEventInit = {}) {
    node.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, ...opts }));
    node.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, detail: 1, ...opts }));
  }
  const block = (text: string) =>
    Array.from(document.querySelectorAll<HTMLElement>("#content .rendered [data-sourceline]"))
      .filter((e) => e.textContent?.includes(text)).pop()!;
  async function blockView() {
    const { EditorView } = await import("@codemirror/view");
    const node = document.querySelector(".block-editor .cm-editor");
    return node ? EditorView.findFromDOM(node as HTMLElement) : null;
  }
  const escape = async () => {
    document.querySelector(".block-editor .cm-content")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
  };
  const renderedText = () => document.querySelector("#content .rendered")?.textContent ?? "";

  beforeEach(async () => {
    env.fs.set("/a.md", doc);
    env.launch = ["/a.md"];
    await boot();
  });

  it("has no Read/Edit switch; only the clicked block shows its markdown", async () => {
    expect(document.querySelector("#titlebar-actions .segmented")).toBeNull();
    press(block("First para."));
    await flush();
    expect((await blockView())!.state.doc.toString()).toBe("First para.");
    expect(renderedText()).toContain("Title");
    expect(renderedText()).toContain("Last para.");
  });

  it("typing edits the doc; Esc shows the result formatted", async () => {
    press(block("First para."));
    await flush();
    const v = (await blockView())!;
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: "**Bold** para\nsecond line" } });
    expect(isDirtyTab("/a.md")).toBe(true);
    await escape();
    expect(document.querySelector(".block-editor")).toBeNull();
    expect(document.querySelector("#content .rendered strong")?.textContent).toBe("Bold");
    await emit("menu-save");
    expect(env.fs.get("/a.md")).toBe("# Title\n\n**Bold** para\nsecond line\n\n- one\n- two\n\nLast para.\n");
  });

  it("Cmd+S keeps the block editor open", async () => {
    press(block("First para."));
    await flush();
    const v1 = (await blockView())!;
    v1.dispatch({ changes: { from: 0, insert: "X" } });
    await emit("menu-save");
    expect(env.fs.get("/a.md")).toContain("XFirst para.");
    expect(await blockView()).toBe(v1);
  });

  it("a list item edits on its own", async () => {
    press(block("two"));
    await flush();
    expect((await blockView())!.state.doc.toString()).toBe("- two");
  });

  it("the editor opens inside the element it replaces, keeping its type", async () => {
    press(block("Title"));
    await flush();
    expect(document.querySelector("#content h1 > .block-editor")).not.toBeNull();
    expect((await blockView())!.state.doc.toString()).toBe("# Title");
  });

  it("a double-click selects instead of editing", async () => {
    press(block("First para."));
    await flush();
    const inEditor = document.querySelector(".block-editor .cm-content")!;
    inEditor.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail: 2 }));
    await flush();
    expect(document.querySelector(".block-editor")).toBeNull();
    expect(isDirtyTab("/a.md")).toBe(false);
  });

  it("selecting text elsewhere closes the editor and keeps the selection", async () => {
    press(block("First para."));
    await flush();
    const last = block("Last para.");
    last.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, detail: 1 }));
    const text = last.firstChild as Text;
    window.getSelection()!.setBaseAndExtent(text, 0, text, 4);
    last.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
    await flush();
    expect(document.querySelector(".block-editor")).toBeNull();
    expect(window.getSelection()!.toString()).toBe("Last");
    expect(block("Last para.").contains(window.getSelection()!.anchorNode)).toBe(true);
  });

  it("clicking another block moves the editor there, past lines the edit added", async () => {
    press(block("First para."));
    await flush();
    const v = (await blockView())!;
    v.dispatch({ changes: { from: v.state.doc.length, insert: "\nmore\nlines" } });
    press(block("Last para."));
    await flush();
    expect((await blockView())!.state.doc.toString()).toBe("Last para.");
    expect(renderedText()).toContain("more");
  });

  it("clicking below the last block starts a new one", async () => {
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
    press(document.getElementById("content")!, { clientY: 500 });
    rect.mockRestore();
    await flush();
    const v = (await blockView())!;
    expect(v.state.doc.toString()).toBe("");
    v.dispatch({ changes: { from: 0, insert: "New para." } });
    await escape();
    await emit("menu-save");
    expect(env.fs.get("/a.md")).toBe(doc + "\nNew para.\n");
  });
});

describe("click-to-edit keeps line endings", () => {
  it("a CRLF file stays CRLF", async () => {
    env.fs.set("/w.md", "one\r\n\r\ntwo\r\n");
    env.launch = ["/w.md"];
    await boot();
    const p = Array.from(document.querySelectorAll("#content .rendered p")).find((e) => e.textContent === "two")!;
    p.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, detail: 1 }));
    p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
    await flush();
    const { EditorView } = await import("@codemirror/view");
    const v = EditorView.findFromDOM(document.querySelector(".block-editor .cm-editor") as HTMLElement)!;
    v.dispatch({ changes: { from: v.state.doc.length, insert: "\nthree" } });
    await emit("menu-save");
    expect(env.fs.get("/w.md")).toBe("one\r\n\r\ntwo\r\nthree\r\n");
  });
});

describe("click-to-edit opens the smallest piece", () => {
  const doc = [
    "- outer", "  - inner", "", "> quote one", ">", "> quote two", "",
    "| A | B |", "| - | - |", "| a | 1 |", "| b | 2 |", "",
    "```ts", "const x = 1;", "const y = 2;", "```", "",
  ].join("\n");
  const open = async (node: Element) => {
    node.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, detail: 1 }));
    node.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
    await flush();
    const { EditorView } = await import("@codemirror/view");
    return EditorView.findFromDOM(document.querySelector(".block-editor .cm-editor") as HTMLElement)!.state.doc.toString();
  };
  const q = (sel: string, text: string) =>
    Array.from(document.querySelectorAll(`#content .rendered ${sel}`)).find((e) => e.textContent?.includes(text))!;

  beforeEach(async () => {
    env.fs.set("/s.md", doc);
    env.launch = ["/s.md"];
    await boot();
  });

  it("a list item with nested items opens just its own line", async () => {
    expect(await open(q("li", "outer").firstChild!.parentElement!)).toBe("- outer");
  });
  it("a quote opens one paragraph at a time", async () => {
    expect(await open(q("blockquote p", "quote two"))).toBe("> quote two");
  });
  it("a table opens one row", async () => {
    expect(await open(q("td", "b"))).toBe("| b | 2 |");
  });
  it("a code block opens just its code, between the fences", async () => {
    expect(await open(q("pre code", "const x"))).toBe("const x = 1;\nconst y = 2;");
  });
});

describe("click-to-edit edge cases", () => {
  async function bootWith(text: string) {
    env.fs.set("/e.md", text);
    env.launch = ["/e.md"];
    await boot();
  }
  const press = (node: Element, opts: MouseEventInit = {}) => {
    node.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, detail: 1, ...opts }));
    node.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1, ...opts }));
  };
  async function editorText() {
    await flush();
    const { EditorView } = await import("@codemirror/view");
    const node = document.querySelector(".block-editor .cm-editor");
    return node ? EditorView.findFromDOM(node as HTMLElement)!.state.doc.toString() : null;
  }
  const li = (text: string) =>
    Array.from(document.querySelectorAll<HTMLElement>("#content .rendered li")).find((e) => e.textContent?.trim().startsWith(text))!;

  it("a click between blocks does nothing even when a gutter chip is last in the view", async () => {
    await bootWith("One.\n\nTwo.\n");
    const view = document.querySelector<HTMLElement>("#content .rendered")!;
    const chip = document.createElement("div");
    chip.className = "anno-gutter-marker";
    view.appendChild(chip);
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("anno-gutter-marker")) return new DOMRect(0, 0, 18, 18);
      if (this.textContent === "One.") return new DOMRect(0, 0, 100, 100);
      if (this.textContent === "Two.") return new DOMRect(0, 200, 100, 100);
      return new DOMRect(0, 0, 100, 300);
    });
    press(view, { clientY: 150 });
    rect.mockRestore();
    expect(await editorText()).toBeNull();
  });

  it("a list item holding a code block opens its own line; the code opens on its own", async () => {
    await bootWith("- item\n  ```\n  code\n  ```\n");
    press(li("item"));
    expect(await editorText()).toBe("- item");
    document.querySelector(".block-editor .cm-content")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    press(document.querySelector("#content .rendered li pre code")!);
    expect(await editorText()).toBe("  code");
  });

  it("a list item with text after its nested list opens whole", async () => {
    await bootWith("- a\n  - b\n\n  more of a\n");
    press(li("a"));
    expect(await editorText()).toBe("- a\n  - b\n\n  more of a");
  });

  it("a new block typed and then emptied leaves the doc clean", async () => {
    await bootWith("a\n");
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
    press(document.getElementById("content")!, { clientY: 500 });
    rect.mockRestore();
    await flush();
    const { EditorView } = await import("@codemirror/view");
    const v = EditorView.findFromDOM(document.querySelector(".block-editor .cm-editor") as HTMLElement)!;
    v.dispatch({ changes: { from: 0, insert: "b" } });
    expect(isDirtyTab("/e.md")).toBe(true);
    v.dispatch({ changes: { from: 0, to: 1, insert: "" } });
    expect(isDirtyTab("/e.md")).toBe(false);
  });
});

describe("find in file", () => {
  const count = () => document.querySelector(".find-count")?.textContent;
  async function search(q: string) {
    const input = document.querySelector<HTMLInputElement>(".find-input")!;
    input.value = q;
    input.dispatchEvent(new Event("input"));
    await flush();
  }

  it("counts matches in the formatted view and steps with Find Next / Previous", async () => {
    env.fs.set("/a.md", "# Cat\n\nA cat and a **ca**t.\n");
    env.launch = ["/a.md"];
    await boot();
    await emit("menu-find", "open");
    expect(document.querySelector<HTMLElement>(".find-bar")!.hidden).toBe(false);
    await search("cat");
    expect(count()).toBe("1 of 3");
    await emit("menu-find", "next");
    expect(count()).toBe("2 of 3");
    await emit("menu-find", "previous");
    await emit("menu-find", "previous");
    expect(count()).toBe("3 of 3");
  });

  it("searches the source text in ⌘E view and keeps counting after a re-render", async () => {
    env.fs.set("/a.md", "one **two** one\n");
    env.launch = ["/a.md"];
    await boot();
    await emit("menu-find", "open");
    await search("**");
    expect(count()).toBe("No matches");
    await editorView();
    expect(count()).toBe("1 of 2");
    expect(document.querySelectorAll(".cm-find-match").length).toBeGreaterThan(0);
  });

  it("Escape closes the bar", async () => {
    env.fs.set("/a.md", "a\n");
    env.launch = ["/a.md"];
    await boot();
    await emit("menu-find", "open");
    document.querySelector(".find-input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(document.querySelector<HTMLElement>(".find-bar")!.hidden).toBe(true);
  });
});

describe("auto-update", () => {
  function fakeUpdate(version = "9.9.9", onInstall?: () => Promise<void>) {
    return {
      version, currentVersion: "0.0.0-test",
      download: async () => { env.calls.push(`download ${version}`); },
      install: async () => { env.calls.push(`install ${version}`); await onInstall?.(); },
      close: async () => { env.calls.push(`close ${version}`); },
    };
  }
  const toastAction = () => document.querySelector<HTMLButtonElement>(".toast-action");

  it("the launch check downloads quietly, then Restart to update installs and relaunches", async () => {
    env.update = fakeUpdate();
    await boot();
    expect(env.calls).toEqual(["download 9.9.9"]);
    expect(document.querySelector(".toast-text")?.textContent).toBe("Glance 9.9.9 is ready.");
    toastAction()!.click();
    await flush();
    expect(env.calls).toEqual(["download 9.9.9", "install 9.9.9", "relaunch"]);
  });

  it("unsaved edits are asked about first, and Cancel stops the update", async () => {
    env.fs.set("/a.md", "hello\n");
    env.launch = ["/a.md"];
    env.update = fakeUpdate();
    await boot();
    await type("UNSAVED ");
    toastAction()!.click();
    await flush();
    await click("Cancel");
    expect(env.calls).toEqual(["download 9.9.9"]);
  });

  it("Check for Updates offers Update and Restart, downloading on demand", async () => {
    localStorage.setItem("glance.updateCheckedAt", String(Date.now()));
    env.update = fakeUpdate();
    await boot();
    expect(env.calls).toEqual([]);
    await emit("check-for-updates");
    await click("Update and Restart");
    expect(env.calls).toEqual(["download 9.9.9", "install 9.9.9", "relaunch"]);
  });

  it("Cancel at the unsaved prompt brings the ready message back", async () => {
    env.fs.set("/a.md", "hello\n");
    env.launch = ["/a.md"];
    env.update = fakeUpdate();
    await boot();
    await type("UNSAVED ");
    toastAction()!.click();
    await flush();
    await click("Cancel");
    expect(document.querySelector(".toast-text")?.textContent).toBe("Glance 9.9.9 is ready.");
  });

  it("a menu check after the launch download reuses it", async () => {
    env.update = fakeUpdate();
    await boot();
    env.update = fakeUpdate();
    await emit("check-for-updates");
    await click("Update and Restart");
    expect(env.calls).toEqual(["download 9.9.9", "close 9.9.9", "install 9.9.9", "relaunch"]);
  });

  it("edits that slip in before the restart are asked about again", async () => {
    env.fs.set("/a.md", "hello\n");
    env.launch = ["/a.md"];
    env.update = fakeUpdate("9.9.9", () => type("LATE "));
    await boot();
    toastAction()!.click();
    await flush();
    await flush(); // the fake install's typing switches to Edit first
    expect(modalText()).toContain("Save changes");
    await click("Cancel");
    expect(env.calls).not.toContain("relaunch");
    expect(modalText()).toContain("starts the next time you open Glance");
  });

  it("quitting while an update installs doesn't start a second prompt", async () => {
    let finish!: () => void;
    env.update = fakeUpdate("9.9.9", () => new Promise<void>((r) => { finish = r; }));
    await boot();
    toastAction()!.click();
    await flush();
    await emit("quit-requested");
    expect(env.calls).not.toContain("quit");
    finish();
    await flush();
    expect(env.calls).toContain("relaunch");
  });

  it("names a broken manifest instead of hiding it", async () => {
    localStorage.setItem("glance.updateCheckedAt", String(Date.now()));
    env.update = "broken";
    env.version = "0.1.0";
    env.latestRelease = { tag_name: "v9.9.9", html_url: "https://github.com/ncrohn/glance/releases/tag/v9.9.9" };
    await boot();
    await emit("check-for-updates");
    expect(modalText()).toContain("Automatic update failed: invalid type");
  });

  it("with no signed manifest, falls back to the release page", async () => {
    localStorage.setItem("glance.updateCheckedAt", String(Date.now()));
    env.update = "no-manifest";
    env.version = "0.1.0";
    env.latestRelease = { tag_name: "v9.9.9", html_url: "https://github.com/ncrohn/glance/releases/tag/v9.9.9" };
    await boot();
    await emit("check-for-updates");
    expect(modalText()).toContain("brew upgrade --cask glance");
    expect(Array.from(document.querySelectorAll("#modal-root button")).map((b) => b.textContent)).toContain("Download");
  });

  it("an up-to-date manifest says so", async () => {
    localStorage.setItem("glance.updateCheckedAt", String(Date.now()));
    await boot();
    await emit("check-for-updates");
    expect(modalText()).toContain("You're up to date");
  });
});

describe("find in file keeps up with changes", () => {
  const count = () => document.querySelector(".find-count")?.textContent;
  async function search(q: string) {
    const input = document.querySelector<HTMLInputElement>(".find-input")!;
    input.value = q;
    input.dispatchEvent(new Event("input"));
    await flush();
  }

  it("recounts while typing in the ⌘E source view", async () => {
    env.fs.set("/a.md", "cat\n");
    env.launch = ["/a.md"];
    await boot();
    await editorView();
    await emit("menu-find", "open");
    await search("cat");
    expect(count()).toBe("1 of 1");
    await type("cat ", "end");
    await flush();
    expect(count()).toBe("1 of 2");
  });

  it("finds a phrase across a soft line break in the formatted view", async () => {
    env.fs.set("/a.md", "the quick\nbrown fox\n");
    env.launch = ["/a.md"];
    await boot();
    await emit("menu-find", "open");
    await search("quick brown");
    expect(count()).toBe("1 of 1");
  });
});

describe("file sidebar", () => {
  const groups = () => Array.from(document.querySelectorAll<HTMLElement>("#sidebar .sb-group")).map((g) => ({
    folder: g.querySelector(".sb-folder-name")!.textContent,
    files: Array.from(g.querySelectorAll<HTMLElement>(".sb-file")).map((f) => f.dataset.id),
  }));
  const sidebarHidden = () => document.getElementById("sidebar")!.classList.contains("hidden");
  const activeFile = () => document.querySelector<HTMLElement>("#sidebar .sb-file.active")?.dataset.id ?? null;
  const selectSidebar = async (id: string) => {
    document.querySelector<HTMLElement>(`#sidebar .sb-file[data-id="${id}"] .label`)!.click();
    await flush();
  };
  const open3 = async (pref: string | null) => {
    env.fs.set("/p/one/a.md", "# A");
    env.fs.set("/p/two/b.md", "# B");
    env.fs.set("/p/one/c.md", "# C");
    env.launch = ["/p/one/a.md", "/p/two/b.md", "/p/one/c.md"];
    if (pref) localStorage.setItem("glance.sidebar", pref);
    await boot();
  };

  it("is off by default: tabs show and the sidebar doesn't", async () => {
    await open3(null);
    expect(sidebarHidden()).toBe(true);
    expect(tabs()).toEqual(["/p/one/a.md", "/p/two/b.md", "/p/one/c.md"]);
  });

  it("replaces the tabs, grouping open files by folder", async () => {
    await open3("shown");
    expect(sidebarHidden()).toBe(false);
    expect(tabs()).toEqual([]);
    expect(groups()).toEqual([
      { folder: "one", files: ["/p/one/a.md", "/p/one/c.md"] },
      { folder: "two", files: ["/p/two/b.md"] },
    ]);
    expect(activeFile()).toBe("/p/one/c.md");
  });

  it("switches files on click and closes from the ×", async () => {
    await open3("shown");
    document.querySelector<HTMLElement>('#sidebar .sb-file[data-id="/p/two/b.md"] .label')!.click();
    await flush();
    expect(activeFile()).toBe("/p/two/b.md");
    document.querySelector<HTMLElement>('#sidebar .sb-file[data-id="/p/two/b.md"] .close')!.click();
    await flush();
    expect(groups()).toEqual([{ folder: "one", files: ["/p/one/a.md", "/p/one/c.md"] }]);
  });

  it("collapses a folder from its header", async () => {
    await open3("shown");
    document.querySelector<HTMLElement>('#sidebar .sb-folder[data-dir="/p/one"]')!.click();
    await flush();
    expect(groups()[0]).toEqual({ folder: "one", files: [] });
    expect(document.querySelector('#sidebar .sb-folder[data-dir="/p/one"]')!.classList.contains("has-active")).toBe(true);
  });

  it("shows a collapsed folder's hidden rows' markers on its header", async () => {
    await open3("shown");
    await selectSidebar("/p/two/b.md");
    document.querySelector<HTMLElement>('#sidebar .sb-folder[data-dir="/p/one"]')!.click();
    await flush();
    const head = () => document.querySelector<HTMLElement>('#sidebar .sb-folder[data-dir="/p/one"]')!;
    expect(head().querySelector(".change-dot")).toBeNull();
    await diskChange("/p/one/a.md", "# A changed");
    expect(groups()[0].files).toEqual([]);
    expect(head().querySelector(".change-dot")).not.toBeNull();
  });

  it("expands a collapsed folder when one of its files becomes active", async () => {
    await open3("shown");
    await selectSidebar("/p/two/b.md");
    document.querySelector<HTMLElement>('#sidebar .sb-folder[data-dir="/p/one"]')!.click();
    await flush();
    expect(groups()[0].files).toEqual([]);
    await emit("open-file", "/p/one/a.md");
    expect(activeFile()).toBe("/p/one/a.md");
    expect(groups()[0].files).toEqual(["/p/one/a.md", "/p/one/c.md"]);
  });

  it("marks a file dirty while typing", async () => {
    await open3("shown");
    const view = await editorView();
    view.dispatch({ changes: { from: 0, insert: "x" } });
    await flush();
    expect(document.querySelector('#sidebar .sb-file.dirty[data-id="/p/one/c.md"]')).not.toBeNull();
  });

  it("hides the titlebar and carries the doc's actions in the sidebar", async () => {
    await open3("shown");
    expect(document.body.classList.contains("sidebar-mode")).toBe(true);
    await diskChange("/p/one/c.md", "# C changed");
    expect(document.querySelector("#sidebar .sb-actions .review-btn")).not.toBeNull();
    expect(document.getElementById("titlebar-actions")!.childElementCount).toBe(0);
    expect(document.querySelector("#sidebar .sb-drag[data-tauri-drag-region]")).not.toBeNull();
  });

  it("brings the titlebar back when the last file closes", async () => {
    await open3("shown");
    for (const id of ["/p/one/a.md", "/p/two/b.md", "/p/one/c.md"]) {
      document.querySelector<HTMLElement>(`#sidebar .sb-file[data-id="${id}"] .close`)!.click();
      await flush();
    }
    expect(sidebarHidden()).toBe(true);
    expect(document.body.classList.contains("sidebar-mode")).toBe(false);
  });

  it("swaps between tabs and sidebar from the View menu and remembers the choice", async () => {
    await open3(null);
    await emit("toggle-sidebar");
    expect(sidebarHidden()).toBe(false);
    expect(tabs()).toEqual([]);
    expect(localStorage.getItem("glance.sidebar")).toBe("shown");
    await diskChange("/p/one/c.md", "# C changed");
    expect(document.querySelector("#sidebar .sb-actions .review-btn")).not.toBeNull();
    await emit("toggle-sidebar");
    expect(sidebarHidden()).toBe(true);
    expect(document.querySelector("#titlebar-actions .review-btn")).not.toBeNull();
    expect(document.querySelector("#sidebar .review-btn")).toBeNull();
    expect(tabs()).toEqual(["/p/one/a.md", "/p/two/b.md", "/p/one/c.md"]);
    expect(activeTab()).toBe("/p/one/c.md");
    expect(localStorage.getItem("glance.sidebar")).toBe("hidden");
  });
});
