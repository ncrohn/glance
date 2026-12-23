import { isUnansweredReason, lastAuthor, pickedOption, type AnchorKind, type Annotation, type Reply, type Resolution } from "./annotations";
import { locateQuote } from "./annotation-highlight";
import { toVisible } from "./markdown-visible";

export interface Marker {
  number: number;
  color: string;
}

// Six marker slots; number disambiguates when colors recycle. Each theme
// defines the actual colors as --anno-1..6 in styles.css (hue order is always
// amber, teal, violet, rose, green, blue), and palette.test.ts holds every
// theme to WCAG contrast targets.
export const MARKER_PALETTE = [
  "var(--anno-1)", // amber
  "var(--anno-2)", // teal
  "var(--anno-3)", // violet
  "var(--anno-4)", // rose
  "var(--anno-5)", // green
  "var(--anno-6)", // blue
];

// Color for a stored number: 1 → first slot, wrapping. 0 (server add still
// in flight) takes the first slot too.
export function markerColor(number: number): string {
  return MARKER_PALETTE[number > 0 ? (number - 1) % MARKER_PALETTE.length : 0];
}

// What a chip shows for a number; 0 is a placeholder until the store answers.
export function markerLabel(number: number): string {
  return number > 0 ? String(number) : "\u00b7";
}

// Per-annotation number + color for open, anchored annotations. The number is
// the one the store assigned at creation and never changes, so adding a
// comment above does not renumber the ones below. The rail and the
// highlights both consume this map.
export function assignMarkers(
  annotations: Annotation[],
  resolutions: Record<string, Resolution>,
): Map<string, Marker> {
  const map = new Map<string, Marker>();
  for (const a of annotations) {
    if (a.status !== "open" || isUnansweredReason(a) || resolutions[a.id]?.startLine == null) continue;
    map.set(a.id, { number: a.number, color: markerColor(a.number) });
  }
  return map;
}

// ids of open annotations whose resolved range intersects [blockStart, blockEnd].
export function annotationsForBlock(
  blockStart: number,
  blockEnd: number,
  annotations: Annotation[],
  resolutions: Record<string, Resolution>,
): string[] {
  const ids: string[] = [];
  for (const a of annotations) {
    if (a.status !== "open") continue;
    const r = resolutions[a.id];
    if (!r || r.startLine == null || r.endLine == null) continue;
    if (blockStart <= r.endLine && r.startLine <= blockEnd) ids.push(a.id);
  }
  return ids;
}

export interface Grouped {
  open: Annotation[];
  reasons: Annotation[];
  resolved: Annotation[];
  orphaned: Annotation[];
}

function byCreatedThenId(x: Annotation, y: Annotation): number {
  if (x.createdAt !== y.createdAt) return x.createdAt < y.createdAt ? -1 : 1;
  if (x.id !== y.id) return x.id < y.id ? -1 : 1;
  return 0;
}

/** Bucket annotations for the rail. An open annotation whose current
 *  resolution is "orphaned" is shown in the orphaned group. Open is in
 *  document order (unresolved lines last); orphaned is newest first;
 *  resolved is most recently resolved first (createdAt when resolvedAt is
 *  missing, as on stores written before it existed). Reasons for changes are
 *  in document order, and drop out once the text they explain is gone, unless
 *  the user is `replying` to one. */
export function groupAnnotations(
  list: Annotation[],
  resolutions: Record<string, Resolution>,
  replying: { has(id: string): boolean } = new Set<string>(),
): Grouped {
  const g: Grouped = { open: [], reasons: [], resolved: [], orphaned: [] };
  for (const a of list) {
    if (a.status === "resolved") { g.resolved.push(a); continue; }
    if (isUnansweredReason(a)) {
      const anchor = resolutions[a.id]?.anchor;
      if ((anchor !== "drifted" && anchor !== "orphaned") || replying.has(a.id)) g.reasons.push(a);
      continue;
    }
    if (resolutions[a.id]?.anchor === "orphaned" || a.status === "orphaned") {
      g.orphaned.push(a);
      continue;
    }
    g.open.push(a);
  }
  const inDocOrder = (x: Annotation, y: Annotation) => {
    const lx = resolutions[x.id]?.startLine ?? null;
    const ly = resolutions[y.id]?.startLine ?? null;
    if (lx == null && ly != null) return 1;
    if (lx != null && ly == null) return -1;
    if (lx != null && ly != null && lx !== ly) return lx - ly;
    return byCreatedThenId(x, y);
  };
  g.open.sort(inDocOrder);
  g.reasons.sort(inDocOrder);
  const newestFirst = (x: Annotation, y: Annotation) => -byCreatedThenId(x, y);
  g.orphaned.sort(newestFirst);
  g.resolved.sort((x, y) => {
    const rx = x.resolvedAt ?? x.createdAt;
    const ry = y.resolvedAt ?? y.createdAt;
    if (rx !== ry) return rx < ry ? 1 : -1;
    return newestFirst(x, y);
  });
  return g;
}

