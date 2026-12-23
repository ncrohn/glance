import type { SetupResult, ClientInfo, IntegrationAction } from "./ipc";
import { openExternal } from "./ipc";
import { groupSteps, capabilitySummary, isSelectable } from "./integration";
import { AUTO, THEMES, type ThemePref } from "./theme";
import { DEFAULT_WIDTH, WIDTHS } from "./reading-width";
import appIcon from "./assets/app-icon.png";

// Shared modal scaffold. Builds the overlay + card, wires Escape / backdrop
// click to a `close` callback, and returns the card so callers fill the body.
// Native window.alert/confirm/prompt are no-ops in the macOS WKWebview Tauri
// uses, so every dialog in the app is rolled by hand on this machinery.
interface ModalParts {
  overlay: HTMLDivElement;
  card: HTMLDivElement;
  body: HTMLDivElement;
  footer: HTMLDivElement;
  close: () => void;
}

// One modal shows at a time. A modal that waits on a decision (no onEscape, or
// `decision: true`) is never replaced: later modals queue behind it, so every
// prompt's promise resolves. Any other modal is dismissed through its onEscape
// when a new one opens, as before.
interface Entry {
  overlay: HTMLDivElement;
  replaceable: boolean;
  onEscape?: () => void;
  close: () => void;
}
let shown: Entry | null = null;
const queue: Entry[] = [];

function presentNext(): void {
  const next = queue.shift();
  if (!next) return;
  shown = next;
  document.getElementById("modal-root")!.appendChild(next.overlay);
  // A queued modal's builder ran its focus() while detached; redo it.
  next.overlay.querySelector<HTMLElement>("input, .modal-btn.primary")?.focus();
}

function openModal(opts: {
  title: string; tone?: "default" | "error"; onEscape?: () => void; decision?: boolean;
}): ModalParts {
  const overlay = document.createElement("div");
  overlay.className = "modal";

  const card = document.createElement("div");
  card.className = opts.tone === "error" ? "box error" : "box";

  const title = document.createElement("h2");
  title.className = "modal-title";
  title.textContent = opts.title;
  card.appendChild(title);

  const body = document.createElement("div");
  body.className = "modal-body";
  card.appendChild(body);

  const footer = document.createElement("div");
  footer.className = "modal-footer";
  card.appendChild(footer);

  overlay.appendChild(card);

  overlay.onkeydown = (e) => {
    if (e.key === "Escape") { e.preventDefault(); opts.onEscape?.(); }
  };
  // Backdrop click closes only when there's a safe default (an Escape handler).
  overlay.onclick = (e) => { if (e.target === overlay) opts.onEscape?.(); };

  const entry: Entry = {
    overlay,
    replaceable: !!opts.onEscape && !opts.decision,
    onEscape: opts.onEscape,
    close: () => {
      const i = queue.indexOf(entry);
      if (i !== -1) { queue.splice(i, 1); return; }
      if (shown !== entry) return;
      overlay.remove();
      shown = null;
      presentNext();
    },
  };
  queue.push(entry);
  const current = shown;
  if (current?.replaceable) {
    current.onEscape!(); // its close() presents the next queued modal
    if (shown === current) current.close();
  }
  if (!shown) presentNext();

  return { overlay, card, body, footer, close: entry.close };
}

function button(label: string, primary = false): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = primary ? "modal-btn primary" : "modal-btn";
  b.textContent = label;
  return b;
}

export function confirmReload(fileName: string): Promise<"mine" | "disk"> {
  return new Promise((resolve) => {
    const m = openModal({ title: "File changed on disk" });
    const msg = document.createElement("p");
    const name = document.createElement("strong");
    name.textContent = fileName;
    msg.appendChild(name);
    msg.appendChild(document.createTextNode(" changed on disk while you have unsaved edits."));
    m.body.appendChild(msg);

    const done = (r: "mine" | "disk") => { m.close(); resolve(r); };
    const load = button("Load disk");
    const keep = button("Keep mine", true);
    keep.onclick = () => done("mine");
    load.onclick = () => done("disk");
    m.footer.append(load, keep);
  });
}

export type UnsavedChoice = "save" | "discard" | "cancel";

