// @vitest-environment jsdom
// Drives the real app.ts start() against a fake Tauri backend (./ipc mocked).
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Annotation } from "./annotations";

type Handler = (payload: any) => any;
const env = {
  fs: new Map<string, string>(),
  handlers: new Map<string, Handler>(),
  launch: [] as string[],
  writes: [] as Array<[string, string]>,
  writeGate: null as null | Promise<void>,
  // Files holding bytes the backend can't read, which it won't replace unasked.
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
  wake: "unowned" as string,
  wakeAsked: [] as string[],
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
  env.wake = "unowned";
  env.wakeAsked = [];
  env.version = "0.0.0-test";
}

const on = (name: string) => async (cb: Handler) => { env.handlers.set(name, cb); return () => {}; };
const storeOp = async () => { if (env.storeError) throw env.storeError; };

vi.mock("./ipc", () => ({
  appVersion: async () => env.version,
  openExternal: async () => {}, openFileExternal: async () => {},
  localFileUrl: (p: string) => p, resolveWikilink: async () => null,
  setShowInFinderEnabled: async () => {}, setDocUnsaved: async (p: string, u: boolean) => { env.unsaved.set(p, u); }, releaseDocOwner: async (p: string) => { env.released.push(p); }, wakeStatus: async (p: string) => { env.wakeAsked.push(p); return env.wake; }, revealInFinder: async () => {},
  readFile: async (p: string) => {
    await env.readGates.get(p);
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
  updateStoredAnnotation: storeOp, addStoredReply: storeOp,
  resolveAnchors: async () => [],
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