export interface Prompt { label: string; text: string }

/** What the user said that led to a change: their comment, or their answer on a
 *  card of Claude's. Null when Claude made it unasked, or the comment is gone. */
export function promptFor(a: Annotation, list: Annotation[]): Prompt | null {
  const asked = a.answers ? list.find((x) => x.id === a.answers) : undefined;
  if (!asked) return null;
  const picked = pickedOption(asked);
  if (picked != null) return { label: `Your pick on ${asked.number}`, text: picked };
  const reply = (asked.replies ?? []).filter((r) => r.author === "user").pop();
  if (reply) return { label: `Your reply on ${asked.number}`, text: reply.text };
  return asked.author === "user" ? { label: `Your comment ${asked.number}`, text: asked.note } : null;
}

export type RailPref = "open" | "collapsed";

/** Parse the persisted rail preference; anything unrecognised is "open". */
export function parseRailPref(raw: string | null): RailPref {
  return raw === "collapsed" ? "collapsed" : "open";
}

export interface CardModel {
  number: number | null;
  color: string | null;
  line: string;
  anchor: AnchorKind | "none";
  author: Annotation["author"];
  tag: string | null;
  kind: Annotation["kind"] | null;
  options: { text: string; recommended: boolean; picked: boolean }[];
  note: string;
  quote: string;
  replies: Reply[];
  done: boolean;
}

const QUOTE_MAX = 80;

/** Everything a rail card displays, derived from the annotation, its current
 *  resolution, and its marker (if any). Pure; `renderRail` builds DOM from it. */