// Closing a tab or quitting with unsaved edits. Escape and the backdrop cancel.
export function confirmUnsaved(fileName: string): Promise<UnsavedChoice> {
  return new Promise((resolve) => {
    const done = (r: UnsavedChoice) => { m.close(); resolve(r); };
    const m = openModal({ title: `Save changes to ${fileName}?`, onEscape: () => done("cancel"), decision: true });
    const msg = document.createElement("p");
    msg.textContent = "Your changes will be lost if you don't save them.";
    m.body.appendChild(msg);

    const discard = button("Don't Save");
    const cancel = button("Cancel");
    const save = button("Save", true);
    discard.onclick = () => done("discard");
    cancel.onclick = () => done("cancel");
    save.onclick = () => done("save");
    m.footer.append(discard, cancel, save);
    save.focus();
  });
}

// Saving over a file whose current contents Glance can't read, so can't show.
// Cancel is the default; Escape, the backdrop and aborting `signal` cancel.
export function confirmReplaceUnreadable(fileName: string, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (replace: boolean) => { m.close(); resolve(replace); };
    const m = openModal({ title: `Replace ${fileName}?`, onEscape: () => done(false), decision: true });
    const msg = document.createElement("p");
    msg.textContent = "This file changed on disk, and Glance can't read what's there now. Saving replaces it with the text in this tab.";
    m.body.appendChild(msg);

    const replace = button("Replace");
    const cancel = button("Cancel", true);
    replace.onclick = () => done(true);
    cancel.onclick = () => done(false);
    signal.addEventListener("abort", () => done(false), { once: true });
    m.footer.append(replace, cancel);
    cancel.focus();
  });
}

// Unsaved edits were left behind by an exit that skipped the unsaved prompt.
// `folder` tells same-named files apart: the tab behind may be another doc.
// `when` says when they were made, already formatted. No Escape: a dismissed
// prompt would leave a copy the next edit overwrites.
export function confirmRecovery(
  fileName: string, folder: string, plan: "restore" | "conflict" | "missing", when: string,
): Promise<"restore" | "discard"> {
  return new Promise((resolve) => {
    const m = openModal({ title: `Restore unsaved changes to ${fileName}?` });
    const msg = document.createElement("p");
    const lead = `Glance closed before your changes to this file in ${folder}, from ${when}, were saved`;
    msg.textContent = {
      restore: `${lead}. If you don't restore them, they'll be deleted.`,
      conflict: `${lead}, and the file has changed on disk since. Restoring yours leaves the file as it is until you save. Using the disk version deletes yours.`,
      missing: `${lead}, and the file is no longer on disk. Restore them, then save to create the file again. If you don't, they'll be deleted.`,
    }[plan];
    m.body.appendChild(msg);

    const done = (r: "restore" | "discard") => { m.close(); resolve(r); };
    const discard = button(plan === "conflict" ? "Use disk version" : "Don't Restore");
    const restore = button(plan === "conflict" ? "Restore mine" : "Restore", true);
    discard.onclick = () => done("discard");
    restore.onclick = () => done("restore");
    m.footer.append(discard, restore);
    restore.focus();
  });
}

// Native window.prompt() is a no-op in the macOS WKWebview Tauri uses, so we
// roll our own text-input modal. Resolves with the trimmed text, or null if
// cancelled / left empty.
export function promptText(label: string, placeholder = ""): Promise<string | null> {
  return new Promise((resolve) => {
    const done = (r: string | null) => { m.close(); resolve(r); };
    const m = openModal({ title: label, onEscape: () => done(null) });

    const input = document.createElement("input");
    input.type = "text";
    input.className = "modal-input";
    input.placeholder = placeholder;
    m.body.appendChild(input);

    const submit = () => { const v = input.value.trim(); done(v ? v : null); };
    const cancel = button("Cancel");
    const save = button("Save", true);
    save.onclick = submit;
    cancel.onclick = () => done(null);
    input.onkeydown = (e) => {
      if (e.key === "Enter") { e.preventDefault(); submit(); }
      else if (e.key === "Escape") { e.preventDefault(); done(null); }
    };
    m.footer.append(cancel, save);
    input.focus();
  });
}

/** Resolves once the notice is closed, by the user or by a modal replacing it. */
export function showNotice(message: string, ok = true): Promise<void> {
  let closed!: () => void;
  const done = new Promise<void>((resolve) => { closed = resolve; });
  const close = () => { m.close(); closed(); };
  const m = openModal({
    title: ok ? "Done" : "Something went wrong",
    tone: ok ? "default" : "error",
    onEscape: close,
  });
  const msg = document.createElement("p");
  msg.textContent = message;
  m.body.appendChild(msg);
  const okBtn = button("OK", true);
  okBtn.onclick = close;
  m.footer.appendChild(okBtn);
  okBtn.focus();
  return done;
}

