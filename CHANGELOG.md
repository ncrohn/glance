# Changelog

## 0.17.0

Review Claude's plans in Glance, and see why it changed something.

- When Claude Code finishes a plan, the plan opens in Glance and Claude waits for you. Edit it or comment on it, then choose Approve or Send back. Answer in Claude takes you back to Claude's own prompt.
- The decisions and risks Claude sees in a plan show up as cards above your comments. Pick an option with a click, or reply in your own words.
- After a big task, Claude can leave a one-page debrief: the outcome, what you need to decide, and what each claim rests on.
- When Claude revises a document you're reviewing, a "why" chip beside a change opens its reason, along with the comment of yours that prompted it. Reply to question a reason. Mark reviewed clears them.
- Unsaved text survives a crash, a force quit or quitting from the Dock. Glance offers to restore it the next time it opens.
- If a file becomes unreadable while it's open, Glance asks before saving over it.
- Glance ▸ Review Claude's plans in Glance and Glance ▸ Ask Claude to debrief big tasks turn those two on or off.
- While plan review is on, Claude Code's own `/plan` sidebar doesn't open. Turn plan review off and start a new session to get it back.
- Start a new Claude Code session after updating to get the Claude features.

## 0.16.1

Fixes for replies and for knowing when Claude is listening.

- A reply you're typing stays put, cursor and all, when Claude answers or resolves another comment.
- If Claude resolves the comment you're replying to, your draft is kept. Sending it reopens the comment.
- If you interrupt Claude, or it stops on an API error, Glance now says it isn't listening when you save or comment. The interrupt part needs Claude Code 2.1.335 or later. If you update Claude Code to get it, run Glance ▸ Set up AI Integration… again.

## 0.16.0

Your open files can live in a sidebar, grouped by folder.

- View ▸ Show Files in Sidebar (⌃⌘S) swaps the tab strip for a sidebar that lists open files under the folder they're in. Turn it off to get tabs back. Glance remembers which you picked.
- In sidebar mode the title bar goes away and the sidebar runs the full height of the window.
- Collapse a folder to tuck its files away. Its header still shows when one of them has unsaved edits, changed on disk, or has a new reply from Claude.

## 0.15.0

Claude hears you when you save or comment in Glance.

- Save a file or add a comment in Glance and the Claude Code session that opened it picks it up and replies on the comment cards. No need to switch back to the terminal.
- If that session isn't listening, Glance says so, and your change reaches Claude on your next prompt.
- Glance ▸ Wake Claude on save and comment turns this on or off.
- While you have unsaved changes in a tab, Claude Code's Write and Edit tools won't change that file until you save.
- After an update, Glance refreshes its Claude Code integration on first launch, so you get these without re-running setup.
- The active tab stays in view in the tab strip, even with many tabs open.

## 0.14.1

Security fixes for updates.

- Glance now only installs an update if its signature names the same version the update claims to be. An update can no longer be passed off as a newer release than it is.
- The components Glance uses to download and install updates are up to date.

## 0.14.0

Right-click a tab for more.

- Copy the file's name, path, folder, or a Markdown link to it.
- Show the file in Finder.
- Close the tab, the other tabs, or the tabs to its left or right. Each tab with unsaved changes asks first.

## 0.13.0

Choose how wide the text column is.

- View → Reading Width… sets the column to Narrow, Standard, Wide or Full width. Standard is the width Glance has always used.
- Comment markers in the margin stay next to their text when the window, the comment sidebar or the reading width changes size.

## 0.12.0

Find in a file, updates that install themselves, and two new themes.

- ⌘F finds text in the open file, formatted or in ⌘E source. ⌘G and ⇧⌘G step through the matches.
- From this version on, Glance downloads new releases in the background and asks you to restart when one is ready. Glance → Check for Updates… can install one right away.
- Unsaved changes are asked about before any update restarts Glance.
- Two new themes, Mesa Pop Light and Mesa Pop Dark, in the Escapement Labs colors.
- Button labels are easier to read in the dark themes.

## 0.11.0

Click to edit, right in the formatted view.

- Click any block to edit its markdown in place. Esc or a click elsewhere puts it back.
- Arrow keys move between blocks. Click below the last one to add another.
- Drag or double-click to select text for comments, as before.
- ⌘E opens the whole file as source.