export function cardModel(
  a: Annotation,
  res: Resolution | undefined,
  marker: Marker | undefined,
): CardModel {
  const anchor: AnchorKind | "none" = res?.anchor ?? "none";
  const done = a.status === "resolved";
  const orphaned = anchor === "orphaned" || a.status === "orphaned";
  const tag = done ? null : anchor === "drifted" ? "moved" : orphaned ? "not found" : null;
  const picked = pickedOption(a);
  const all = a.replies ?? [];
  // A pick shows as the pressed option, so its reply would only repeat it.
  const replies = picked != null && all[all.length - 1].text === picked && lastAuthor(a) === "user" ? all.slice(0, -1) : all;
  const collapsed = a.quote.replace(/\s+/g, " ").trim();
  const quote = collapsed.length > QUOTE_MAX ? collapsed.slice(0, QUOTE_MAX).trimEnd() + "…" : collapsed;
  return {
    number: done ? null : marker?.number ?? null,
    color: marker?.color ?? null,
    line: res?.startLine != null ? `L${res.startLine}` : "—",
    anchor,
    author: a.author,
    tag,
    kind: a.kind ?? null,
    options: (a.options ?? []).map((text, i) => ({ text, recommended: i === 0, picked: text === picked })),
    note: a.note,
    quote,
    replies,
    done,
  };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

export interface RailHandlers {
  onScrollTo: (a: Annotation) => void;
  onResolve: (a: Annotation) => void;
  onReopen: (a: Annotation) => void;
  onEdit: (a: Annotation) => void;
  onReanchor: (a: Annotation) => void;
  onReply: (a: Annotation, text: string) => void;
  onRemove: (a: Annotation) => void;
  onClearResolved: (ids: string[]) => void;
}

export interface RailOpts {
  pref: RailPref;
  resolvedOpen: boolean;
  onTogglePref: () => void;
  onToggleResolved: () => void;
  /** The rail opened the Resolved section itself, to keep a reply being typed in view. */
  onRevealResolved: () => void;
  /** Decisions whose options can't be picked now: Claude isn't waiting for an answer. */
  closedCards?: ReadonlySet<string>;
}

// Annotation id → the text in its open reply box. Every render rebuilds the
// rail, so an open box is put back from here until it is sent or cancelled.
const replyDrafts = new Map<string, string>();

/** Whether the user has a reply box open on this annotation. */
export function hasReplyDraft(id: string): boolean {
  return replyDrafts.has(id);
}

/** Render the annotations rail into `host`. */
export function renderRail(
  host: HTMLElement,
  list: Annotation[],
  resolutions: Record<string, Resolution>,
  markers: Map<string, Marker>,
  handlers: RailHandlers,
  opts: RailOpts,
): void {
  const typing = host.contains(document.activeElement)
    ? document.activeElement?.closest<HTMLTextAreaElement>(".note-reply-box textarea") ?? null
    : null;
  const typingIn = typing && {
    id: typing.closest<HTMLElement>(".note-card")?.dataset.annotationId,
    start: typing.selectionStart,
    end: typing.selectionEnd,
    scrollTop: host.scrollTop,
  };
  const replyingTo = new Set(
    Array.from(host.querySelectorAll<HTMLElement>(".note-card:not(.resolved)"))
      .filter((c) => c.querySelector(".note-reply-box"))
      .map((c) => c.dataset.annotationId),
  );
  let typingCardShown = false;
  host.innerHTML = "";
  const g = groupAnnotations(list, resolutions, replyDrafts);
  if (!g.open.length && !g.reasons.length && !g.orphaned.length && !g.resolved.length) { host.classList.add("empty"); return; }
  host.classList.remove("empty");

  const collapsed = opts.pref === "collapsed";
  host.classList.toggle("collapsed", collapsed);

  const bar = el("div", "rail-bar");
  if (!collapsed) bar.appendChild(el("span", "rail-title", "Comments"));
  const counts = [
    g.open.length || !g.reasons.length ? `${g.open.length} open` : null,
    g.reasons.length ? `${g.reasons.length} ${g.reasons.length === 1 ? "reason" : "reasons"}` : null,
  ];
  bar.appendChild(el("span", "rail-count", counts.filter(Boolean).join(" · ")));
  if (!collapsed) bar.appendChild(el("span", "note-spacer"));
  const toggle = el("button", "rail-collapse", collapsed ? "›" : "‹");
  toggle.title = collapsed ? "Show comments" : "Hide comments";
  toggle.onclick = (ev) => { ev.stopPropagation(); opts.onTogglePref(); };
  bar.appendChild(toggle);
  host.appendChild(bar);
  if (collapsed) return;

  // A null title means the caller already rendered the header (Resolved).
  const section = (title: string | null, items: Annotation[], cls: string) => {
    if (!items.length) return;
    if (title) host.appendChild(el("div", "rail-head", `${title} (${items.length})`));
    for (const a of items) {
      const m = cardModel(a, resolutions[a.id], markers.get(a.id));
      const card = el("div", `note-card ${cls}`);
      if (m.anchor === "drifted") card.classList.add("drifted");
      if (m.author === "claude") card.classList.add("by-claude");
      if (m.kind) card.classList.add(`kind-${m.kind}`);
      const reason = isUnansweredReason(a);
      if (reason) card.classList.add("reason");
      card.dataset.annotationId = a.id;
      if (m.color) card.style.setProperty("--anno-color", m.color);

      const head = el("div", "note-head");
      if (m.done) head.appendChild(el("span", "note-chip done", "✓"));
      else if (m.number != null) head.appendChild(el("span", "note-chip", markerLabel(m.number)));
      head.appendChild(el("span", "note-line", m.line));
      if (m.author === "claude" && !reason) head.appendChild(el("span", "note-tag", "Claude"));
      if (reason) {
        const what = el("span", "note-changed", toVisible(m.quote));
        what.title = a.quote;
        head.appendChild(what);
      }
      const reanchorable = m.anchor === "drifted" || m.anchor === "orphaned";
      if (m.tag) {
        const tag = el("span", "note-tag", m.tag);
        if (reanchorable) tag.title = "Select text in the document, then click ⌖ to re-anchor";
        head.appendChild(tag);
      }
      if (!reason) head.appendChild(el("span", "note-spacer"));
      const actions = el("div", "note-actions");
      const action = (glyph: string, title: string, run: () => void) => {
        const btn = el("button", "note-action", glyph);
        btn.title = title;
        // A mousedown in the rail would collapse the document selection before
        // the click runs; Re-anchor needs that selection alive.
        btn.onmousedown = (ev) => { ev.preventDefault(); };
        btn.onclick = (ev) => { ev.stopPropagation(); run(); };
        actions.appendChild(btn);
      };
      // Replies sit between the note and the quote; the reply box, when open,
      // goes under them. Both stop mouse events so the card's scroll-to
      // does not fire while the user is reading or typing.
      const replies = el("div", "note-replies");
      for (const r of m.replies) {
        const row = el("div", "note-reply");
        row.appendChild(el("span", "note-reply-author", r.author === "claude" ? "Claude" : "You"));
        row.appendChild(el("span", "note-reply-text", r.text));
        replies.appendChild(row);
      }
      const openReplyBox = (): HTMLTextAreaElement => {
        const open = replies.querySelector<HTMLTextAreaElement>(".note-reply-box textarea");
        if (open) return open;
        const box = el("div", "note-reply-box");
        const input = el("textarea");
        input.rows = 1;
        input.placeholder = "Reply…";
        input.value = replyDrafts.get(a.id) ?? "";
        replyDrafts.set(a.id, input.value);
        const close = () => { replyDrafts.delete(a.id); box.remove(); };
        const send = () => {
          const text = input.value.trim();
          if (!text) return;
          close(); // first: onReply re-renders, which would reopen the box
          handlers.onReply(a, text);
        };
        input.onkeydown = (ev) => {
          if (ev.key === "Escape") { ev.preventDefault(); close(); }
          else if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); send(); }
        };
        const grow = () => {
          input.style.height = "auto";
          input.style.height = `${input.scrollHeight}px`;
        };
        input.oninput = () => { replyDrafts.set(a.id, input.value); grow(); };
        const foot = el("div", "note-reply-foot");
        foot.appendChild(el("span", "note-reply-keys", "⌘↩ send · esc cancel"));
        const sendBtn = el("button", "note-reply-send", "Send");
        sendBtn.onclick = send;
        foot.appendChild(sendBtn);
        box.onmousedown = (ev) => ev.stopPropagation();
        box.onclick = (ev) => ev.stopPropagation();
        box.append(input, foot);
        replies.appendChild(box);
        if (input.value) grow();
        return input;
      };
      if (m.done) {
        action("↺", "Reopen", () => handlers.onReopen(a));
      } else {
        if (reanchorable) action("⌖", "Re-anchor to selection", () => handlers.onReanchor(a));
        action("✓", reason ? "Dismiss" : "Resolve", () => handlers.onResolve(a));
        if (!reason) action("✎", "Edit", () => handlers.onEdit(a));
        action("↩", "Reply", () => openReplyBox().focus());
        if (!reason) action("×", "Delete", () => handlers.onRemove(a));
      }
      head.appendChild(actions);
      card.appendChild(head);

      const noteEl = el("div", "note-text", m.kind ? toVisible(m.note) : m.note);
      card.appendChild(noteEl);
      const prompt = promptFor(a, list);
      if (prompt) {
        const row = el("div", "note-prompt");
        row.append(el("span", "note-prompt-label", prompt.label), el("span", "note-prompt-text", prompt.text));
        row.title = prompt.text;
        card.appendChild(row);
      }
      if (m.kind === "decision" && m.options.length) {
        const options = el("div", "note-options");
        options.setAttribute("role", "group");
        options.setAttribute("aria-label", m.note);
        for (const o of m.options) {
          const btn = el("button", "note-option", toVisible(o.text));
          btn.setAttribute("aria-pressed", String(o.picked));
          if (o.recommended) btn.appendChild(el("span", "note-option-hint", "Recommended"));
          btn.disabled = m.done || !!opts.closedCards?.has(a.id);
          if (btn.disabled && !m.done) btn.title = "Claude isn't waiting for an answer on this plan";
          btn.onclick = (ev) => { ev.stopPropagation(); if (!o.picked) handlers.onReply(a, o.text); };
          options.appendChild(btn);
        }
        card.appendChild(options);
      }
      const drafting = replyDrafts.has(a.id);
      if (m.replies.length || !m.done || drafting) card.appendChild(replies);
      if (m.quote && a.quote !== a.note && !reason) card.appendChild(el("div", "note-quote", m.quote));
      card.onclick = () => handlers.onScrollTo(a);
      host.appendChild(card);
      if (drafting) {
        const input = openReplyBox();
        if (typingIn?.id === a.id) {
          typingCardShown = true;
          input.focus({ preventScroll: true });
          input.setSelectionRange(typingIn.start, typingIn.end);
        }
      }

      // Clamp is CSS; only offer "more" when it actually cut something off.
      if (noteEl.scrollHeight > noteEl.clientHeight + 1) {
        const more = el("button", "note-more", "more");
        more.onclick = (ev) => {
          ev.stopPropagation();
          const expanded = noteEl.classList.toggle("expanded");
          more.textContent = expanded ? "less" : "more";
        };
        noteEl.insertAdjacentElement("afterend", more);
      }
    }
  };

  // Pinned so a skim of a long document still meets them first.
  section("Decisions", g.open.filter((a) => a.kind === "decision"), "open");
  section("Risks", g.open.filter((a) => a.kind === "risk"), "open");
  section("Open", g.open.filter((a) => !a.kind || a.kind === "change"), "open");
  section("Why it changed", g.reasons, "open");
  section("Orphaned", g.orphaned, "orphaned");

  if (g.resolved.length) {
    // A comment resolved while its reply was being typed stays in view.
    const reveal = !opts.resolvedOpen && g.resolved.some((a) => replyingTo.has(a.id));
    if (reveal) opts.onRevealResolved();
    const resolvedOpen = opts.resolvedOpen || reveal;
    const row = el("div", "rail-head rail-toggle");
    row.appendChild(el("span", "rail-glyph", resolvedOpen ? "▾" : "▸"));
    row.appendChild(el("span", undefined, `Resolved (${g.resolved.length})`));
    row.appendChild(el("span", "note-spacer"));
    const clear = el("button", "rail-clear", "Clear");
    clear.onclick = (ev) => {
      ev.stopPropagation();
      handlers.onClearResolved(g.resolved.map((a) => a.id));
    };
    row.appendChild(clear);
    row.onclick = () => opts.onToggleResolved();
    host.appendChild(row);
    if (resolvedOpen) section(null, g.resolved, "resolved");
  }
  if (typingIn && typingCardShown) host.scrollTop = typingIn.scrollTop;
}