// Setup/removal runs several steps; show each as its own row (status glyph +
// label + detail) rather than one collapsed paragraph.
export function showSetupResult(result: SetupResult): void {
  const { action, steps } = result;
  const ok = steps.every((s) => s.ok);
  const title = action === "remove"
    ? (ok ? "AI integration removed" : "Removal finished with issues")
    : (ok ? "AI integration ready" : "Setup finished with issues");
  const m = openModal({
    title,
    tone: ok ? "default" : "error",
    onEscape: () => m.close(),
  });

  // One section per client (plus "Shared" for mdview), each with its own rows.
  for (const group of groupSteps(steps)) {
    const header = document.createElement("div");
    header.className = "setup-group";
    header.textContent = group.name;
    m.body.appendChild(header);

    const list = document.createElement("ul");
    list.className = "setup-steps";
    for (const s of group.steps) {
      const row = document.createElement("li");
      row.className = s.ok ? "setup-step ok" : "setup-step fail";

      const glyph = document.createElement("span");
      glyph.className = "setup-glyph";
      glyph.textContent = s.ok ? "✓" : "✗";

      const text = document.createElement("div");
      text.className = "setup-text";
      const label = document.createElement("div");
      label.className = "setup-label";
      label.textContent = s.label;
      const detail = document.createElement("div");
      detail.className = "setup-detail";
      detail.textContent = s.message;
      text.append(label, detail);

      row.append(glyph, text);
      list.appendChild(row);
    }
    m.body.appendChild(list);
  }

  const okBtn = button("OK", true);
  okBtn.onclick = m.close;
  m.footer.appendChild(okBtn);
  okBtn.focus();
}

// Pre-run picker: choose which clients to set up / remove. One checkbox per
// client — detected clients enabled + pre-checked, clients we support but that
// aren't installed shown disabled/greyed. Resolves the chosen ids via onConfirm
// (empty/cancel → no run).
export function showIntegrationPicker(
  action: IntegrationAction,
  clients: ClientInfo[],
  onConfirm: (ids: string[]) => void,
): void {
  const isRemove = action === "remove";
  const m = openModal({
    title: isRemove ? "Remove AI Integration" : "Set up AI Integration",
    onEscape: () => m.close(),
  });

  const selected = new Set<string>();
  const list = document.createElement("ul");
  list.className = "integration-clients";

  // Primary button lives here so row toggles can enable/disable it.
  const go = button(isRemove ? "Remove" : "Install", true);

  const refreshGo = () => {
    go.disabled = selected.size === 0;
  };

  for (const client of clients) {
    const selectable = isSelectable(client, action);
    const { supported, unsupported } = capabilitySummary(client);
    // Nothing to remove for a client with no supported capabilities.
    if (isRemove && supported.length === 0) continue;

    const row = document.createElement("li");
    row.className = selectable ? "integration-client" : "integration-client disabled";

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "integration-check";
    cb.disabled = !selectable;
    cb.checked = selectable; // detected → pre-checked
    if (selectable) selected.add(client.id);

    const text = document.createElement("div");
    text.className = "integration-text";

    const name = document.createElement("div");
    name.className = "integration-name";
    name.textContent = client.displayName;
    const badge = document.createElement("span");
    badge.className = "integration-badge";
    badge.textContent = selectable ? "detected" : "not detected";
    name.appendChild(badge);

    const sub = document.createElement("div");
    sub.className = "integration-caps";
    sub.textContent = isRemove
      ? `removes: ${supported.join(" · ")}`
      : supported.join(" · ");
    text.append(name, sub);

    // Setup: note capabilities this client can't take.
    if (!isRemove && unsupported.length > 0) {
      const note = document.createElement("div");
      note.className = "integration-caps-note";
      note.textContent = `${unsupported.join(", ")} — not supported`;
      text.appendChild(note);
    }

    cb.onchange = () => {
      if (cb.checked) selected.add(client.id);
      else selected.delete(client.id);
      refreshGo();
    };

    row.append(cb, text);
    // Clicking the row toggles the checkbox (except when disabled).
    if (selectable) {
      row.onclick = (e) => {
        if (e.target !== cb) { cb.checked = !cb.checked; cb.onchange!(new Event("change")); }
      };
    }
    list.appendChild(row);
  }
  m.body.appendChild(list);

  const cancel = button("Cancel");
  cancel.onclick = m.close;
  go.onclick = () => {
    const ids = [...selected];
    m.close();
    if (ids.length > 0) onConfirm(ids);
  };
  refreshGo();
  m.footer.append(cancel, go);
  go.focus();
}

