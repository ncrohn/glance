// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { annotationIdSelector, applyHighlights, assignMarkers, focusRailCard, linkAnnotationHovers, relayoutGutterMarkers, renderRail } from "./annotation-ui";
import type { Annotation } from "./annotations";

const ids = ['a"b', "c\\d", "e]f", "line\nbreak", "plain"];

function card(rail: HTMLElement, id: string): HTMLElement {
  const c = document.createElement("div");
  c.className = "note-card";
  c.dataset.annotationId = id;
  rail.appendChild(c);
  return c;
}

afterEach(() => vi.unstubAllGlobals());

describe.each([
  ["CSS.escape", () => {}],
  ["the fallback escaper", () => vi.stubGlobal("CSS", undefined)],
])("annotation id selectors with %s", (_name, setup) => {
  it.each(ids)("matches exactly the element for id %j", (id) => {
    setup();
    const rail = document.createElement("div");
    const cards = ids.map((x) => card(rail, x));
    const hits = rail.querySelectorAll(`.note-card${annotationIdSelector(id)}`);
    expect(Array.from(hits)).toEqual([cards[ids.indexOf(id)]]);
  });

  it("focusRailCard and hover emphasis work for an id containing a quote", () => {
    setup();
    const rendered = document.createElement("div");
    const rail = document.createElement("div");
    const mark = document.createElement("mark");
    mark.className = "anno-highlight";
    mark.dataset.annotationId = 'x"y';
    rendered.appendChild(mark);
    const c = card(rail, 'x"y');
    c.scrollIntoView = () => {};
    expect(() => focusRailCard(rail, 'x"y')).not.toThrow();
    expect(c.classList.contains("anno-pulse-card")).toBe(true);
    c.classList.remove("anno-emphasis");
    const unlink = linkAnnotationHovers(rendered, rail);
    mark.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    expect(c.classList.contains("anno-emphasis")).toBe(true);
    unlink();
  });
});

describe("relayoutGutterMarkers", () => {
  it("moves a marker to its quote's new position after the text re-wraps", () => {
    const rendered = document.createElement("div");
    rendered.innerHTML = '<p data-sourceline="1">alpha beta gamma</p>';
    document.body.appendChild(rendered);
    const a: Annotation = {
      id: "n1", number: 1, quote: "beta", prefix: "alpha ", suffix: " gamma",
      lineHint: { start: 1, end: 1 }, note: "", status: "open", author: "user", createdAt: "",
    };
    const res = { n1: { id: "n1", startLine: 1, endLine: 1, anchor: "exact" as const } };

    let markTop = 120;
    const rectAt = (top: number) => ({ top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON() {} });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return rectAt(this.matches("mark.anno-highlight") ? markTop : 0) as DOMRect;
    });

    applyHighlights(rendered, [a], res, assignMarkers([a], res));
    const chip = rendered.querySelector<HTMLElement>(".anno-gutter-marker")!;
    expect(chip.style.top).toBe("120px");

    markTop = 48; // a wider column: the quote now sits higher
    relayoutGutterMarkers(rendered);
    expect(chip.style.top).toBe("48px");
    expect(rendered.querySelectorAll("mark.anno-highlight")).toHaveLength(1);

    vi.restoreAllMocks();
    rendered.remove();
  });
});