/** Highlight the exact quoted text of each open annotation (a tinted <mark>),
 *  and place a numbered gutter marker in the left margin aligned to it. When the
 *  quote can't be located in the rendered text (multi-block span, or a formatted
 *  quote that doesn't match), fall back to a gutter marker only, aligned to the
 *  block. Purely a render pass over a freshly-rendered view. */
export function applyHighlights(
  renderedEl: HTMLElement,
  annotations: Annotation[],
  resolutions: Record<string, Resolution>,
  markers: Map<string, Marker>,
  onActivate?: (id: string) => void,
): void {
  clearHighlights(renderedEl);

  // Order by marker number so gutter stacking is stable top-to-bottom.
  const ordered = [...markers.keys()].sort(
    (a, b) => markers.get(a)!.number - markers.get(b)!.number,
  );
  const placed: PlacedMarker[] = [];

  for (const id of ordered) {
    const a = annotations.find((x) => x.id === id);
    const r = resolutions[id];
    if (!a || !r || r.startLine == null) continue;
    const marker = markers.get(id)!;

    const block = blockAtLine(renderedEl, r.startLine);
    if (!block) continue;

    const marks = highlightQuoteIn(block, a, marker.color);
    for (const mark of marks) {
      // A drag-selection that ends on a highlight is not a click.
      mark.onclick = (e) => {
        if (window.getSelection()?.isCollapsed) {
          e.stopPropagation();
          onActivate?.(id);
        }
      };
    }
    placeGutterMarker(renderedEl, marks[0] ?? block, marker, id, r.anchor, a.author, placed, onActivate);
  }
  layoutGutterLanes(renderedEl, placed);
  // Reasons get a gutter mark only: the change itself is already tinted.
  const taken = placed.map((p) => p.top);
  for (const a of groupAnnotations(annotations, resolutions).reasons) {
    const r = resolutions[a.id];
    const block = r?.startLine != null ? blockAtLine(renderedEl, r.startLine) : null;
    if (!block) continue;
    const chip = gutterChip("why", "var(--accent)", a.id, onActivate);
    chip.classList.add("reason");
    chip.title = a.note;
    renderedEl.appendChild(chip);
    markerAnchors.set(chip, block);
    placeReasonChip(chip, topWithin(renderedEl, block), taken);
  }
}