## 0.10.1

Two display fixes.

- A heading written like a list item, such as `## - [x] Ship it`, shows a checkbox instead of the bullet and brackets. Links to it still work.
- Comment markers on a crowded line no longer cover the start of the text.

## 0.10.0

Comments keep up with agent edits, checkboxes render everywhere, and Glance is locked down further.

### Comments

- When an agent edits an open document, or you edit it yourself, comment highlights and line numbers move with the text.
- Selecting the second copy of a repeated phrase attaches the comment to that copy, not the first.
- A comment stays on its own passage when the text around it changes, even when the same lines appear elsewhere in the document.
- Comments on a single common word no longer slow down very large documents.
- Closing the comment box no longer leaves the autocorrect suggestion on screen.

### Checkboxes

- `- [ ]` with nothing after it, and a tab after the box, now render as checkboxes.
- Ticked boxes use the theme's accent color instead of looking greyed out.
- Bullets in mixed and nested lists, code blocks, and second paragraphs inside a task line up correctly.
- Headings that start with a box, like `## [ ] Ship it`, show a checkbox. Links to them work with or without the box in the anchor.

### Updates

- The update dialog shows your version and the new one side by side, and the Homebrew command has a Copy button.

### Security

- The Glance window can only call the commands Glance grants it, and can only save or watch documents it has opened.
- The Glance MCP server only works on documents inside your project, or ones that already have Glance comments.
- markdown-it, mermaid and DOMPurify are updated to versions with security fixes.

## 0.9.1

`mdview` now opens Glance through macOS's app launcher.

- `mdview` and the auto-open hook start Glance with `open` instead of running it directly. This should stop a crash at launch when `mdview` runs in a zellij pane on macOS 27.
- Run **Glance ▸ Set up AI Integration…** once to pick up the new `mdview` and hook.

## 0.9.0

Glance now tells you when a new version is out.

- Once a day, Glance checks GitHub for a newer release. If there is one, a notice in the corner offers the details.
- **Glance → Check for Updates…** checks right away and tells you whether you're up to date.
- The update dialog links to the download, and shows the `brew upgrade --cask glance` command if you installed with Homebrew.

## 0.8.6

Comments stay put, editing is steadier, and AI Integration leaves your config alone.

### Comments

- A document's comments now follow the file itself, so they show up whether you open it through a symlink, a different letter case, or `/tmp`. Comments saved under an older spelling move over the next time that spelling is opened.
- A comment attaches to the passage you selected, even when the same text appears elsewhere in the document.
- Undoing a comment delete brings it back with its replies and its number.
- An emoji near your selection no longer makes a new comment disappear.

### Editing

- The editor keeps your cursor, selection and undo history when you save or when comments change.
- Undo only undoes your own typing, never an agent's change to the file.
- Saving is atomic, keeps Finder tags, and keeps Windows (CRLF) and classic Mac line endings.
- Glance notices when an open file is moved, renamed or sent to the Trash.
- Long documents no longer stall on every change.

### AI Integration

- Setup edits your config files in place: your settings, key order and formatting are kept, and anything unexpected is refused rather than overwritten.
- Remove only deletes what Glance installed, and keeps a guidance block you edited.
- Setup now runs only when Glance is in Applications, so it never records a temporary path.

### Agents and rendering

- The Glance MCP server only reads markdown and text files, keeps running through bad input, and reports errors to the agent clearly.
- Filenames like `AGENTS.md` are no longer turned into web links.
- Hidden HTML comments no longer swallow the next list item.

## 0.8.5

Safer documents, and Glance stops losing your work.

### Documents can't run code

- A document can no longer run code inside Glance, or read and write files through it.
- Glance only opens and saves markdown and plain-text files.
- A link to anything that could run a program — a script, an app, a `.command` file, or a file disguised as one — now asks before opening it.
- Links in mermaid diagrams open in your browser instead of replacing the Glance window.

### Your work is kept

- Closing a tab or quitting with unsaved edits asks whether to save them first.
- Opening a file while Glance is closed keeps your other tabs.
- If an annotation file is damaged, Glance shows an error and leaves the file alone, instead of replacing it with an empty one.
- Saving while an agent writes the same file no longer loses your typing or the agent's change, and no longer asks about your own save.

