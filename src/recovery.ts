import type { Doc } from "./document";

/** A recovery copy as the backend stores it. */
export interface Recovery {
  docPath: string;
  text: string;
  /** What the file held when the copy was made. */
  base: string;
  savedAt: string;
}

export type RecoveryPlan = "none" | "restore" | "conflict" | "missing";

/** What to do with a copy, given the file's text now (null: no file). */
export function planRecovery(copy: Recovery, disk: string | null): RecoveryPlan {
  if (disk === null) return "missing";
  if (copy.text === disk) return "none";
  return copy.base === disk ? "restore" : "conflict";
}

export interface OpenFailure {
  path: string;
  error: string;
}

/** The one launch notice for files that wouldn't open. `kept` have a recovery
 *  copy. Null when there's nothing to say. */
export function launchNotice(failed: OpenFailure[], kept: OpenFailure[]): string | null {
  const name = (f: OpenFailure) => `${f.path} (${f.error})`;
  const parts = failed
    .filter((f) => !kept.some((k) => k.path === f.path))
    .map((f) => `Couldn't open ${f.path}: ${f.error}.`);
  if (kept.length === 1) {
    parts.push(`Glance kept unsaved changes to a file it can't read now: ${name(kept[0])}. It will offer them once the file opens again.`);
  } else if (kept.length) {
    parts.push(`Glance kept unsaved changes to files it can't read now: ${kept.map(name).join(", ")}. It will offer them once the files open again.`);
  }
  return parts.length ? parts.join(" ") : null;
}

export interface RecoveryStore {
  write(path: string, text: string, base: string): Promise<void>;
  clear(path: string): Promise<void>;
}

type Copy = Pick<Recovery, "text" | "base">;
type DocText = Pick<Doc, "absPath" | "editorContent" | "diskContent">;

interface Entry {
  want: Copy | null;
  stored: Copy | null;
  held: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  /** When the oldest edit still waiting for the timer was made. */
  since: number;
  running: Promise<void> | null;
}

const same = (a: Copy | null, b: Copy | null) =>
  a === b || (!!a && !!b && a.text === b.text && a.base === b.base);

/**
 * Keeps each dirty doc's copy in step with its unsaved text: written once typing
 * pauses for `quietMs` (or every `maxMs` while it doesn't), cleared as soon as
 * the doc is clean or closed. One store call runs per doc at a time, so a late
 * write can't bring back a copy that was just cleared.
 */
export function createRecoveryKeeper(
  store: RecoveryStore,
  opts: { quietMs?: number; maxMs?: number; onError?: (path: string, err: unknown) => void } = {},
) {
  const { quietMs = 400, maxMs = 2000, onError } = opts;
  const entries = new Map<string, Entry>();
  let stopped = false;

  function entry(path: string): Entry {
    let e = entries.get(path);
    if (!e) {
      e = { want: null, stored: null, held: false, timer: null, since: 0, running: null };
      entries.set(path, e);
    }
    return e;
  }

  function cancel(e: Entry): void {
    if (e.timer !== null) clearTimeout(e.timer);
    e.timer = null;
  }

  function flush(path: string, e: Entry): Promise<void> {
    cancel(e);
    if (e.running) return e.running;
    if (same(e.want, e.stored)) return Promise.resolve();
    e.running = (async () => {
      try {
        do {
          const next = e.want;
          if (next) await store.write(path, next.text, next.base);
          else await store.clear(path);
          e.stored = next;
        } while (e.timer === null && !same(e.want, e.stored));
      } catch (err) {
        onError?.(path, err); // the next sync tries again
      } finally {
        e.running = null;
      }
    })();
    return e.running;
  }

  function schedule(path: string, e: Entry): void {
    const now = Date.now();
    if (e.timer === null) e.since = now;
    cancel(e);
    const wait = Math.max(0, Math.min(quietMs, e.since + maxMs - now));
    e.timer = setTimeout(() => { void flush(path, e); }, wait);
  }

  return {
    sync(docs: DocText[]): void {
      if (stopped) return;
      const open = new Set<string>();
      for (const doc of docs) {
        open.add(doc.absPath);
        const e = entry(doc.absPath);
        if (e.held) continue;
        const want = doc.editorContent !== doc.diskContent ? { text: doc.editorContent, base: doc.diskContent } : null;
        const changed = !same(e.want, want);
        const retry = e.timer === null && e.running === null && !same(want, e.stored);
        if (!changed && !retry) continue;
        e.want = want;
        if (want) schedule(doc.absPath, e);
        else void flush(doc.absPath, e);
      }
      for (const [path, e] of entries) {
        if (open.has(path) || e.held) continue;
        e.want = null;
        if (same(e.stored, null) && e.running === null) { cancel(e); entries.delete(path); }
        else void flush(path, e);
      }
    },
    /** Leave a copy found on disk alone until the user has decided on it. */
    hold(path: string, copy: Copy): void {
      const e = entry(path);
      cancel(e);
      e.held = true;
      e.want = e.stored = { text: copy.text, base: copy.base };
    },
    release(path: string): void {
      const e = entries.get(path);
      if (e) e.held = false;
    },
    isHeld: (path: string): boolean => entries.get(path)?.held ?? false,
    /** Resolves once no store call is running for the doc. */
    async settled(path: string): Promise<void> {
      await entries.get(path)?.running;
    },
    /** Glance is about to exit and every edit was saved or let go: clear every
     *  copy except those still waiting for an answer, and write no more. */
    async stop(): Promise<void> {
      stopped = true;
      await Promise.all(Array.from(entries, ([path, e]) => {
        if (e.held) return undefined;
        e.want = null;
        return flush(path, e);
      }));
    },
    /** The exit didn't happen. */
    resume(): void {
      stopped = false;
    },
  };
}
