export type AnchorKind = "exact" | "quote-only" | "drifted" | "orphaned";
export type AnnotationStatus = "open" | "resolved" | "orphaned";

export interface LineHint {
  start: number;
  end: number;
}

export interface Annotation {
  id: string;
  // Stable per-document number assigned by the store on add; 0 while the
  // server add is still in flight.
  number: number;
  quote: string;
  prefix: string;
  suffix: string;
  lineHint: LineHint;
  note: string;
  status: AnnotationStatus;
  author: "user" | "claude";
  createdAt: string;
  // Who resolved it and when; both absent while open.
  resolvedBy?: "user" | "claude";
  resolvedAt?: string;
  // Thread under the note: Claude's resolution notes and questions, the
  // user's answers. Stores written before replies existed omit the key.
  replies?: Reply[];
  // Claude's cards that ask or warn. A decision's `options` list the
  // recommended one first; the user answers with a reply.
  // A "change" says why Claude changed the quoted text.
  kind?: "decision" | "risk" | "change";
  options?: string[];
  // "plan" on a card read from a plan's own text.
  source?: string;
  // On a "change": id of the comment that asked for it.
  answers?: string;
}

/** Claude's reason for a change, which asks nothing of anyone. Once the user
 *  answers it, it is a comment like any other. */
export function isUnansweredReason(a: Annotation): boolean {
  return a.kind === "change" && !(a.replies ?? []).some((r) => r.author === "user");
}

/** Who the thread is waiting to hear from is the other one. */
export function lastAuthor(a: Annotation): "user" | "claude" {
  const replies = a.replies ?? [];
  return replies.length ? replies[replies.length - 1].author : a.author;
}

/** The option the user last picked, or null: unanswered, or answered in words. */
export function pickedOption(a: Annotation): string | null {
  const mine = (a.replies ?? []).filter((r) => r.author === "user");
  const last = mine.length ? mine[mine.length - 1].text : null;
  return last != null && (a.options ?? []).includes(last) ? last : null;
}

/** An open decision waiting on the user. A pick stands when Claude replies; after
 *  words, which may have been a question, it is the user's turn again. */
export function isUndecided(a: Annotation): boolean {
  return a.kind === "decision" && a.status === "open" && lastAuthor(a) === "claude" && pickedOption(a) == null;
}

export interface Reply {
  author: "user" | "claude";
  text: string;
  createdAt: string;
}

export type AnnotationPatch = Partial<
  Pick<Annotation, "note" | "status" | "resolvedBy" | "resolvedAt" | "quote" | "prefix" | "suffix" | "lineHint">
>;

export interface AnnotationStore {
  docPath: string;
  annotations: Annotation[];
}

export interface Resolution {
  id: string;
  startLine: number | null;
  endLine: number | null;
  anchor: AnchorKind;
}

export function genId(): string {
  return Math.random().toString(36).slice(2, 10);
}

export function addAnnotation(list: Annotation[], a: Annotation): Annotation[] {
  return [...list, a];
}

export function resolveAnnotation(list: Annotation[], id: string): Annotation[] {
  return list.map((a) => (a.id === id ? { ...a, status: "resolved" } : a));
}

export function removeAnnotation(list: Annotation[], id: string): Annotation[] {
  return list.filter((a) => a.id !== id);
}

/** Merge `patch` into the annotation with `id`. A key set to `undefined`
 *  clears that field (how a reopen drops resolvedBy/resolvedAt). */
export function patchAnnotation(list: Annotation[], id: string, patch: AnnotationPatch): Annotation[] {
  return list.map((a) => (a.id === id ? { ...a, ...patch } : a));
}

/** Append `reply` to the thread of the annotation with `id`. */
export function appendReply(list: Annotation[], id: string, reply: Reply): Annotation[] {
  // The user answering a resolved comment reopens it, as the store does.
  const reopen = reply.author === "user" ? { status: "open" as const, resolvedBy: undefined, resolvedAt: undefined } : {};
  return list.map((a) => (a.id === id ? { ...a, ...reopen, replies: [...(a.replies ?? []), reply] } : a));
}
