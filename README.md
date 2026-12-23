# Glance

A lightweight macOS markdown viewer and editor. Defaults to formatted view. Designed as a companion to terminal-based workflows — Claude Code can open any markdown file it creates with `mdview <path>` for immediate review.

[![Watch Glance and Claude Code work together, 2 minutes](docs/promo-poster.jpg)](https://escapementlabs.dev/glance/#watch)

![Glance rendering a markdown document — YAML frontmatter as a metadata card, editorial typography, warm paper theme](docs/screenshot.png)

## Features

- **Tabbed single window** — every `mdview <file>` call opens in the same window; duplicate paths are deduped.
- **Claude annotation review** — select text, leave a comment, and Claude can read and resolve your notes via MCP.
- **Rendered ↔ source toggle** — `⌘E` switches between formatted view and a CodeMirror editor.
- **GFM rendering** — GitHub Flavored Markdown with syntax-highlighted code blocks (highlight.js).
- **Explicit save** — `⌘S` writes the file and clears the dirty dot. No autosave.
- **Smart auto-reload** — when a file changes on disk, clean tabs refresh silently; dirty tabs prompt "Keep mine / Load disk".
- **Single-instance** — `mdview` reuses the running Glance window; no duplicate processes.
- **Session restore** — open tabs are saved at quit and restored on next launch.
- **Deleted-file marker** — tabs whose files have been removed are marked visually.
- **macOS light/dark** — follows the system appearance.
- **Native macOS menu** — app (Glance) and Edit menus with the standard editing shortcuts (undo/redo, cut/copy/paste/select-all) and Quit. The Glance menu also has **"Set up AI Integration…"** and **"Remove AI Integration…"**. App actions (⌘E toggle, ⌘S save) are handled in-window via keyboard shortcuts.

## Install

### Homebrew (recommended)

```bash
brew install --cask ncrohn/glance/glance
```

Apple Silicon only. Installs the notarized `Glance.app` into `/Applications`. Then open Glance and run **Glance ▸ Set up AI Integration…** to wire up the `mdview` CLI and Claude Code / Codex / Cursor integration.

### Manual (.dmg)

Prefer not to use Homebrew? Download `Glance_<version>_aarch64.dmg` from the [latest release](https://github.com/ncrohn/glance/releases/latest), open it, and drag `Glance.app` to `/Applications`. Then open Glance and run **Glance ▸ Set up AI Integration…**. Apple Silicon only.

### From source (development)

**Requirements:** Rust toolchain (stable), pnpm.

```bash
bash scripts/install.sh
```

Builds Glance in release mode, copies `Glance.app` to `/Applications`, and installs the `mdview` wrapper into `~/.local/bin` (same as the **Set up AI Integration…** menu item).

> Building a signed + notarized DMG for distribution — and cutting a release — is documented in [`RELEASING.md`](RELEASING.md).

## Usage

```bash
mdview path/to/file.md        # open a file (relative or absolute path)
mdview                        # open Glance with no file
```

Relative paths are resolved against the working directory before being forwarded to the app, so `mdview` works correctly from any directory.

If Glance is already running, the file is added as a new tab in the existing window. If the same path is already open, that tab is focused.

## For Claude Code

Claude can open any markdown doc it creates with `mdview` for immediate review:

```bash
mdview /absolute/path/to/file.md
```

- Works from any working directory (paths are resolved before forwarding).
- Reuses the running Glance window — no new app launches.
- Auto-refreshes when Claude rewrites the file (clean tabs update silently).

Optionally, add this line to your `~/.claude/CLAUDE.md` so Claude prefers `mdview` for surfacing markdown:

```
When creating or updating a markdown file that the user should review, open it with `mdview <absolute-path>`.
```

## AI integration

**Glance ▸ Set up AI Integration…** wires everything up in one click. It installs the shared `mdview` CLI once, then configures every supported client it detects on your machine (Claude Code and Codex CLI get everything below; Cursor gets the MCP server + a rules doc). For Claude Code:

1. Installs the `~/.local/bin/mdview` CLI wrapper.
2. Registers the bundled `glance-mcp` server into `~/.claude.json` under `mcpServers.glance`. The command path points to the binary inside the running `Glance.app`, so it works on any machine where Glance is installed and survives app updates.
3. Appends a review guidance block to `~/.claude/CLAUDE.md` (idempotent — safe to run again).
4. Installs a `glance` agent skill at `~/.claude/skills/glance/SKILL.md`. The skill teaches Claude the review-comment loop: open a file with `mdview`, read open comments with `list_annotations`, make the changes, then call `resolve_annotation` on each comment. It also describes how to interpret anchor states (`exact`, `quote-only`, `drifted`, `orphaned`) so Claude handles drifted or ambiguous annotations correctly.
5. Installs an auto-open hook (`~/.claude/skills/glance/open-md-hook.sh`) and registers it as a `PostToolUse`/`Write` entry in `~/.claude/settings.json`. Whenever Claude writes a `.md` file inside the current project directory, the hook opens it in Glance automatically — so you see the document appear without running `mdview` yourself. The hook skips `node_modules`, dot-directories, and files outside the working directory, and always exits 0 so it can never block the agent. A second hook (`~/.claude/skills/glance/pending-hook.sh`, registered under `UserPromptSubmit`) runs `glance-mcp --pending` before each of your prompts and adds one line of context per project doc that has open review comments, so Claude reads them on your next message without being told. It prints nothing when there are none and always exits 0. A third hook (`~/.claude/skills/glance/guard-hook.sh`, registered under `PreToolUse` for `Write|Edit`) runs `glance-mcp --guard` and refuses Claude's edit to a doc that has unsaved changes in Glance, telling it to reply on the comment card and edit after you save. Every other edit goes through. A fourth hook (`~/.claude/skills/glance/wait-hook.sh`, registered under `Stop` with `asyncRewake` and a 1,770 s `timeout`) runs `glance-mcp --wait` when Claude's turn ends: when you save or comment in Glance on a doc that session opened, it wakes the idle session with one line naming what you did, so Claude answers in Glance without you switching to chat. It gives up after 29 minutes, and the Claude desktop app can stop it sooner; when you act on a doc whose session isn't listening, Glance shows "Claude isn't listening — this will reach it on your next prompt". Turn it off with **Glance ▸ Wake Claude on save and comment**. A fifth hook (`~/.claude/skills/glance/idle-hook.sh`, registered under `Interrupt`, `StopFailure` and `SessionEnd`) runs `glance-mcp --idle` when a turn ends some other way, such as Esc or an API error, so Glance knows that session isn't listening. Setup only registers the events your Claude Code version has (`Interrupt` needs 2.1.335), so after updating Claude Code from an older version, run **Glance ▸ Set up AI Integration…** again. Without them, Glance stops counting a session as listening after 6 hours. A sixth hook, for Claude Code only (`~/.claude/skills/glance/plan-hook.sh`, registered under `PreToolUse` for `ExitPlanMode` with a 1,800 s `timeout`), runs `glance-mcp --plan` and holds a finished plan for you to review in Glance. A seventh hook, also for Claude Code only (`~/.claude/skills/glance/own-hook.sh`, registered under `PostToolUse` for `mcp__glance__debrief`), runs `glance-mcp --own` after Claude writes a debrief, so your answers go to the current session even after `/clear`.

Codex CLI gets the same four pieces in its own locations: `[mcp_servers.glance]` in `~/.codex/config.toml` (merged with `toml_edit`, so your comments and formatting survive), the guidance block in `~/.codex/AGENTS.md`, the skill at `~/.codex/skills/glance/SKILL.md`, and both hooks in `~/.codex/hooks.json`. Codex reports file edits as `apply_patch`, so the auto-open hook is registered with matcher `apply_patch` and the shared script reads `*** Add File:` lines from the patch text. Codex holds new or changed hooks behind a trust prompt on its next start; accept it or the two hooks will not run. Symlinked config files (a dotfiles-managed `AGENTS.md`, say) are written through, and file modes are preserved.

All paths are derived from the running app's binary location, not this source checkout. Re-running setup is idempotent, so it doubles as the upgrade path — no migration needed. Glance does this itself for Claude Code on the first launch of a new version, when the Glance skill is installed. That automatic run leaves alone any skill file you edited; re-running setup replaces it. **Glance ▸ Remove AI Integration…** reverses the per-client connectors (leaving the shared `mdview` CLI in place).

### Plan review

When Claude Code finishes a plan and Glance is running, Glance comes to the front with the plan open and a bar along the bottom. If macOS keeps Glance in the background, its Dock icon bounces instead. Edit it or comment on it, then pick one:

- **Approve** saves your edits and lets Claude start. Any open comments go along with it.
- **Send back** saves your edits and gives Claude your comments. The revised plan comes back to the same tab, with Claude's answers on your comments.
- **Answer in Claude** saves your edits and hands the plan to Claude's own approval prompt. Your comments stay in Glance, so Claude won't see them. Closing the tab also hands the plan back.

Claude lists the choices it made and what could go wrong in two sections of the plan, `## Decisions for you` and `## Risks`. Glance pins them above your comments. Click an option to answer a decision, or reply in your own words. If you approve with a decision unanswered, Claude goes with its recommendation. Approving closes the decisions, and each unanswered one says which option Claude took. You can only pick an option while Claude is waiting on the plan.

Claude's own prompt also appears when Glance isn't running, when you quit it, or after 29 minutes without an answer. Turn this off with **Glance ▸ Review Claude's plans in Glance**.

While plan review is on, Claude Code's `/plan` sidebar (wide fullscreen terminals, 2.1.346 and later) doesn't open, because Claude Code turns it off when a hook handles finished plans. Turning plan review off removes the hook, and new sessions get the sidebar back.

### Debriefs

When Claude finishes a big task, it can leave a one-page debrief in Glance instead of a long summary in chat: the outcome, what you need to decide, what could go wrong, what's still open, and the evidence behind each claim. Each claim is marked checked, inferred or not checked, and the most important come first. The tool has length limits, so a bigger task doesn't get a longer debrief.

Each decision is a card. Click an option or reply in your own words, and the Claude Code session that wrote the debrief picks it up, the same way it does for comments. In Codex or Cursor, tell the agent once you've answered.

Debriefs are kept in `~/.glance/debriefs/`. Claude won't replace one you've edited. **Glance ▸ Ask Claude to debrief big tasks** controls whether Claude does this unprompted, starting with your next session. With it off, you can still ask for one.

### Why something changed

When Claude revises a document you're reviewing, it says why. A **why** chip appears beside each change it explained, and **Why it changed** in the comments rail lists the reasons, each with the comment of yours that prompted it, if there was one. Reply to a reason to question it, and it becomes an open comment. **Mark reviewed** clears them into Resolved.

### Review loop

1. Open a markdown file with `mdview`.
2. Select text in the rendered view and click **Comment** to attach a note.
3. In a Claude Code session, Claude calls `list_annotations` (MCP tool) to read your open comments with **current line numbers** — the server re-anchors every annotation against the live file on each read, so line numbers stay correct even after edits.
4. Claude makes the requested changes, then calls `resolve_annotation` with a one-line `note` saying what changed. The comment flips to resolved live in Glance with the note on its card. When a comment is unclear or its text has moved, Claude calls `reply_annotation` instead and the comment stays open until you answer on the card.

**v1 scope:** comments flow both ways. Claude can read, reply to, and resolve yours, and add pointers of its own (`add_annotation`), which show in Glance as Claude cards.

### MCP tools

| Tool | What it does |
|---|---|
| `list_annotations` | List annotations on a file, ordered by `number`; filters by status (default: `open`). |
| `get_annotation` | Fetch one annotation by id with its current line range, quoted text, replies, and three lines of context before and after (`context.before` / `context.after`). |
| `reply_annotation` | Append a Claude reply to an annotation's thread without resolving it. |
| `resolve_annotation` | Mark an annotation resolved after applying the change; an optional `note` is appended to the thread as Claude's reply. `changed`, a verbatim quote of the new text, also shows the note and the comment beside that change. |
| `add_annotation` | Attach a one-line note to a verbatim `quote` from the file as a Claude-authored pointer. `kind: "decision"` with 2 to 4 `options` (recommendation first) makes it a question answered with a click; `kind: "risk"` makes it a warning. Both are pinned above the other comments. `kind: "change"` makes it the reason for an edit, which stays out of the open list until you reply. Fails if the quote is not in the file; returns the stored view with its `number`. |
| `debrief` | Write a one-page debrief from an outcome, decisions, risks, open items and claims with their evidence, pin its cards, and open it. `revise` replaces an earlier one. |

Every view carries `number`, the stable number Glance shows in the rail and gutter, so Claude can say "comment 3" instead of quoting an id, and `replies`, the thread under the note.

A `glance://annotations/{path}` resource is also registered for direct resource reads.

## Development

```bash
pnpm install            # install JS dependencies
pnpm tauri dev          # run in dev mode (hot reload)
pnpm test               # frontend unit tests (vitest)
cd src-tauri && cargo test   # Rust unit tests (CLI path resolution)
pnpm build              # production JS build
pnpm exec tsc --noEmit  # TypeScript type check
```

Tests: 5 frontend suites (22 tests) + 4 Rust CLI tests.

## License

[MIT](LICENSE) © 2026 Nicholas Crohn
