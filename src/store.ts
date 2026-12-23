import { Doc, ViewMode, createDoc, detectEol } from "./document";
import type { Annotation, Resolution } from "./annotations";

export interface State {
  docs: Doc[];
  activeId: string | null;
}

export function emptyState(): State {
  return { docs: [], activeId: null };
}

export function getActive(s: State): Doc | null {
  return s.docs.find((d) => d.id === s.activeId) ?? null;
}

// Whether "Show in Finder" has anything to reveal: a focused tab whose file
// still exists. Drives the menu item's enabled state.
export function canRevealActive(s: State): boolean {
  const d = getActive(s);
  return d !== null && d.existsOnDisk;
}

function mapDoc(s: State, id: string, fn: (d: Doc) => Doc): State {
  return { ...s, docs: s.docs.map((d) => (d.id === id ? fn(d) : d)) };
}

export function openDoc(s: State, absPath: string, diskContent: string): State {
  const existing = s.docs.find((d) => d.absPath === absPath);
  if (existing) return { ...s, activeId: existing.id };
  const doc = createDoc(absPath, diskContent);
  return { docs: [...s.docs, doc], activeId: doc.id };
}

export function closeDoc(s: State, id: string): State {
  const idx = s.docs.findIndex((d) => d.id === id);
  if (idx === -1) return s;
  const docs = s.docs.filter((d) => d.id !== id);
  let activeId = s.activeId;
  if (activeId === id) {
    activeId = docs.length ? docs[Math.min(idx, docs.length - 1)].id : null;
  }
  return { docs, activeId };
}

export function setActive(s: State, id: string): State {
  return s.docs.some((d) => d.id === id) ? { ...s, activeId: id } : s;
}

export function updateEditorContent(s: State, id: string, content: string): State {
  return mapDoc(s, id, (d) => ({ ...d, editorContent: content }));
}

export function toggleViewMode(s: State, id: string): State {
  const next: Record<ViewMode, ViewMode> = { rendered: "source", source: "rendered" };
  return mapDoc(s, id, (d) => ({ ...d, viewMode: next[d.viewMode] }));
}

// `written` is the exact text the save sent to disk, not the editor's text now:
// anything typed while the write was in flight stays dirty.
export function markSaved(s: State, id: string, written: string): State {
  // Saving your own edits counts as having reviewed them: advance the
  // reviewed baseline too, so a save never leaves a tab dot / highlight for
  // changes the user just made themselves.
  return mapDoc(s, id, (d) => ({
    ...d,
    diskContent: written,
    reviewedContent: written,
    existsOnDisk: true,
  }));
}

// Record what is on disk now without touching the editor (the user chose to
// keep their edits over an outside change).
export function setDiskContent(s: State, id: string, diskContent: string): State {
  return mapDoc(s, id, (d) => ({ ...d, diskContent, existsOnDisk: true }));
}

// Put recovered unsaved text back in the editor. The doc is dirty again; what
// disk holds is untouched until the user saves.
export function restoreEdits(s: State, id: string, text: string): State {
  return mapDoc(s, id, (d) => ({ ...d, editorContent: text, eol: detectEol(text) }));
}

export function markReviewed(s: State, id: string): State {
  return mapDoc(s, id, (d) => ({ ...d, reviewedContent: d.diskContent }));
}

export function setReviewedBaseline(s: State, id: string, content: string): State {
  return mapDoc(s, id, (d) => ({ ...d, reviewedContent: content }));
}

export function markRemoved(s: State, absPath: string): State {
  return { ...s, docs: s.docs.map((d) => d.absPath === absPath ? { ...d, existsOnDisk: false, unreadable: false } : d) };
}

// Unreadable means the file is there, so it also ends a "deleted" state.
export function setUnreadable(s: State, id: string, unreadable: boolean): State {
  return mapDoc(s, id, (d) => ({ ...d, unreadable, existsOnDisk: unreadable || d.existsOnDisk }));
}

export function applyDiskChange(s: State, id: string, diskContent: string): State {
  return mapDoc(s, id, (d) => ({
    ...d,
    diskContent,
    editorContent: diskContent,
    existsOnDisk: true,
    eol: detectEol(diskContent),
  }));
}

export function setDocAnnotations(s: State, id: string, annotations: Annotation[]): State {
  return mapDoc(s, id, (d) => ({ ...d, annotations }));
}

export function setDocResolutions(s: State, id: string, resolutions: Record<string, Resolution>): State {
  return mapDoc(s, id, (d) => ({ ...d, resolutions }));
}

export function setDocActivity(s: State, id: string, ids: string[]): State {
  return mapDoc(s, id, (d) => ({ ...d, claudeActivity: ids }));
}

export function clearDocActivity(s: State, id: string): State {
  return mapDoc(s, id, (d) => (d.claudeActivity.length ? { ...d, claudeActivity: [] } : d));
}