// Undo a previous pass (defensive — the view is normally re-rendered fresh).
function clearHighlights(renderedEl: HTMLElement): void {
  renderedEl.querySelectorAll("mark.anno-highlight").forEach((m) => {
    m.replaceWith(document.createTextNode(m.textContent ?? ""));
  });
  renderedEl.normalize();
  renderedEl.querySelectorAll(".anno-gutter-marker").forEach((m) => m.remove());
}

/** The innermost [data-sourceline] block whose source range covers `line`. */
export function blockAtLine(renderedEl: HTMLElement, line: number): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestSpan = Infinity;
  renderedEl.querySelectorAll<HTMLElement>("[data-sourceline]").forEach((el) => {
    const s = parseInt(el.dataset.sourceline ?? "0", 10);
    const e = parseInt(el.dataset.sourcelineEnd ?? el.dataset.sourceline ?? "0", 10);
    if (s <= line && line <= e && e - s < bestSpan) {
      best = el;
      bestSpan = e - s;
    }
  });
  return best;
}

// Wrap the annotation's quote text inside `block` in <mark> spans. Returns the
// created marks (empty when the quote couldn't be located).
function highlightQuoteIn(
  block: HTMLElement,
  a: Annotation,
  color: string,
): HTMLElement[] {
  const nodes = textNodesIn(block);
  const text = nodes.map((n) => n.data).join("");
  const range = locateQuote(
    text,
    toVisible(a.quote),
    toVisible(a.prefix),
    toVisible(a.suffix),
  );
  if (!range || range.end <= range.start) return [];
  return wrapTextRange(nodes, range.start, range.end, a.id, color);
}

function textNodesIn(root: Node): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const out: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n as Text);
  return out;
}