// Theme picker — a radio-style list of Auto + every built-in theme. Selecting a
// row previews it live (via onPreview) so the change is instantly visible;
// Done commits + persists, Cancel / Escape reverts to whatever was active on
// open.
export function showThemePicker(
  current: ThemePref,
  opts: { onPreview: (pref: ThemePref) => void; onCommit: (pref: ThemePref) => void },
): void {
  let selected = current;

  const revertAndClose = () => { opts.onPreview(current); m.close(); };
  const m = openModal({ title: "Theme", onEscape: revertAndClose });
  m.card.classList.add("theme-picker");

  const list = document.createElement("div");
  list.className = "theme-list";
  m.body.appendChild(list);

  const rows: HTMLButtonElement[] = [];
  const makeRow = (pref: ThemePref, name: string, tag: string, swatchId: string) => {
    const row = document.createElement("button");
    row.className = "theme-row";
    row.dataset.pref = pref;
    if (pref === selected) row.classList.add("active");

    const swatch = document.createElement("span");
    swatch.className = `theme-swatch theme-swatch--${swatchId}`;
    swatch.appendChild(document.createElement("i")); // accent dot

    const label = document.createElement("span");
    label.className = "theme-label";
    label.textContent = name;

    const tagEl = document.createElement("span");
    tagEl.className = "theme-tag";
    tagEl.textContent = tag;

    const check = document.createElement("span");
    check.className = "theme-check";
    check.textContent = "✓";

    row.append(swatch, label, tagEl, check);
    row.onclick = () => {
      selected = pref;
      for (const r of rows) r.classList.toggle("active", r.dataset.pref === pref);
      opts.onPreview(pref);
    };
    rows.push(row);
    list.appendChild(row);
  };

  makeRow(AUTO, "Auto", "Follows macOS", "auto");
  for (const t of THEMES) {
    makeRow(t.id, t.name, t.appearance === "dark" ? "Dark" : "Light", t.id);
  }

  const cancel = button("Cancel");
  cancel.onclick = revertAndClose;
  const done = button("Done", true);
  done.onclick = () => { opts.onCommit(selected); m.close(); };
  m.footer.append(cancel, done);
  // WKWebView doesn't auto-focus buttons on click, so focus one now — otherwise
  // no element inside the overlay holds focus and Escape (which fires via the
  // overlay's keydown handler) never reaches onEscape/revertAndClose.
  done.focus();
}

// Reading width picker — same live-preview / Cancel-reverts flow as the theme picker.
export function showReadingWidthPicker(
  current: string,
  opts: { onPreview: (id: string) => void; onCommit: (id: string) => void },
): void {
  let selected = current;

  const revertAndClose = () => { opts.onPreview(current); m.close(); };
  const m = openModal({ title: "Reading Width", onEscape: revertAndClose });
  m.card.classList.add("theme-picker");

  const list = document.createElement("div");
  list.className = "theme-list";
  m.body.appendChild(list);

  const rows: HTMLButtonElement[] = [];
  WIDTHS.forEach((w, i) => {
    const row = document.createElement("button");
    row.className = "theme-row";
    row.dataset.pref = w.id;
    if (w.id === selected) row.classList.add("active");

    const swatch = document.createElement("span");
    swatch.className = "width-swatch";
    const barW = `${8 + i * 5}px`;
    for (let n = 0; n < 3; n++) {
      const bar = document.createElement("i");
      bar.style.width = barW;
      swatch.appendChild(bar);
    }

    const label = document.createElement("span");
    label.className = "theme-label";
    label.textContent = w.name;

    const tagEl = document.createElement("span");
    tagEl.className = "theme-tag";
    tagEl.textContent = w.id === DEFAULT_WIDTH ? "Default" : "";

    const check = document.createElement("span");
    check.className = "theme-check";
    check.textContent = "✓";

    row.append(swatch, label, tagEl, check);
    row.onclick = () => {
      selected = w.id;
      for (const r of rows) r.classList.toggle("active", r.dataset.pref === w.id);
      opts.onPreview(w.id);
    };
    rows.push(row);
    list.appendChild(row);
  });

  const cancel = button("Cancel");
  cancel.onclick = revertAndClose;
  const done = button("Done", true);
  done.onclick = () => { opts.onCommit(selected); m.close(); };
  m.footer.append(cancel, done);
  done.focus(); // see showThemePicker: Escape needs focus inside the overlay
}