describe("decision and risk cards", () => {
  const base: Annotation = {
    id: "x", number: 1, quote: "q", prefix: "", suffix: "", lineHint: { start: 1, end: 1 },
    note: "Which store?", status: "open", author: "claude", createdAt: "t",
  };
  const render = (list: Annotation[], closedCards?: Set<string>) => {
    const host = document.createElement("div");
    const onReply = vi.fn();
    const noop = () => {};
    renderRail(host, list, {}, new Map(), {
      onScrollTo: noop, onResolve: noop, onReopen: noop, onEdit: noop, onReanchor: noop, onRemove: noop, onClearResolved: noop, onReply,
    }, { pref: "open", resolvedOpen: true, onTogglePref: noop, onToggleResolved: noop, onRevealResolved: noop, closedCards });
    return { host, onReply, options: Array.from(host.querySelectorAll<HTMLButtonElement>(".note-option")) };
  };
  const decision = { ...base, id: "d", kind: "decision" as const, options: ["Redis", "Postgres"] };

  it("pins decisions, then risks, above the other comments", () => {
    const { host } = render([base, { ...base, id: "r", kind: "risk" }, decision]);
    expect(Array.from(host.querySelectorAll(".rail-head")).map((h) => h.textContent)).toEqual(["Decisions (1)", "Risks (1)", "Open (1)"]);
    expect(Array.from(host.querySelectorAll<HTMLElement>(".note-card")).map((c) => c.dataset.annotationId)).toEqual(["d", "r", "x"]);
  });

  it("takes no pick on a card that is closed", () => {
    for (const { options, onReply } of [render([decision], new Set(["d"])), render([{ ...decision, status: "resolved" }])]) {
      options[1].click();
      expect(options.map((o) => o.disabled)).toEqual([true, true]);
      expect(onReply).not.toHaveBeenCalled();
    }
    expect(render([decision], new Set(["other"])).options[1].disabled).toBe(false);
  });

  it("answers with the option's text, and only when it isn't already picked", () => {
    const marked = render([{ ...decision, note: "Sync **when**?", options: ["After `add`", "Hourly"] }]);
    expect(marked.host.querySelector(".note-text")?.textContent).toBe("Sync when?");
    expect(marked.options[0].textContent).toBe("After addRecommended");
    marked.options[0].click();
    expect(marked.onReply.mock.calls[0][1]).toBe("After `add`");

    const first = render([decision]);
    expect(first.options.map((o) => o.textContent)).toEqual(["RedisRecommended", "Postgres"]);
    first.options[1].click();
    expect(first.onReply).toHaveBeenCalledWith(decision, "Postgres");

    const again = render([{ ...decision, replies: [{ author: "user", text: "Postgres", createdAt: "t" }] }]);
    expect(again.options.map((o) => o.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
    expect(again.host.querySelector(".note-reply")).toBe(null);
    again.options[1].click();
    expect(again.onReply).not.toHaveBeenCalled();
    again.options[0].click();
    expect(again.onReply).toHaveBeenCalledTimes(1);
  });

  it("keeps a written answer in the thread and a resolved card's options off", () => {
    const written = render([{ ...decision, replies: [{ author: "user", text: "neither", createdAt: "t" }] }]);
    expect(written.host.querySelector(".note-reply-text")?.textContent).toBe("neither");
    expect(render([{ ...decision, status: "resolved" }]).options.every((o) => o.disabled)).toBe(true);
  });
});

describe("reasons for changes", () => {
  const base = { prefix: "", suffix: "", lineHint: { start: 1, end: 1 }, status: "open", author: "claude", createdAt: "2026-01-01" } as const;
  const at = (id: string, line: number, anchor = "exact") => ({ id, startLine: line, endLine: line, anchor }) as never;
  const comment = { ...base, id: "c", number: 1, author: "user", quote: "old", note: "Go lower?", status: "resolved" } as Annotation;
  const reason = (id: string, extra: Partial<Annotation> = {}) => ({ ...base, id, number: 2, kind: "change", quote: "ten **records**", note: "The API caps it.", ...extra }) as Annotation;
  const show = (list: Annotation[], res: Record<string, never>) => {
    const rail = document.createElement("div");
    renderRail(rail, list, res, assignMarkers(list, res), {} as never, { pref: "open", resolvedOpen: false } as never);
    return rail;
  };

  it("shows what changed, why, and the comment that asked for it, without counting it as open", () => {
    const rail = show([comment, reason("r", { answers: "c" })], { r: at("r", 1) });
    const c = rail.querySelector(".note-card.reason")!;
    expect(c.querySelector(".note-changed")!.textContent).toBe("ten records");
    expect(c.querySelector(".note-text")!.textContent).toBe("The API caps it.");
    expect(c.querySelector(".note-prompt")!.textContent).toBe("Your comment 1Go lower?");
    expect(rail.querySelector(".rail-count")!.textContent).toBe("1 reason");
    expect(Array.from(c.querySelectorAll<HTMLElement>(".note-action")).map((b) => b.title)).toEqual(["Dismiss", "Reply"]);
  });

  it("names the pick when a decision led to the change, and nothing when its comment is gone", () => {
    const decision = { ...comment, author: "claude", kind: "decision", options: ["Keep", "Drop"], replies: [{ author: "user", text: "Drop", createdAt: "t" }] } as Annotation;
    expect(show([decision, reason("r", { answers: "c" })], { r: at("r", 1) }).querySelector(".note-prompt")!.textContent).toBe("Your pick on 1Drop");
    expect(show([reason("r", { answers: "c" })], { r: at("r", 1) }).querySelector(".note-prompt")).toBeNull();
  });

  it("becomes an open comment once the user answers, and is hidden once its text is gone", () => {
    const answered = reason("r", { replies: [{ author: "user", text: "says who?", createdAt: "t" }] });
    const rail = show([answered], { r: at("r", 1) });
    expect(rail.querySelector(".rail-count")!.textContent).toBe("1 open");
    expect(rail.querySelector(".note-card.reason")).toBeNull();
    expect(show([reason("r")], { r: at("r", 1, "drifted") }).querySelector(".note-card")).toBeNull();
  });

  it("quotes the user's latest words when they followed up on their comment", () => {
    const followed = { ...comment, replies: [{ author: "claude", text: "How low?", createdAt: "t" }, { author: "user", text: "Make it 5", createdAt: "t" }] } as Annotation;
    expect(show([followed, reason("r", { answers: "c" })], { r: at("r", 1) }).querySelector(".note-prompt")!.textContent).toBe("Your reply on 1Make it 5");
  });

  it("hides the rail when the only reason's text is gone", () => {
    expect(show([reason("r")], { r: at("r", 1, "drifted") }).classList.contains("empty")).toBe(true);
    expect(show([reason("r")], { r: at("r", 1) }).classList.contains("empty")).toBe(false);
  });

  it("stacks why chips below other markers on the same block", () => {
    const view = document.createElement("div");
    view.innerHTML = '<p data-sourceline="1">ten records</p>';
    const list = [{ ...comment, status: "open", quote: "ten" } as Annotation, reason("r1"), reason("r2")];
    const res = { c: at("c", 1), r1: at("r1", 1), r2: at("r2", 1) } as Record<string, never>;
    applyHighlights(view, list, res, assignMarkers(list, res));
    const tops = () => Array.from(view.querySelectorAll<HTMLElement>(".anno-gutter-marker")).map((c) => parseFloat(c.style.top));
    expect(tops()).toEqual([0, 20, 40]);
    relayoutGutterMarkers(view);
    expect(tops()).toEqual([0, 20, 40]);
  });

  it("puts a why chip beside the change and leaves its text unmarked", () => {
    const view = document.createElement("div");
    view.innerHTML = '<p data-sourceline="1">ten records</p>';
    const opened = vi.fn();
    const list = [reason("r")];
    const res = { r: at("r", 1) } as Record<string, never>;
    applyHighlights(view, list, res, assignMarkers(list, res), opened);
    const chip = view.querySelector<HTMLElement>(".anno-gutter-marker.reason")!;
    expect([chip.textContent, chip.title, view.querySelector("mark")]).toEqual(["why", "The API caps it.", null]);
    chip.click();
    expect(opened).toHaveBeenCalledWith("r");
  });
});