## 0.8.4

Opening many files at once no longer starts several copies of Glance.

- When an agent opens a burst of files while Glance is closed, they all open as tabs in one window instead of each starting its own Glance.
- If another Glance launch is stuck, a new one waits up to 10 seconds and then opens anyway.

## 0.8.3

Obsidian-style links, and Glance keeps your place.

- `[[note]]`, `[[note|label]]` and `[[note#Heading]]` links work. Glance looks for the note next to the document, then at the root of your Obsidian vault, then anywhere in the vault by name.
- Switching between Read and Edit keeps the same part of the document on screen instead of jumping to the top.
- HTML comments like `<!-- note -->` are hidden in Read mode, as on GitHub and in Obsidian. Comments inside code still show.

## 0.8.2

Images show up, and links leave Glance.

- Images with relative paths, like `![](img/diagram.png)`, now load from the document's folder.
- Web links open in your default browser instead of inside the Glance window.
- Links to other markdown files open as Glance tabs. Links to other files, like a PDF, open in their default app.
- `#heading` links scroll to that heading.

## 0.8.1

Codex CLI joins Claude Code and Cursor in **Glance ▸ Set up AI Integration…**.

### Codex CLI

- Registers `glance-mcp` in `~/.codex/config.toml`, adds the review guidance to `~/.codex/AGENTS.md`, installs the `glance` skill, and wires both hooks into `~/.codex/hooks.json`.
- New markdown files Codex creates with `apply_patch` open in Glance automatically, and open comments in the project reach Codex before each of your prompts.
- Codex asks you to trust the new hooks the next time it starts. Accept the prompt or they will not run.

### Setup, for every client

- Config files that are symlinks (a dotfiles-managed `AGENTS.md` or `CLAUDE.md`) are written through, so the link stays.
- File modes are kept. A `0600` config stays `0600`.
- Re-running setup refreshes the `glance-mcp` path and keeps anything else you added to the entry.
- Remove AI Integration deletes a guidance file it created rather than leaving it empty, and leaves a skill directory you symlinked in place.

## 0.8.0

The annotation workflow, rebuilt end to end.

### Reading and commenting

- The view keeps its scroll position when you add, edit, or resolve a comment, or when the file changes on disk.
- Select with the keyboard or the mouse, then press **⌘⇧M** or click **Comment**. The button stays inside the reading pane.
- The composer keeps a draft on a stray click and asks before discarding on Esc. Key hints are shown.
- A one-time hint on first open explains how to comment.

### The rail

- Header with the open count, a collapse toggle that is remembered, and a drag handle to resize the rail.
- Cards in document order, each with its quoted text, a stable number, and a clamp for long notes.
- Hover a card for **Resolve**, **Edit**, **Reply**, and **Delete**; **Undo** after a delete; **Reopen** on a resolved comment. Resolved cards look done, not struck out, and **Clear** empties the section.
- Drifted comments are marked **moved** with a dashed marker; orphaned ones say **not found**. Both offer **⌖ Re-anchor** to a new selection.
- Click a gutter marker or highlighted text to jump to its card, and the other way round.
- The rail hides in Edit mode.

### Working with Claude

- Comments carry a permanent number that Claude sees too, so "comment 3" means the same thing on both sides.
- Claude can reply on a card, resolve with a one-line note saying what changed, and leave pointers of its own. You can reply back from the card.
- When Claude resolves or replies, the card pulses and a toast appears; on a background tab, a dot on the tab.
- A `UserPromptSubmit` hook tells Claude about open comments in the project without being asked.
- MCP: `get_annotation` returns three lines of context; new `reply_annotation` and `add_annotation` tools.

### Themes and change bars

- Highlights use a per-theme palette with a contrast test, and highlighted text keeps the theme's ink on dark themes.
- Change bars mark the block that changed, not its whole section. Table rows, list items, code blocks, and blockquote children get their own bar. A deletion shows as a tick instead of a bar on its neighbor.

### Upgrading

Existing comments are kept and numbered in creation order on first open. Run **Glance ▸ Set up AI Integration…** once so the Claude skill and hooks pick up the new tools.

## 0.7.2

- Show in Finder keeps its enabled state in sync with the active tab.