// About box — app icon, wordmark, version, and attribution. Centered layout,
// no title bar (the icon is the header).
export function showAbout(version: string): void {
  const m = openModal({ title: "", onEscape: () => m.close() });
  m.card.classList.add("about");
  m.card.querySelector(".modal-title")?.remove();

  const icon = document.createElement("img");
  icon.className = "about-icon";
  icon.src = appIcon;
  icon.alt = "Glance";

  const name = document.createElement("div");
  name.className = "about-name";
  name.textContent = "Glance";

  const tagline = document.createElement("div");
  tagline.className = "about-tagline";
  tagline.textContent = "A markdown companion for working with AI.";

  const ver = document.createElement("div");
  ver.className = "about-version";
  ver.textContent = `Version ${version}`;

  const meta = document.createElement("div");
  meta.className = "about-meta";
  const dev = document.createElement("div");
  dev.textContent = "Developed by Nick Crohn";
  const copy = document.createElement("div");
  copy.textContent = "© 2026 Escapement Labs, LLC";
  meta.append(dev, copy);

  // <a> for semantics, but preventDefault + openExternal so it opens in the
  // system browser instead of navigating (and replacing) the app webview.
  const link = document.createElement("a");
  link.className = "about-link";
  link.href = "https://escapementlabs.dev";
  link.textContent = "escapementlabs.dev";
  link.onclick = (e) => { e.preventDefault(); void openExternal("https://escapementlabs.dev"); };

  m.body.append(icon, name, tagline, ver, meta, link);

  const okBtn = button("OK", true);
  okBtn.onclick = m.close;
  m.footer.appendChild(okBtn);
  okBtn.focus();
}

/** Release notes for the running version, rendered from CHANGELOG.md. Styled
 *  like the About dialog: icon + wordmark header, editorial body. */
export function showWhatsNew(version: string, html: string, onClose: () => void): void {
  const done = () => { m.close(); onClose(); };
  const m = openModal({ title: "", onEscape: done });
  m.card.classList.add("whats-new");
  m.card.querySelector(".modal-title")?.remove();

  const head = document.createElement("div");
  head.className = "whats-new-head";
  const icon = document.createElement("img");
  icon.className = "whats-new-icon";
  icon.src = appIcon;
  icon.alt = "";
  const titles = document.createElement("div");
  const name = document.createElement("div");
  name.className = "whats-new-name";
  name.append("Glance");
  const dot = document.createElement("span");
  dot.className = "dot";
  dot.textContent = ".";
  name.appendChild(dot);
  const kicker = document.createElement("div");
  kicker.className = "whats-new-kicker";
  kicker.textContent = `What's new · ${version}`;
  titles.append(name, kicker);
  head.append(icon, titles);
  m.card.insertBefore(head, m.body);

  const notes = document.createElement("div");
  notes.className = "whats-new-notes";
  notes.innerHTML = html;
  m.body.appendChild(notes);

  const link = document.createElement("a");
  link.className = "about-link whats-new-link";
  link.href = "https://github.com/ncrohn/glance/releases";
  link.textContent = "Full changelog";
  link.onclick = (e) => { e.preventDefault(); void openExternal(link.href); };
  const ok = button("Got it", true);
  ok.onclick = done;
  m.footer.append(link, ok);
  ok.focus();
}

/** A newer release is on GitHub. Download opens the release page; Homebrew
 *  installs get the upgrade command instead. */