// Wrap [qs, qe) — offsets into the concatenation of `nodes` — in per-text-node
// <mark> spans (a selection can cross inline elements like <strong>, so we can't
// surroundContents the whole range).
function wrapTextRange(
  nodes: Text[],
  qs: number,
  qe: number,
  id: string,
  color: string,
): HTMLElement[] {
  const targets: { node: Text; s: number; e: number }[] = [];
  let pos = 0;
  for (const node of nodes) {
    const len = node.data.length;
    if (pos + len > qs && pos < qe) {
      targets.push({ node, s: Math.max(qs, pos) - pos, e: Math.min(qe, pos + len) - pos });
    }
    pos += len;
  }
  const marks: HTMLElement[] = [];
  for (const { node, s, e } of targets) {
    let mid = node;
    if (e < mid.data.length) mid.splitText(e); // trim tail first so `s` stays valid
    if (s > 0) mid = mid.splitText(s);
    const mark = document.createElement("mark");
    mark.className = "anno-highlight";
    mark.dataset.annotationId = id;
    mark.style.setProperty("--anno-color", color);
    mid.parentNode!.insertBefore(mark, mid);
    mark.appendChild(mid);
    marks.push(mark);
  }
  return marks;
}

const GUTTER_LANE_X = 14; // px from the rendered view's left edge (inside padding)
const GUTTER_LANE_STEP = 20;
const GUTTER_EDGE_X = 2; // a crowded row may start this close to the edge
const GUTTER_MARKER_SIZE = 18;
const GUTTER_TEXT_GAP = 4; // keep clear of the text column
const SAME_ROW_PX = 16;

interface PlacedMarker { top: number; lane: number; chip: HTMLElement }

// Place a numbered marker in the left gutter, vertically aligned to `anchorEl`.
// Markers landing on the same row fan out into adjacent lanes so they don't
// overlap — the key to tracking multiple annotations near each other.
// `layoutGutterLanes` sets the horizontal position once every marker is placed.
function placeGutterMarker(
  renderedEl: HTMLElement,
  anchorEl: HTMLElement,
  marker: Marker,
  id: string,
  anchor: AnchorKind,
  author: Annotation["author"],
  placed: PlacedMarker[],
  onActivate?: (id: string) => void,
): void {
  const top = topWithin(renderedEl, anchorEl);
  const lane = laneFor(top, placed);

  const chip = gutterChip(markerLabel(marker.number), marker.color, id, onActivate);
  if (anchor === "drifted") chip.classList.add("drifted");
  if (author === "claude") chip.classList.add("by-claude");
  chip.style.top = `${top}px`;
  renderedEl.appendChild(chip);
  markerAnchors.set(chip, anchorEl);
  placed.push({ top, lane, chip });
}

function gutterChip(label: string, color: string, id: string, onActivate?: (id: string) => void): HTMLElement {
  const chip = el("span", "anno-gutter-marker", label);
  chip.dataset.annotationId = id;
  chip.style.setProperty("--anno-color", color);
  chip.onclick = (e) => { e.stopPropagation(); onActivate?.(id); };
  return chip;
}

const REASON_DROP = 11; // centers a chip on its block's first line
const REASON_STEP = 20;

// The gutter is too narrow for a "why" chip beside another marker, so it sits
// below any it would touch. `taken` holds the tops already in use.
function placeReasonChip(chip: HTMLElement, blockTop: number, taken: number[]): void {
  let top = blockTop + REASON_DROP;
  for (const t of [...taken].sort((a, b) => a - b)) if (Math.abs(t - top) < REASON_STEP) top = t + REASON_STEP;
  taken.push(top);
  chip.style.top = `${top}px`;
}

// Each marker's anchor, so `relayoutGutterMarkers` can re-measure without
// re-highlighting (which would replace text nodes and drop a selection).
const markerAnchors = new WeakMap<HTMLElement, HTMLElement>();

function topWithin(renderedEl: HTMLElement, anchorEl: HTMLElement): number {
  return anchorEl.getBoundingClientRect().top - renderedEl.getBoundingClientRect().top;
}

function laneFor(top: number, placed: PlacedMarker[]): number {
  let lane = 0;
  for (const p of placed) {
    if (Math.abs(p.top - top) < SAME_ROW_PX) lane = Math.max(lane, p.lane + 1);
  }
  return lane;
}

/** Re-place the gutter markers after the text re-wraps (reading width, window
 *  or rail resize, a late-loading image). Marker tops are pixel offsets
 *  measured at render, so they go stale whenever the layout moves. */
export function relayoutGutterMarkers(renderedEl: HTMLElement): void {
  const placed: PlacedMarker[] = [];
  renderedEl.querySelectorAll<HTMLElement>(".anno-gutter-marker:not(.reason)").forEach((chip) => {
    const anchorEl = markerAnchors.get(chip);
    if (!anchorEl?.isConnected) return;
    const top = topWithin(renderedEl, anchorEl);
    chip.style.top = `${top}px`;
    placed.push({ top, lane: laneFor(top, placed), chip });
  });
  layoutGutterLanes(renderedEl, placed);
  const taken = placed.map((p) => p.top);
  renderedEl.querySelectorAll<HTMLElement>(".anno-gutter-marker.reason").forEach((chip) => {
    const block = markerAnchors.get(chip);
    if (block?.isConnected) placeReasonChip(chip, topWithin(renderedEl, block), taken);
  });
}