// With `onUpdate` the update installs in place; without it (no signed update
// for this Mac) the modal links to `url` and the Homebrew command. `note` says
// why the in-place update wasn't available, when that was unexpected.
export function showUpdateAvailable(
  current: string,
  latest: string,
  opts: { url?: string; onUpdate?: () => void; note?: string },
): void {
  const { url = "", onUpdate, note } = opts;
  const m = openModal({ title: "", onEscape: () => m.close() });
  m.card.classList.add("update");
  m.card.querySelector(".modal-title")?.remove();

  const head = document.createElement("div");
  head.className = "whats-new-head update-head";
  const icon = document.createElement("img");
  icon.className = "whats-new-icon";
  icon.src = appIcon;
  icon.alt = "";
  const titles = document.createElement("div");
  const name = document.createElement("div");
  name.className = "whats-new-name";
  name.textContent = "A new Glance is out";
  const versions = document.createElement("div");
  versions.className = "update-versions";
  const from = document.createElement("span");
  from.className = "update-version";
  from.textContent = current;
  const arrow = document.createElement("span");
  arrow.className = "update-arrow";
  arrow.textContent = "→";
  const to = document.createElement("span");
  to.className = "update-version new";
  to.textContent = latest;
  versions.append(from, arrow, to);
  titles.append(name, versions);
  head.append(icon, titles);
  m.card.insertBefore(head, m.body);

  if (note) {
    const why = document.createElement("p");
    why.className = "update-label";
    why.textContent = note;
    m.body.appendChild(why);
  }

  if (onUpdate) {
    const msg = document.createElement("p");
    msg.textContent = "Glance downloads the update and restarts on the new version. Unsaved changes get asked about first.";
    m.body.appendChild(msg);
    const later = button("Later");
    later.onclick = m.close;
    const install = button("Update and Restart", true);
    install.onclick = () => { m.close(); onUpdate(); };
    m.footer.append(later, install);
    install.focus();
    return;
  }

  const label = document.createElement("p");
  label.className = "update-label";
  label.textContent = "Installed with Homebrew? Upgrade from the terminal:";
  const cmd = document.createElement("div");
  cmd.className = "update-cmd";
  const code = document.createElement("code");
  code.textContent = "brew upgrade --cask glance";
  const copy = document.createElement("button");
  copy.className = "update-copy";
  copy.textContent = "Copy";
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(code.textContent!);
      copy.textContent = "Copied";
    } catch {
      // No clipboard access: select the command so ⌘C takes it.
      getSelection()?.selectAllChildren(code);
      copy.textContent = "Press ⌘C";
    }
  };
  cmd.append(code, copy);
  m.body.append(label, cmd);

  const later = button("Later");
  later.onclick = m.close;
  const download = button("Download", true);
  download.onclick = () => { m.close(); void openExternal(url); };
  m.footer.append(later, download);
  download.focus();
}

export function showUpToDate(version: string, note?: string): void {
  const m = openModal({ title: "You're up to date", onEscape: () => m.close() });
  const msg = document.createElement("p");
  msg.textContent = `Glance ${version} is the latest version.`;
  m.body.appendChild(msg);
  if (note) {
    const why = document.createElement("p");
    why.className = "update-label";
    why.textContent = note;
    m.body.appendChild(why);
  }
  const okBtn = button("OK", true);
  okBtn.onclick = m.close;
  m.footer.appendChild(okBtn);
  okBtn.focus();
}

// Shown from the moment an update starts until Glance restarts. It has no
// buttons and ignores Escape, and it takes focus from the editor, so nothing
// can be typed into a document the restart would then throw away.
export function showUpdateProgress(version: string): { set(text: string): void; close(): void } {
  const m = openModal({ title: `Updating to Glance ${version}`, decision: true });
  const msg = document.createElement("p");
  msg.className = "update-progress";
  msg.textContent = "Downloading…";
  m.body.appendChild(msg);
  m.overlay.tabIndex = -1;
  (document.activeElement as HTMLElement | null)?.blur?.();
  m.overlay.focus();
  return { set: (text) => { msg.textContent = text; }, close: m.close };
}

// Asked before a link hands a file that might be a program (.command, .app, a
// bare executable) to its default app. Cancel is the default.
export function confirmOpenFile(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (open: boolean) => { m.close(); resolve(open); };
    const m = openModal({ title: "Open this file?", onEscape: () => done(false) });
    const msg = document.createElement("p");
    msg.textContent = "This link opens a file outside Glance. If it's a program or script, it will run.";
    const where = document.createElement("p");
    const code = document.createElement("code");
    code.textContent = path;
    where.appendChild(code);
    m.body.append(msg, where);

    const open = button("Open");
    const cancel = button("Cancel", true);
    open.onclick = () => done(true);
    cancel.onclick = () => done(false);
    m.footer.append(open, cancel);
    cancel.focus();
  });
}