/** Left offset of each lane on a row of `count` markers. Lanes start 14px in
 *  and sit 20px apart while they fit in the gutter. A crowded row starts
 *  further left, down to 2px, and then narrows the step so the last marker
 *  still ends `GUTTER_TEXT_GAP` short of the text, overlapping like stacked
 *  chips. */
export function gutterLaneLefts(count: number, gutterWidth: number): number[] {
  const lastLeft = Math.max(GUTTER_LANE_X, gutterWidth - GUTTER_TEXT_GAP - GUTTER_MARKER_SIZE);
  const span = (count - 1) * GUTTER_LANE_STEP;
  const first = GUTTER_LANE_X + span <= lastLeft
    ? GUTTER_LANE_X
    : Math.max(GUTTER_EDGE_X, Math.min(GUTTER_LANE_X, lastLeft - span));
  const step = count > 1 ? Math.min(GUTTER_LANE_STEP, (lastLeft - first) / (count - 1)) : 0;
  return Array.from({ length: count }, (_, lane) => first + lane * step);
}

/** How many lanes each marker's row uses. A row is a cluster of markers whose
 *  tops chain within `SAME_ROW_PX` of each other, so every marker in it is
 *  spaced with the same step. */
export function gutterRowLaneCounts(markers: { top: number; lane: number }[]): number[] {
  const order = markers.map((_, i) => i).sort((a, b) => markers[a].top - markers[b].top);
  const counts = new Array<number>(markers.length);
  let start = 0;
  for (let k = 1; k <= order.length; k++) {
    const gap = k < order.length ? markers[order[k]].top - markers[order[k - 1]].top : Infinity;
    if (gap < SAME_ROW_PX) continue;
    const row = order.slice(start, k);
    const lanes = 1 + Math.max(...row.map((i) => markers[i].lane));
    for (const i of row) counts[i] = lanes;
    start = k;
  }
  return counts;
}

function layoutGutterLanes(renderedEl: HTMLElement, placed: PlacedMarker[]): void {
  const gutterWidth = parseFloat(getComputedStyle(renderedEl).paddingLeft) || 0;
  const counts = gutterRowLaneCounts(placed);
  placed.forEach((p, i) => {
    p.chip.style.left = `${gutterLaneLefts(counts[i], gutterWidth)[p.lane]}px`;
  });
}

export interface Box { top: number; bottom: number; left: number; right: number }

/**
 * Where to put the floating Comment button for selection `sel` inside the
 * scroller `clip`. Prefers above the selection; flips below when there is no
 * room above. `left` is clamped so the button stays inside `clip`. Returns
 * null when the selection has scrolled entirely out of `clip`.
 */
export function fabPosition(
  sel: Box,
  clip: Box,
  size: { width: number; height: number },
  gap = 8,
): { top: number; left: number } | null {
  if (sel.bottom < clip.top || sel.top > clip.bottom) return null;
  const pad = 4;
  let top = sel.top - size.height - gap;
  if (top < clip.top + pad) top = sel.bottom + gap;
  const minLeft = clip.left + pad;
  const maxLeft = clip.right - size.width - pad;
  const left = Math.max(minLeft, Math.min(sel.left, maxLeft));
  return { top, left };
}

const FAB_FALLBACK_SIZE = { width: 96, height: 26 };

/** Show a floating "Comment" button whenever the user has text selected in the view. */
// A selection inside a block being edited is source text, not commentable.
function inBlockEditor(node: Node | null): boolean {
  const e = node instanceof Element ? node : node?.parentElement;
  return !!e?.closest(".block-editor");
}

export function mountSelectionToolbar(
  renderedEl: HTMLElement,
  onComment: () => void,
): { hide(): void; destroy(): void } {
  const btn = el("button", "comment-fab", "Comment");
  btn.appendChild(el("kbd", undefined, "\u2318\u21e7M"));
  btn.style.display = "none";
  document.body.appendChild(btn);
  btn.onmousedown = (e) => { e.preventDefault(); }; // keep selection alive
  const hide = () => { btn.style.display = "none"; };
  btn.onclick = () => { hide(); onComment(); };

  // The rendered view scrolls inside #content, not the window, so the button
  // (position: fixed) is placed in viewport coordinates and re-placed on scroll
  // so it tracks the selected text instead of sticking to the window. Hidden
  // when the selection is gone or has scrolled out of the scroller's viewport.
  const scroller = renderedEl.closest<HTMLElement>("#content");
  const measure = (): { width: number; height: number } => {
    if (btn.style.display !== "none") return { width: btn.offsetWidth, height: btn.offsetHeight };
    btn.style.visibility = "hidden";
    btn.style.display = "block";
    const size = { width: btn.offsetWidth, height: btn.offsetHeight };
    btn.style.display = "none";
    btn.style.visibility = "";
    return size.width > 0 && size.height > 0 ? size : FAB_FALLBACK_SIZE;
  };
  const place = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !renderedEl.contains(sel.anchorNode) || inBlockEditor(sel.anchorNode)) {
      hide();
      return;
    }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    const clip = scroller?.getBoundingClientRect() ?? {
      top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth,
    };
    const pos = fabPosition(rect, clip, measure());
    if (!pos) { hide(); return; }
    btn.style.display = "block";
    btn.style.top = `${pos.top}px`;
    btn.style.left = `${pos.left}px`;
  };
  let pending: ReturnType<typeof setTimeout> | null = null;
  const onSelectionChange = () => {
    if (pending) clearTimeout(pending);
    pending = setTimeout(() => { pending = null; place(); }, 80);
  };
  document.addEventListener("selectionchange", onSelectionChange);
  scroller?.addEventListener("scroll", place, { passive: true });
  window.addEventListener("resize", place);
  return {
    hide,
    destroy() {
      if (pending) { clearTimeout(pending); pending = null; }
      document.removeEventListener("selectionchange", onSelectionChange);
      scroller?.removeEventListener("scroll", place);
      window.removeEventListener("resize", place);
      btn.remove();
    },
  };
}

/** Attribute selector matching `id` exactly. Ids come from the store (an agent
 *  can write any string), so they're escaped rather than trusted in a selector. */
export function annotationIdSelector(id: string): string {
  return `[data-annotation-id="${cssEscape(id)}"]`;
}

function cssEscape(s: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(s);
  // Enough for a double-quoted CSS string: escape quotes and backslashes, and
  // write control characters as hex escapes.
  return s.replace(/["\\]/g, "\\$&")
    .replace(/[\u0000-\u001f\u007f]/g, (c) => (c === "\0" ? "\uFFFD" : `\\${c.charCodeAt(0).toString(16)} `));
}

/** Bidirectional hover emphasis between rendered blocks/markers and rail cards. */
export function linkAnnotationHovers(renderedEl: HTMLElement, railEl: HTMLElement): () => void {
  const setEmphasis = (id: string, on: boolean) => {
    const attr = annotationIdSelector(id);
    const sel = `mark.anno-highlight${attr}, .anno-gutter-marker${attr}, .note-card${attr}`;
    renderedEl.querySelectorAll(sel).forEach((n) => (n as HTMLElement).classList.toggle("anno-emphasis", on));
    railEl.querySelectorAll(sel).forEach((n) => (n as HTMLElement).classList.toggle("anno-emphasis", on));
  };
  const idsFrom = (t: HTMLElement): string[] => {
    if (t.dataset.annotationId) return [t.dataset.annotationId];
    if (t.dataset.annotationIds) return t.dataset.annotationIds.split(" ");
    return [];
  };
  const toggle = (on: boolean) => (e: Event) => {
    const t = (e.target as HTMLElement).closest("[data-annotation-id]") as HTMLElement | null;
    if (t) idsFrom(t).forEach((id) => setEmphasis(id, on));
  };
  const over = toggle(true);
  const out = toggle(false);
  for (const host of [renderedEl, railEl]) {
    host.addEventListener("mouseover", over);
    host.addEventListener("mouseout", out);
  }
  return () => {
    for (const host of [renderedEl, railEl]) {
      host.removeEventListener("mouseover", over);
      host.removeEventListener("mouseout", out);
    }
  };
}

/** Briefly pulse a block (restart the CSS animation). */
export function pulseBlock(node: Element | null): void {
  if (!node) return;
  const e = node as HTMLElement;
  e.classList.remove("anno-pulse");
  void e.offsetWidth; // force reflow so the animation restarts
  e.classList.add("anno-pulse");
}

/** Scroll the rail to an annotation's card and pulse it (text → card). */
export function focusRailCard(railEl: HTMLElement, id: string): void {
  const card = railEl.querySelector<HTMLElement>(`.note-card${annotationIdSelector(id)}`);
  if (!card) return;
  card.scrollIntoView({ block: "nearest", behavior: "smooth" });
  card.classList.remove("anno-emphasis", "anno-pulse-card");
  void card.offsetWidth; // force reflow so the animation restarts
  card.classList.add("anno-emphasis", "anno-pulse-card");
  if (card.dataset.emphasisTimer) clearTimeout(Number(card.dataset.emphasisTimer));
  card.dataset.emphasisTimer = String(setTimeout(() => {
    card.classList.remove("anno-emphasis", "anno-pulse-card");
    delete card.dataset.emphasisTimer;
  }, 1500));
}
