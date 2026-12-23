// Glance MCP server — stdio JSON-RPC. Lets a Claude session read the user's
// anchored annotations on a markdown file: read, reply, resolve (with a note),
// and add its own pointers.

use glance_lib::anchor::{resolve_anchor, Annotation, LineHint, Reply, Resolution};
use glance_lib::annotations::{
    adopt_alias_store, apply_reply, has_annotations, mutate_store_with_key, now_iso8601, push_annotation, read_store_with_key,
    store_dir, unique_id, AnnotationStore,
};
use glance_lib::debrief::{MAX_CLAIMS, MAX_DECISIONS, MAX_OPEN, MAX_OPTION, MAX_OUTCOME, MAX_RISKS, MAX_TEXT, MAX_TITLE};
use glance_lib::plan_cards::MAX_OPTIONS;
use glance_lib::wake::pid_alive;
use serde::Serialize;
use serde_json::{json, Value};
use std::io::{BufRead, Read, Write};
use std::path::{Component, Path, PathBuf};

#[derive(Serialize, PartialEq, Debug)]
struct AnnotationView {
    id: String,
    number: u32,
    note: String,
    quote: String,
    #[serde(rename = "lineStart")]
    line_start: Option<usize>,
    #[serde(rename = "lineEnd")]
    line_end: Option<usize>,
    status: String,
    author: String,
    anchor: String,
    #[serde(rename = "resolvedBy", skip_serializing_if = "Option::is_none")]
    resolved_by: Option<String>,
    #[serde(rename = "resolvedAt", skip_serializing_if = "Option::is_none")]
    resolved_at: Option<String>,
    replies: Vec<Reply>,
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    options: Vec<String>,
}

fn view_of(a: &Annotation, text: &str) -> AnnotationView {
    let r = resolve_anchor(text, a);
    AnnotationView {
        id: a.id.clone(),
        number: a.number,
        note: a.note.clone(),
        quote: a.quote.clone(),
        line_start: r.start_line,
        line_end: r.end_line,
        status: a.status.clone(),
        author: a.author.clone(),
        anchor: r.anchor,
        resolved_by: a.resolved_by.clone(),
        resolved_at: a.resolved_at.clone(),
        replies: a.replies.clone(),
        kind: a.kind.clone(),
        options: a.options.clone(),
    }
}

#[derive(Serialize, PartialEq, Debug)]
struct Context {
    before: Vec<String>,
    after: Vec<String>,
}

/// `get_annotation` payload: the list view plus the lines around the range.
/// `context` is `None` when the annotation is orphaned (no current lines).
#[derive(Serialize)]
struct AnnotationDetail {
    #[serde(flatten)]
    view: AnnotationView,
    context: Option<Context>,
}

const CONTEXT_LINES: usize = 3;

/// Up to `n` lines on each side of the 1-indexed inclusive range
/// `start..=end`, clamped at the file edges.
fn context_around(text: &str, start: usize, end: usize, n: usize) -> Context {
    let lines: Vec<&str> = text.lines().collect();
    let before_to = start.saturating_sub(1).min(lines.len());
    let before_from = before_to.saturating_sub(n);
    let after_from = end.min(lines.len());
    let after_to = end.saturating_add(n).min(lines.len());
    Context {
        before: lines[before_from..before_to].iter().map(|l| l.to_string()).collect(),
        after: lines[after_from..after_to].iter().map(|l| l.to_string()).collect(),
    }
}

fn detail_of(a: &Annotation, text: &str) -> AnnotationDetail {
    let view = view_of(a, text);
    let context = match (view.line_start, view.line_end) {
        (Some(s), Some(e)) => Some(context_around(text, s, e, CONTEXT_LINES)),
        _ => None,
    };
    AnnotationDetail { view, context }
}

/// Build the view list, sorted by number, optionally filtered by status (default "open").
///
/// Filtering happens on the resolved view so that `orphaned` (a live anchor
/// state, not a stored status) is meaningful:
///   "all"      → every annotation
///   "open"     → status == "open" AND anchor != "orphaned", without the
///                reasons for changes nobody has answered
///   "resolved" → status == "resolved"
///   "orphaned" → anchor == "orphaned" (quote absent from current text)
fn build_views(store: &AnnotationStore, text: &str, status_filter: Option<&str>) -> Vec<AnnotationView> {
    let filter = status_filter.unwrap_or("open");
    let mut views: Vec<AnnotationView> = store
        .annotations
        .iter()
        .filter(|a| filter != "open" || !a.is_unanswered_reason())
        .map(|a| view_of(a, text))
        .filter(|v| match filter {
            "all" => true,
            "open" => v.status == "open" && v.anchor != "orphaned",
            "resolved" => v.status == "resolved",
            "orphaned" => v.anchor == "orphaned",
            _ => false,
        })
        .collect();
    views.sort_by_key(|v| v.number);
    views
}

#[derive(Debug, PartialEq)]
enum ResolveOutcome {
    Resolved,
    /// Someone (usually the user) resolved it first; nothing was changed.
    AlreadyResolved { by: Option<String>, at: Option<String> },
    NotFound,
}

/// Mark one open annotation resolved in-place, recording that Claude did it
/// and when. A non-empty `note` is appended to the thread as a Claude reply
/// first, so the card shows what changed. An annotation that is already
/// resolved is left exactly as it is, so the user's resolution stands.
fn apply_resolve(store: &mut AnnotationStore, id: &str, note: Option<&str>) -> ResolveOutcome {
    let Some(a) = store.annotations.iter_mut().find(|a| a.id == id) else { return ResolveOutcome::NotFound };
    if a.status == "resolved" {
        return ResolveOutcome::AlreadyResolved { by: a.resolved_by.clone(), at: a.resolved_at.clone() };
    }
    let now = now_iso8601();
    if let Some(n) = note.map(str::trim).filter(|n| !n.is_empty()) {
        apply_reply(a, "claude", n, &now);
    }
    a.status = "resolved".to_string();
    a.resolved_by = Some("claude".to_string());
    a.resolved_at = Some(now);
    ResolveOutcome::Resolved
}

/// Append a Claude reply to one annotation in-place, leaving its status alone.
/// Returns true if it was found.
fn apply_claude_reply(store: &mut AnnotationStore, id: &str, text: &str) -> bool {
    match store.annotations.iter_mut().find(|a| a.id == id) {
        Some(a) => {
            apply_reply(a, "claude", text, &now_iso8601());
            true
        }
        None => false,
    }
}

/// Build a Claude-authored annotation for `add_annotation`. `line_hint` falls
/// back to the resolved location (filled in by the caller) so a later drift
/// lands near the pointer rather than on line 1.
fn claude_annotation(path: &str, quote: &str, note: &str, prefix: &str, suffix: &str, line_hint: Option<LineHint>) -> Annotation {
    let now = now_iso8601();
    Annotation {
        id: unique_id(&format!("{path}{quote}{note}{now}")),
        quote: quote.to_string(),
        prefix: prefix.to_string(),
        suffix: suffix.to_string(),
        line_hint: line_hint.unwrap_or(LineHint { start: 1, end: 1 }),
        note: note.to_string(),
        status: "open".to_string(),
        author: "claude".to_string(),
        created_at: now,
        number: 0,
        resolved_by: None,
        resolved_at: None,
        replies: Vec::new(),
        kind: None,
        options: Vec::new(),
        extra: Default::default(),
    }
}

/// Point a new Claude annotation at where its quote sits in `text`, or refuse
/// it when the quote isn't there.
fn anchor_new(a: &mut Annotation, text: &str, has_hint: bool) -> Result<(), String> {
    let r = resolve_anchor(text, a);
    // A missing quote resolves to "drifted" when the line hint is in
    // range and "orphaned" otherwise; neither means the text is there.
    if r.anchor == "orphaned" || r.anchor == "drifted" {
        return Err("quote not found in file; pass the exact text".to_string());
    }
    if let (false, Some(start), Some(end)) = (has_hint, r.start_line, r.end_line) {
        a.line_hint = LineHint { start, end };
    }
    Ok(())
}

/// Store a Claude annotation. A new reason takes the place of an unanswered one
/// on the same text, and of those whose text has since been rewritten.
fn push_claude(store: &mut AnnotationStore, mut a: Annotation, text: &str) -> Annotation {
    if a.is_unanswered_reason() {
        let line = resolve_anchor(text, &a).start_line;
        store.annotations.retain(|b| {
            if b.status != "open" || !b.is_unanswered_reason() {
                return true;
            }
            let at = resolve_anchor(text, b);
            !(matches!(at.anchor.as_str(), "drifted" | "orphaned") || b.quote == a.quote && at.start_line == line)
        });
    }
    while store.annotations.iter().any(|b| b.id == a.id) {
        a.id = unique_id(&a.id);
    }
    push_annotation(store, a);
    store.annotations.last().cloned().unwrap()
}

/// `add_annotation`'s optional `kind` and `options`. A decision needs two to
/// four different options, since the user answers by picking one; nothing else
/// takes any.
fn card_args(args: &Value) -> Result<(Option<String>, Vec<String>), String> {
    let kind = str_arg(args, "kind")?;
    if kind.is_some_and(|k| k != "decision" && k != "risk" && k != "change") {
        return Err("'kind' must be \"decision\", \"risk\" or \"change\"".to_string());
    }
    let mut options: Vec<String> = Vec::new();
    match args.get("options") {
        None | Some(Value::Null) => {}
        Some(Value::Array(items)) => {
            for item in items {
                let text = item.as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or("'options' must be a list of short strings")?;
                if options.iter().any(|o| o == text) {
                    return Err(format!("option \"{text}\" is listed twice"));
                }
                options.push(text.to_string());
            }
        }
        Some(_) => return Err("'options' must be a list of short strings".to_string()),
    }
    match kind {
        Some("decision") if !(2..=MAX_OPTIONS).contains(&options.len()) => {
            Err(format!("a decision needs 2 to {MAX_OPTIONS} options, your recommendation first"))
        }
        Some("decision") => Ok((kind.map(str::to_string), options)),
        _ if !options.is_empty() => Err("'options' only go with kind \"decision\"".to_string()),
        _ => Ok((kind.map(str::to_string), options)),
    }
}

/// Parse `add_annotation`'s optional `lineHint` against a doc of `total_lines`
/// lines (numbered as the anchor resolver numbers them). Anything but whole
/// numbers with 1 <= start <= end <= total_lines is an error, so no stored hint
/// can be negative, inverted, or large enough to overflow later arithmetic.
fn line_hint_arg(v: Option<&Value>, total_lines: usize) -> Result<Option<LineHint>, String> {
    let Some(v) = v.filter(|v| !v.is_null()) else { return Ok(None) };
    let bad = || format!("'lineHint' must be {{\"start\": n, \"end\": m}} with 1 <= start <= end <= {total_lines}, the file's line count");
    let obj = v.as_object().ok_or_else(bad)?;
    let line = |key: &str| match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(n) => n.as_u64().filter(|&n| n >= 1 && n <= total_lines as u64).map(|n| Some(n as usize)).ok_or_else(bad),
    };
    let start = line("start")?.ok_or_else(bad)?;
    let end = line("end")?.unwrap_or(start);
    if end < start {
        return Err(bad());
    }
    Ok(Some(LineHint { start, end }))
}

fn line_count(text: &str) -> usize {
    text.bytes().filter(|&b| b == b'\n').count() + 1
}

/// Most docs a `--pending` run will mention. Keeps the injected context short.
const PENDING_MAX_DOCS: usize = 5;

/// One context line per project doc with open comments, for the
/// `UserPromptSubmit` hook. `stores` are `(store file, parsed store)` pairs;
/// `read_doc` returns the doc text or `None` if the doc is gone. Only docs
/// under `cwd` count; a doc with zero open (non-orphaned) comments is skipped.
/// Newest store file first, capped at [`PENDING_MAX_DOCS`]. Prints nothing
/// when there is nothing to say.
fn pending_lines(
    cwd: &Path,
    stores: Vec<(PathBuf, AnnotationStore)>,
    read_doc: impl Fn(&str) -> Option<String>,
) -> Vec<String> {
    // Stores record the doc's canonical path (older ones the app's spelling),
    // so match the cwd as given and canonicalized.
    let prefix_of = |p: &Path| format!("{}/", p.to_string_lossy().trim_end_matches('/'));
    let mut prefixes = vec![prefix_of(cwd)];
    if let Ok(canonical) = std::fs::canonicalize(cwd) {
        prefixes.push(prefix_of(&canonical));
    }
    let mut found: Vec<(std::time::SystemTime, String)> = Vec::new();
    for (store_path, store) in stores {
        if !prefixes.iter().any(|p| store.doc_path.starts_with(p.as_str())) {
            continue;
        }
        // Absolute, because the tools refuse relative paths.
        let doc = &store.doc_path;
        let Some(text) = read_doc(&store.doc_path) else { continue };
        let n = build_views(&store, &text, Some("open")).len();
        if n == 0 {
            continue;
        }
        let noun = if n == 1 { "comment" } else { "comments" };
        let mtime = std::fs::metadata(&store_path)
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        found.push((
            mtime,
            format!("Glance: {n} open review {noun} on {doc}. Read them with list_annotations before continuing."),
        ));
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().take(PENDING_MAX_DOCS).map(|(_, line)| line).collect()
}

/// The hook event's `cwd`. No fallback to the process cwd: hooks may run from
/// `/`, which would list every project's docs.
fn pending_event_cwd(input: &str) -> Option<String> {
    serde_json::from_str::<Value>(input).ok()?.get("cwd")?.as_str().map(str::to_string)
}

/// Every parseable `~/.glance/annotations/*.json` store. Lock files and
/// unreadable stores are skipped; a missing dir yields nothing.
fn load_stores() -> Vec<(PathBuf, AnnotationStore)> {
    let Some(dir) = store_dir() else { return Vec::new() };
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("json"))
        .filter_map(|p| {
            let text = std::fs::read_to_string(&p).ok()?;
            let store: AnnotationStore = serde_json::from_str(&text).ok()?;
            Some((p, store))
        })
        .collect()
}

/// `glance-mcp --pending [cwd]`: print the pending-comment context lines and
/// exit 0 whatever happens. `cwd` comes from argv, else the hook event JSON on
/// stdin. stdin is only read when argv lacks a cwd, so a manual `--pending
/// /path` never waits on a terminal. When the event names a session, its
/// waiter is cancelled and its undelivered Glance events are printed first.
fn run_pending(argv: &[String]) {
    let mut wake = Vec::new();
    let cwd = match argv.get(2) {
        Some(c) => Some(c.clone()),
        None => {
            let mut input = String::new();
            let _ = std::io::stdin().read_to_string(&mut input);
            if let (Some(session), Some(base)) = (event_session(&input), glance_lib::wake::glance_dir()) {
                wake = pending_wake_lines(&base, &session);
            }
            pending_event_cwd(&input)
        }
    };
    let mut stdout = std::io::stdout();
    for line in wake {
        let _ = writeln!(stdout, "{line}");
    }
    if let Some(cwd) = cwd.filter(|c| !c.is_empty()).map(PathBuf::from) {
        for line in pending_lines(&cwd, load_stores(), |p| std::fs::read_to_string(p).ok()) {
            let _ = writeln!(stdout, "{line}");
        }
    }
    let _ = stdout.flush();
}

/// The hook event's `session_id`, when it is a valid one.
fn event_session(input: &str) -> Option<String> {
    let v: Value = serde_json::from_str(input).ok()?;
    let id = v.get("session_id")?.as_str()?;
    glance_lib::wake::valid_session_id(id).then(|| id.to_string())
}

/// A prompt arrived: the session is busy, so its waiter (if any) stops, and
/// the events it hadn't delivered go into this prompt's context instead.
fn pending_wake_lines(base: &Path, session: &str) -> Vec<String> {
    use glance_lib::wake::{read_waiter_in, take_unread_in, with_session_lock, write_waiter_in, Waiter};
    let taken = with_session_lock(base, session, || {
        if read_waiter_in(base, session).is_some() {
            write_waiter_in(base, session, &Waiter::Busy)?;
        }
        take_unread_in(base, session)
    });
    taken.map(|events| wake_lines(&events)).unwrap_or_default()
}

/// One line per doc for a batch of Glance events, in the order docs first
/// appear: what the user saved, commented and replied to, and what to do.
fn wake_lines(events: &[Value]) -> Vec<String> {
    #[derive(Default)]
    struct Acts {
        saved: bool,
        comments: Vec<u64>,
        comment_count: usize,
        replies: Vec<u64>,
    }
    let mut docs: Vec<(String, Acts)> = Vec::new();
    for e in events {
        let Some(doc) = e.get("doc").and_then(Value::as_str) else { continue };
        let number = e.get("number").and_then(Value::as_u64);
        let i = match docs.iter().position(|(d, _)| d == doc) {
            Some(i) => i,
            None => {
                docs.push((doc.to_string(), Acts::default()));
                docs.len() - 1
            }
        };
        let acts = &mut docs[i].1;
        match e.get("kind").and_then(Value::as_str) {
            Some("save") => acts.saved = true,
            Some("comment") => {
                acts.comment_count += 1;
                if let Some(n) = number.filter(|n| !acts.comments.contains(n)) {
                    acts.comments.push(n);
                }
            }
            Some("reply") => {
                if let Some(n) = number.filter(|n| !acts.replies.contains(n)) {
                    acts.replies.push(n);
                }
            }
            _ => {}
        }
    }
    let list = |ns: &[u64]| ns.iter().map(u64::to_string).collect::<Vec<_>>().join(", ");
    let plural = |n: usize, one: &'static str, many: &'static str| if n == 1 { one } else { many };
    docs.into_iter()
        .filter_map(|(doc, a)| {
            let name = Path::new(&doc).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| doc.clone());
            let mut parts = Vec::new();
            if a.saved {
                parts.push(format!("the user saved {name}"));
            }
            if a.comment_count > 0 {
                parts.push(if a.comments.len() == a.comment_count {
                    format!("new {} {} on {name}", plural(a.comments.len(), "comment", "comments"), list(&a.comments))
                } else {
                    format!("new {} on {name}", plural(a.comment_count, "comment", "comments"))
                });
            }
            if !a.replies.is_empty() {
                parts.push(format!("new replies on {} {} on {name}", plural(a.replies.len(), "comment", "comments"), list(&a.replies)));
            }
            if parts.is_empty() {
                return None;
            }
            let ask = if a.comment_count > 0 || !a.replies.is_empty() {
                "Read them with list_annotations and answer in Glance."
            } else {
                "Check what changed and answer in Glance."
            };
            Some(format!("Glance: {} ({doc}). {ask}", parts.join("; ")))
        })
        .collect()
}

/// The waiter gives up after 29 minutes, 30 s inside the hook's 1,770 s
/// `timeout`, which sits under the desktop app's 1,800 s idle disconnect.
const WAIT_LIMIT: std::time::Duration = std::time::Duration::from_secs(1740);
const WAIT_POLL: std::time::Duration = std::time::Duration::from_millis(500);
/// After the first new event, how long to wait for the rest of a burst.
const WAIT_SETTLE: std::time::Duration = std::time::Duration::from_secs(2);

/// A token no other waiter of this session will have.
fn new_token() -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!("{nanos:x}-{:x}", std::process::id())
}

/// Wait for the user's Glance events for `session`. `Some(lines)` when there
/// is something to wake the session with; `None` when waking is off, the
/// session owns no doc and has nothing undelivered, a newer waiter or a
/// prompt took over, `limit` passed, or `parented` turns false (the hook's
/// parent died and left this process running). Events stay on disk in every
/// `None` case, so the next waiter or the next prompt delivers them.
fn wait_for_events(
    base: &Path,
    session: &str,
    pid: u32,
    parented: &dyn Fn() -> bool,
    limit: std::time::Duration,
    poll: std::time::Duration,
    settle: std::time::Duration,
) -> Option<Vec<String>> {
    use glance_lib::wake::{
        has_unread_in, owns_any_doc_in, take_unread_in, waiter_token_is, wake_enabled_in, with_session_lock, write_waiter_in, Waiter,
    };
    if !wake_enabled_in(base) || (!owns_any_doc_in(base, session) && !has_unread_in(base, session)) {
        return None;
    }
    let token = new_token();
    let me = Waiter::Waiting { token: token.clone(), pid };
    with_session_lock(base, session, || write_waiter_in(base, session, &me)).ok()?;
    let start = std::time::Instant::now();
    loop {
        if !waiter_token_is(base, session, &token) || !wake_enabled_in(base) || !parented() || start.elapsed() >= limit {
            return None;
        }
        if has_unread_in(base, session) {
            std::thread::sleep(settle);
            let taken = with_session_lock(base, session, || {
                if !waiter_token_is(base, session, &token) || !parented() {
                    return Ok(None);
                }
                let events = take_unread_in(base, session)?;
                let lines = wake_lines(&events);
                if !lines.is_empty() {
                    write_waiter_in(base, session, &Waiter::Busy)?;
                }
                Ok(Some(lines))
            });
            match taken {
                Ok(None) => return None,
                Ok(Some(lines)) if !lines.is_empty() => return Some(lines),
                _ => {}
            }
        }
        std::thread::sleep(poll);
    }
}

/// `glance-mcp --wait`: run by the `Stop` hook with `asyncRewake`. Reads the
/// hook JSON on stdin for `session_id`. Exit 2 with the wake lines on stderr
/// when the user saves or comments in Glance; exit 0 in every other case.
fn run_wait() -> i32 {
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let (Some(session), Some(base)) = (event_session(&input), glance_lib::wake::glance_dir()) else { return 0 };
    // SAFETY: getppid has no preconditions.
    let parent = unsafe { libc::getppid() };
    let parented = move || unsafe { libc::getppid() } == parent;
    match wait_for_events(&base, &session, std::process::id(), &parented, WAIT_LIMIT, WAIT_POLL, WAIT_SETTLE) {
        Some(lines) => {
            for line in lines {
                eprintln!("{line}");
            }
            2
        }
        None => 0,
    }
}

/// `glance-mcp --idle`: run by the hooks for a turn that ends without a `Stop`
/// (`Interrupt`, `StopFailure`, `SessionEnd`). Reads the hook JSON on stdin and
/// clears the session's `busy` mark. Always exits 0.
fn run_idle() {
    let ended = std::time::SystemTime::now();
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    if let (Some(session), Some(base)) = (event_session(&input), glance_lib::wake::glance_dir()) {
        let _ = glance_lib::wake::end_turn_in(&base, &session, ended);
    }
}

/// The refusal for a `PreToolUse` event whose `tool_input.file_path` is a doc
/// with unsaved changes in a running Glance, or `None` to let the edit through.
/// `base` is `~/.glance`. A marker whose pid isn't running is ignored.
fn guard_message(base: &Path, input: &str, alive: impl Fn(u32) -> bool) -> Option<String> {
    let event: Value = serde_json::from_str(input).ok()?;
    let file = event.get("tool_input")?.get("file_path")?.as_str().filter(|f| !f.is_empty())?;
    let pid = glance_lib::wake::unsaved_pid_in(base, file)?;
    alive(pid).then(|| {
        format!(
            "The user has unsaved changes to {file} in Glance. Don't edit it now: reply on the comment card with list_annotations / reply_annotation, and make the edit after they save."
        )
    })
}

/// `glance-mcp --guard`: read the `PreToolUse` hook JSON on stdin. Exit 2 with
/// the refusal on stderr when the edit targets a doc with unsaved changes in
/// Glance; exit 0 in every other case, errors included, so it never blocks
/// unrelated work.
fn run_guard() -> i32 {
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let Some(base) = glance_lib::wake::glance_dir() else { return 0 };
    match guard_message(&base, &input, pid_alive) {
        Some(msg) => {
            eprintln!("{msg}");
            2
        }
        None => 0,
    }
}

/// Whether a comment goes to Claude with the user's answer. A pick on a
/// decision still does after Claude replies on it: the pick stands.
fn sends(a: &Annotation) -> bool {
    a.status == "open" && (a.last_author() == "user" || a.is_picked())
}

/// The user's half of a plan review: the comments still waiting on Claude, as
/// text for Claude. A comment counts while it is open and the user spoke last;
/// one Claude has answered is the user's to reply to, unless it is a decision
/// with an option picked. `None` when there are none.
fn plan_comments(store: &AnnotationStore, text: &str) -> Option<(usize, String)> {
    let mut open: Vec<&Annotation> = store
        .annotations
        .iter()
        .filter(|a| sends(a))
        .collect();
    if open.is_empty() {
        return None;
    }
    open.sort_by_key(|a| a.number);
    let lines: Vec<String> = open
        .iter()
        .map(|a| {
            let at = match resolve_anchor(text, a).start_line {
                Some(l) => format!("line {l}"),
                None => "text since removed".to_string(),
            };
            let mut quote: String = a.quote.split_whitespace().collect::<Vec<_>>().join(" ");
            if quote.chars().count() > PLAN_QUOTE_MAX {
                quote = format!("{}…", quote.chars().take(PLAN_QUOTE_MAX).collect::<String>());
            }
            let who = if a.author == "claude" { " (yours)" } else { "" };
            let what = if a.kind.as_deref() == Some("decision") { "Decision" } else { "Comment" };
            format!("{what} {}{who} [id {}] ({at}, on \"{quote}\"): {}{}", a.number, a.id, a.note, thread(a))
        })
        .collect();
    Some((lines.len(), lines.join("\n")))
}

fn thread(a: &Annotation) -> String {
    a.replies.iter().map(|r| format!("\n  {}: {}", if r.author == "claude" { "You" } else { "User" }, r.text)).collect()
}

const PLAN_QUOTE_MAX: usize = 120;

/// What the hook prints for Claude Code: its `PreToolUse` decision, or `None`
/// to leave the user with the normal approval prompt. `shown` is the plan as
/// Glance opened it and `text` the file now, after the user's edits;
/// `tool_input.plan` is what Claude submitted.
fn plan_output(
    decision: glance_lib::plan::Decision,
    tool_input: &Value,
    path: &str,
    shown: &str,
    text: &str,
    store: &AnnotationStore,
) -> Option<Value> {
    use glance_lib::plan::Decision;
    let comments = plan_comments(store, text);
    let count = |n: usize| if n == 1 { "1 comment".to_string() } else { format!("{n} comments") };
    let mut out = json!({ "hookEventName": "PreToolUse" });
    match decision {
        Decision::Release => return None,
        Decision::Approve => {
            out["permissionDecision"] = "allow".into();
            // Claude Code skips its own prompt only when the input comes back.
            // It reads the plan from the file again, so edits are picked up.
            out["updatedInput"] = tool_input.clone();
            let mut context = Vec::new();
            if let Some((n, lines)) = comments {
                let mut how = "Follow them as you carry out the plan.".to_string();
                if store.annotations.iter().any(|a| sends(a) && !a.is_decision()) {
                    how.push_str(&format!(" Call resolve_annotation(path: \"{path}\", id, note) on each comment once it is done."));
                }
                if store.annotations.iter().any(|a| sends(a) && a.is_decision()) {
                    how.push_str(" Where the user answered a decision, their answer replaces what the plan says. If they only asked about it, go with your recommendation. Its card is already closed.");
                }
                context.push(format!("The user approved the plan in Glance and left {} on it. {how}\n{lines}", count(n)));
            }
            let mut undecided: Vec<&Annotation> = store.annotations.iter().filter(|a| a.is_undecided()).collect();
            undecided.sort_by_key(|a| a.number);
            if !undecided.is_empty() {
                let lines: Vec<String> = undecided
                    .iter()
                    .map(|a| {
                        let pick = a.options.first().map_or("your recommendation", |o| o);
                        format!("Decision {} (yours) [id {}]: {} Go with: {pick}{}", a.number, a.id, a.note, thread(a))
                    })
                    .collect();
                let unless = if undecided.iter().any(|a| a.replies.iter().any(|r| r.author == "user")) { ", unless the user's replies say otherwise" } else { "" };
                context.push(format!("The user approved the plan in Glance without answering these, so go with your recommendation{unless}:\n{}", lines.join("\n")));
            }
            if !context.is_empty() {
                out["additionalContext"] = context.join("\n\n").into();
            }
        }
        Decision::SendBack => {
            let edited = shown.trim() != text.trim();
            let differs = tool_input.get("plan").and_then(Value::as_str).is_some_and(|p| p.trim() != text.trim());
            let mut reason = match &comments {
                Some((n, lines)) => format!("The user read the plan in Glance and sent it back with {}.\n{lines}", count(*n)),
                None => "The user read the plan in Glance and sent it back.".to_string(),
            };
            if edited {
                reason.push_str(&format!("\nThey also edited the plan file, so read {path} again before you change it, and keep their edits."));
            } else if differs {
                reason.push_str(&format!("\nGlance has moved your last replies out of the plan file, so read {path} again before you change it."));
            }
            reason.push_str("\nRevise the plan file, then submit the plan again.");
            if store.annotations.iter().any(|a| sends(a) && a.is_decision() && glance_lib::plan_cards::is_from_plan(a)) {
                reason.push_str(&format!(
                    " Work each answered decision into the plan and take it out of \"{}\"; its card clears when you submit.",
                    glance_lib::plan_cards::DECISIONS_HEADING
                ));
            }
            if store.annotations.iter().any(|a| sends(a) && !(a.is_picked() && glance_lib::plan_cards::is_from_plan(a))) {
                reason.push_str(&format!(
                    " Answer the rest in the plan file, not with a Glance tool, which would stop to ask the user's permission each time: end the plan with a section headed exactly `## {}`, with one bullet per comment. Write `- <number> (done): <what you changed>` for one you dealt with, or `- <number>: <answer>` for a question, and keep a decision or risk they asked about in the plan. Glance moves these onto the comments and takes the section out.",
                    glance_lib::plan_cards::REPLIES_HEADING
                ));
            }
            reason.push_str(" Change the plan with your file editing tool, not a shell command, which would ask too.");
            out["permissionDecision"] = "deny".into();
            out["permissionDecisionReason"] = reason.into();
        }
    }
    Some(json!({ "hookSpecificOutput": out }))
}

/// 30 s inside the hook's 1,800 s `timeout`, so Glance gives the plan back
/// itself rather than being cut off.
const PLAN_LIMITS: glance_lib::plan::Limits = glance_lib::plan::Limits {
    ack: std::time::Duration::from_secs(15),
    total: std::time::Duration::from_secs(1770),
    poll: std::time::Duration::from_millis(250),
};

/// Open `doc` in the running Glance: the app bundle this binary sits in, the
/// way `mdview` does. No session is passed, so the plan has no owner and the
/// comments on it don't also wake the session after the hook delivers them.
fn show_plan(doc: &str) -> bool {
    open_in_glance(&["--plan-review", doc])
}

/// Hand `args` to the running Glance, or start it.
fn open_in_glance(args: &[&str]) -> bool {
    let Ok(exe) = std::env::current_exe() else { return false };
    let Some(bundle) = exe.ancestors().find(|p| p.extension().is_some_and(|e| e == "app")) else { return false };
    std::process::Command::new("/usr/bin/open")
        .arg("-n")
        .arg("-a")
        .arg(bundle)
        .arg("--args")
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// Get the plan ready to show: move Claude's replies onto their comments, then
/// pin its decisions and risks. Returns the plan as the user will see it. A
/// failure only costs the cards: the plan still says the same things.
fn pin_plan_cards(doc: &str) -> String {
    let Ok(mut text) = std::fs::read_to_string(doc) else { return String::new() };
    let key = glance_lib::annotations::doc_key(doc);
    let now = now_iso8601();
    if let Some((replies, rest)) = glance_lib::plan_cards::take_replies(&text) {
        let applied = mutate_store_with_key(doc, &key, |s| glance_lib::plan_cards::apply_replies(s, &replies, &now));
        let path = std::fs::canonicalize(doc).unwrap_or_else(|_| doc.into());
        if applied == Ok(true) && glance_lib::annotations::write_atomic(&path, rest.as_bytes()).is_ok() {
            text = rest;
        }
    }
    let cards = glance_lib::plan_cards::parse(&text);
    let has_cards = read_store_with_key(doc, &key).is_ok_and(|s| s.annotations.iter().any(glance_lib::plan_cards::is_from_plan));
    if !cards.is_empty() || has_cards {
        let _ = mutate_store_with_key(doc, &key, |s| glance_lib::plan_cards::sync(s, &cards, &now));
    }
    text
}

/// The plan's comments as the user left them. An approval closes the decisions
/// under the same lock, so an answer is either in what Claude gets or refused.
fn answers(doc: &str, approved: bool) -> AnnotationStore {
    let key = glance_lib::annotations::doc_key(doc);
    if approved {
        let now = now_iso8601();
        let taken = mutate_store_with_key(doc, &key, |s| {
            let before = s.clone();
            glance_lib::plan_cards::close_decisions(s, &now);
            before
        });
        if let Ok(store) = taken {
            return store;
        }
    }
    read_store_with_key(doc, &key).unwrap_or_default()
}

/// `glance-mcp --plan`: run by the `PreToolUse` hook for `ExitPlanMode`. Holds
/// the plan while the user reviews it in Glance and prints their answer. Prints
/// nothing, leaving Claude Code's own prompt, in every other case.
fn run_plan() {
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let Some(base) = glance_lib::wake::glance_dir().filter(|b| glance_lib::wake::plan_review_enabled_in(b)) else { return };
    let Ok(event) = serde_json::from_str::<Value>(&input) else { return };
    let tool_input = &event["tool_input"];
    let Some(doc) = tool_input["planFilePath"].as_str().filter(|p| Path::new(p).is_file()) else { return };
    // SAFETY: getppid has no preconditions.
    let parent = unsafe { libc::getppid() };
    let parented = move || unsafe { libc::getppid() } == parent;
    let shown = std::cell::RefCell::new(String::new());
    let decision = glance_lib::plan::hold(&base, doc, &new_token(), || { shown.replace(pin_plan_cards(doc)); show_plan(doc) }, &pid_alive, &parented, &PLAN_LIMITS);
    let Ok(text) = std::fs::read_to_string(doc) else { return };
    let store = answers(doc, decision == glance_lib::plan::Decision::Approve);
    if let Some(out) = plan_output(decision, tool_input, doc, &shown.into_inner(), &text, &store) {
        println!("{out}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use glance_lib::annotations::{mutate_store, read_store};

    #[test]
    fn plan_answers_carry_the_comments_the_user_is_waiting_on() {
        use glance_lib::plan::Decision;
        let reply = |author: &str, text: &str| Reply { author: author.into(), text: text.into(), created_at: "t".into() };
        let text = "# Plan\n\nUse Redis.\n\nShip it.\n";
        let numbered = |id: &str, quote: &str, status: &str, n: u32| Annotation { number: n, ..ann(id, quote, status) };
        let mut answered = numbered("b", "Ship it.", "open", 2);
        answered.replies = vec![reply("claude", "Which day?")];
        let mut back = numbered("c", "Ship it.", "open", 3);
        back.replies = vec![reply("claude", "Which day?"), reply("user", "Friday")];
        let store = AnnotationStore {
            annotations: vec![back, numbered("a", "Use Redis.", "open", 1), answered, numbered("d", "Plan", "resolved", 4)],
            ..Default::default()
        };
        let input = json!({ "plan": text, "planFilePath": "/p.md" });

        let out = plan_output(Decision::SendBack, &input, "/p.md", text, text, &store).unwrap();
        let out = &out["hookSpecificOutput"];
        assert_eq!((&out["hookEventName"], &out["permissionDecision"]), (&json!("PreToolUse"), &json!("deny")));
        let reason = out["permissionDecisionReason"].as_str().unwrap();
        assert!(reason.contains("sent it back with 2 comments.\nComment 1 [id a] (line 3, on \"Use Redis.\"): note\nComment 3 [id c]"), "{reason}");
        assert!(reason.contains("  You: Which day?\n  User: Friday"), "{reason}");
        assert!(!reason.contains("[id b]") && !reason.contains("[id d]") && !reason.contains("edited the plan file"), "{reason}");

        let edited = plan_output(Decision::SendBack, &input, "/p.md", text, "# Plan\n\nmine\n", &AnnotationStore::default()).unwrap();
        let reason = edited["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap();
        assert!(reason.contains("also edited") && reason.contains("read /p.md again") && !reason.contains("Replies to your comments"), "{reason}");
        let moved = json!({ "plan": "# Plan\n\n## Replies to your comments\n- 1: ok\n", "planFilePath": "/p.md" });
        let moved = plan_output(Decision::SendBack, &moved, "/p.md", "# Plan\n", "# Plan\n", &AnnotationStore::default()).unwrap();
        let reason = moved["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap();
        assert!(!reason.contains("also edited") && reason.contains("read /p.md again"), "{reason}");

        let out = plan_output(Decision::Approve, &input, "/p.md", text, text, &store).unwrap();
        let out = &out["hookSpecificOutput"];
        assert_eq!((&out["permissionDecision"], &out["updatedInput"]), (&json!("allow"), &input));
        let context = out["additionalContext"].as_str().unwrap();
        assert!(context.contains("Comment 1 [id a]") && context.contains("resolve_annotation(path: \"/p.md\""), "{context}");
        let out = plan_output(Decision::Approve, &input, "/p.md", text, text, &AnnotationStore::default()).unwrap();
        assert!(out["hookSpecificOutput"].get("additionalContext").is_none());

        assert_eq!(plan_output(Decision::Release, &input, "/p.md", text, text, &store), None);

        let decision = |id: &str, n: u32, replies: Vec<Reply>| Annotation {
            author: "claude".into(),
            note: "Which store?".into(),
            kind: Some("decision".into()),
            options: vec!["Redis".into(), "Postgres".into()],
            replies,
            ..numbered(id, "Use Redis.", "open", n)
        };
        let risk = Annotation { kind: Some("risk".into()), author: "claude".into(), ..numbered("r", "Ship it.", "open", 3) };
        let store = AnnotationStore {
            annotations: vec![decision("p", 1, vec![reply("user", "Postgres")]), decision("q", 2, vec![]), risk],
            ..Default::default()
        };
        let back = plan_output(Decision::SendBack, &input, "/p.md", text, text, &store).unwrap();
        let reason = back["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap();
        assert!(reason.contains("`## Replies to your comments`") && !reason.contains("resolve_annotation") && !reason.contains("Decisions for you"), "{reason}");
        let mut from_plan = decision("p", 1, vec![reply("user", "Postgres")]);
        from_plan.extra.insert("source".into(), "plan".into());
        let only_plan = AnnotationStore { annotations: vec![from_plan], ..Default::default() };
        let back = plan_output(Decision::SendBack, &input, "/p.md", text, text, &only_plan).unwrap();
        let reason = back["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap();
        assert!(!reason.contains("Replies to your comments") && reason.contains("take it out of \"Decisions for you\""), "{reason}");

        let out = plan_output(Decision::Approve, &input, "/p.md", text, text, &store).unwrap();
        let context = out["hookSpecificOutput"]["additionalContext"].as_str().unwrap();
        assert!(context.contains("left 1 comment on it"), "{context}");
        assert!(context.contains("Decision 1 (yours) [id p] (line 3, on \"Use Redis.\"): Which store?\n  User: Postgres"), "{context}");
        assert!(context.contains("without answering these, so go with your recommendation:\nDecision 2 (yours) [id q]: Which store? Go with: Redis"), "{context}");
        assert!(!context.contains("[id r]"), "{context}");
        assert!(!context.contains("resolve_annotation") && context.contains("already closed"), "{context}");
    }

    #[test]
    fn a_pick_stands_after_claude_replies_and_questions_on_cards_get_answers() {
        use glance_lib::plan::Decision;
        let input = json!({ "plan": "Use Redis.\n", "planFilePath": "/p.md" });
        let reply = |who: &str, text: &str| Reply { author: who.into(), text: text.into(), created_at: "t".into() };
        let card = |kind: &str, replies: Vec<Reply>| {
            let mut a = Annotation {
                author: "claude".into(),
                note: "Which store?".into(),
                kind: Some(kind.into()),
                options: if kind == "decision" { vec!["Redis".into(), "Postgres".into()] } else { vec![] },
                replies,
                number: 1,
                ..ann("p", "Use Redis.", "open")
            };
            a.extra.insert("source".into(), "plan".into());
            AnnotationStore { annotations: vec![a], ..Default::default() }
        };
        let run = |d: Decision, store: &AnnotationStore| plan_output(d, &input, "/p.md", "Use Redis.\n", "Use Redis.\n", store).unwrap()["hookSpecificOutput"].clone();

        let mut picked = card("decision", vec![reply("user", "Postgres"), reply("claude", "Needs a new table. Still want it?")]);
        let context = run(Decision::Approve, &picked)["additionalContext"].as_str().unwrap().to_string();
        assert!(context.contains("User: Postgres\n  You: Needs a new table") && !context.contains("without answering"), "{context}");
        glance_lib::plan_cards::close_decisions(&mut picked, "t");
        assert_eq!((picked.annotations[0].status.as_str(), picked.annotations[0].replies.len()), ("resolved", 2));

        let mut answered = card("decision", vec![reply("user", "what does that cost?"), reply("claude", "Nothing extra.")]);
        let context = run(Decision::Approve, &answered)["additionalContext"].as_str().unwrap().to_string();
        assert!(context.contains("unless the user's replies say otherwise:\nDecision 1 (yours) [id p]: Which store? Go with: Redis\n  User: what does that cost?\n  You: Nothing extra."), "{context}");
        assert!(!context.contains("left 1 comment"), "{context}");
        glance_lib::plan_cards::close_decisions(&mut answered, "t");
        assert!(answered.annotations[0].replies[2].text.contains("Unless your replies say otherwise"));

        let back = |store: &AnnotationStore| run(Decision::SendBack, store)["permissionDecisionReason"].as_str().unwrap().to_string();
        let pick = back(&card("decision", vec![reply("user", "Postgres")]));
        assert!(pick.contains("take it out of") && !pick.contains("Replies to your comments"), "{pick}");
        let risk = back(&card("risk", vec![reply("user", "how would we roll back?")]));
        assert!(risk.contains("`## Replies to your comments`") && !risk.contains("take it out of"), "{risk}");
        let asked = back(&card("decision", vec![reply("user", "what does that cost?")]));
        assert!(asked.contains("take it out of") && asked.contains("`## Replies to your comments`"), "{asked}");
    }

    #[test]
    fn card_args_accept_a_decision_with_options_and_reject_the_rest() {
        let ok = card_args(&json!({ "kind": "decision", "options": ["Redis", " Postgres "] })).unwrap();
        assert_eq!(ok, (Some("decision".to_string()), vec!["Redis".to_string(), "Postgres".to_string()]));
        assert_eq!(card_args(&json!({})).unwrap(), (None, vec![]));
        assert_eq!(card_args(&json!({ "kind": "risk" })).unwrap(), (Some("risk".to_string()), vec![]));
        for bad in [
            json!({ "kind": "question" }),
            json!({ "kind": "decision" }),
            json!({ "kind": "decision", "options": ["only"] }),
            json!({ "kind": "decision", "options": ["a", "b", "c", "d", "e"] }),
            json!({ "kind": "decision", "options": ["a", "a"] }),
            json!({ "kind": "decision", "options": ["a", " "] }),
            json!({ "kind": "decision", "options": "a" }),
            json!({ "kind": "risk", "options": ["a", "b"] }),
            json!({ "options": ["a", "b"] }),
        ] {
            assert!(card_args(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn plan_card_instructions_follow_the_plan_review_switch() {
        assert!(initialize_result(true, false)["instructions"].as_str().unwrap().contains("ExitPlanMode"));
        for h in [glance_lib::plan_cards::DECISIONS_HEADING, glance_lib::plan_cards::RISKS_HEADING] {
            assert!(PLAN_CARD_INSTRUCTIONS.contains(&format!("`## {h}`")));
        }
        let neither = initialize_result(false, false)["instructions"].as_str().unwrap().to_string();
        assert!(neither.contains("`changed`") && !neither.contains("ExitPlanMode") && !neither.contains("debrief"));
        let only_debriefs = initialize_result(false, true)["instructions"].as_str().unwrap().to_string();
        assert!(only_debriefs.contains("`debrief`") && !only_debriefs.contains("ExitPlanMode"));
        let both = initialize_result(true, true)["instructions"].as_str().unwrap().len();
        assert!(both < 2048, "Claude Code before 2.1.296 cuts instructions at 2,048 characters: {both}");
    }

    #[test]
    #[serial_test::serial]
    fn debrief_writes_the_doc_and_reports_its_decisions() {
        let home = fresh_home("debrief");
        let args = json!({
            "title": "Slow search", "outcome": "The index is rebuilt on every query.",
            "decisions": [{ "question": "Where should it live?", "context": "It is in memory today.", "options": ["SQLite", "JSON"] }],
            "claims": [{ "claim": "It takes 2 s.", "basis": "checked", "evidence": "`cargo bench`" }]
        });
        let call = |args: &Value| handle_in(&home, "tools/call", &json!({ "name": "debrief", "arguments": args })).unwrap().unwrap();
        let out = tool_json(&call(&args));
        let path = out["path"].as_str().unwrap();
        assert!(std::fs::read_to_string(path).unwrap().contains("Where should it live?"));
        assert_eq!(out["decisions"], json!([{ "number": 1, "question": "Where should it live?" }]));
        assert_eq!(out["opened"], false, "the test binary isn't in an app bundle");
        let listed = tool_json(&handle_in(&home, "tools/call", &json!({ "name": "list_annotations", "arguments": { "path": path } })).unwrap().unwrap());
        assert_eq!(listed[0]["kind"], "decision");

        let mut plain = args.clone();
        plain["decisions"] = json!([]);
        let path = tool_json(&call(&plain))["path"].as_str().unwrap().to_string();
        let elsewhere = home.join("project");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let list = |path: &str| handle_in(&elsewhere, "tools/call", &json!({ "name": "list_annotations", "arguments": { "path": path } })).unwrap().unwrap();
        assert_eq!(tool_json(&list(&path)), json!([]), "a debrief with no cards is still in scope");
        let private = home.join("private.md");
        std::fs::write(&private, "x").unwrap();
        assert_eq!(list(&private.to_string_lossy())["isError"], true);

        let mut bad = args.clone();
        bad["claims"][0]["basis"] = "sure".into();
        let err = call(&bad);
        assert_eq!(err["isError"], true);
        assert!(err["content"][0]["text"].as_str().unwrap().contains("unknown variant"), "{err}");
    }

    #[test]
    fn the_live_session_owns_a_debrief_and_nothing_else() {
        use glance_lib::wake::{owner_in, record_owner_in};
        let base = std::env::temp_dir().join(format!("glance-test-mcp-own-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("debriefs")).unwrap();
        let doc = base.join("debriefs/a.md").to_string_lossy().into_owned();
        let other = base.join("b.md").to_string_lossy().into_owned();
        for p in [&doc, &other] {
            std::fs::write(p, "x").unwrap();
            record_owner_in(&base, p, "before-clear").unwrap();
        }
        let result = |path: &str| json!({ "path": path, "opened": true }).to_string();
        let event = |response: Value| json!({ "session_id": "live", "tool_response": response }).to_string();

        for response in [
            json!([{ "type": "text", "text": result(&doc) }]),
            json!({ "content": [{ "type": "text", "text": result(&doc) }] }),
            json!(result(&doc)),
        ] {
            record_owner_in(&base, &doc, "before-clear").unwrap();
            own_debrief(&base, &event(response.clone()));
            assert_eq!(owner_in(&base, &doc).as_deref(), Some("live"), "{response}");
        }
        own_debrief(&base, &event(json!(result(&other))));
        assert_eq!(owner_in(&base, &other).as_deref(), Some("before-clear"), "not a debrief");
        for input in ["", "{}", r#"{"session_id":"live"}"#, r#"{"session_id":"live","tool_response":"plain"}"#] {
            assert_eq!(own_debrief(&base, input), None);
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    fn ann(id: &str, quote: &str, status: &str) -> Annotation {
        Annotation {
            id: id.into(),
            quote: quote.into(),
            prefix: "".into(),
            suffix: "".into(),
            line_hint: LineHint { start: 1, end: 1 },
            note: "note".into(),
            status: status.into(),
            author: "user".into(),
            created_at: "t".into(),
            number: 0,
            resolved_by: None,
            resolved_at: None,
            replies: Vec::new(),
            kind: None,
            options: Vec::new(),
            extra: Default::default(),
        }
    }

    fn guard_event(file: &str) -> String {
        json!({ "hook_event_name": "PreToolUse", "tool_name": "Edit", "tool_input": { "file_path": file } }).to_string()
    }

    #[test]
    fn guard_refuses_only_a_marked_doc_with_a_live_pid() {
        let base = std::env::temp_dir().join(format!("glance-test-mcp-guard-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let base = std::fs::canonicalize(&base).unwrap();
        let doc = base.join("plan.md");
        std::fs::write(&doc, "x").unwrap();
        let doc = doc.to_string_lossy().into_owned();
        let other = base.join("other.md").to_string_lossy().into_owned();

        assert_eq!(guard_message(&base, &guard_event(&doc), pid_alive), None, "unmarked doc");
        glance_lib::wake::set_unsaved_in(&base, &doc, true).unwrap();
        let msg = guard_message(&base, &guard_event(&doc), pid_alive).expect("marked doc, live pid");
        assert_eq!(
            msg,
            format!("The user has unsaved changes to {doc} in Glance. Don't edit it now: reply on the comment card with list_annotations / reply_annotation, and make the edit after they save.")
        );
        assert_eq!(guard_message(&base, &guard_event(&other), pid_alive), None, "other doc");
        assert_eq!(guard_message(&base, &guard_event(&doc), |_| false), None, "dead pid");
        assert_eq!(guard_message(&base, "not json", pid_alive), None);
        assert_eq!(guard_message(&base, r#"{"tool_input":{}}"#, pid_alive), None, "no file_path");
        assert_eq!(guard_message(&base, r#"{"tool_input":{"file_path":""}}"#, pid_alive), None);
        assert_eq!(guard_message(&base, r#"{"tool_input":{"file_path":7}}"#, pid_alive), None);
        assert_eq!(guard_message(&base, "", pid_alive), None);
        let _ = std::fs::remove_dir_all(&base);
    }

    fn wake_base(name: &str) -> (PathBuf, String) {
        let base = std::env::temp_dir().join(format!("glance-test-mcp-wait-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let base = std::fs::canonicalize(&base).unwrap();
        let doc = base.join("design.md");
        std::fs::write(&doc, "x").unwrap();
        (base, doc.to_string_lossy().into_owned())
    }

    fn ev(doc: &str, kind: &str, number: Option<u64>) -> Value {
        let mut e = json!({ "doc": doc, "kind": kind });
        if let Some(n) = number {
            e["number"] = n.into();
        }
        e
    }

    #[test]
    fn wake_lines_name_each_doc_once() {
        let d = "/p/design.md";
        let lines = wake_lines(&[ev(d, "save", None), ev(d, "comment", Some(3)), ev(d, "comment", Some(4))]);
        assert_eq!(
            lines,
            vec!["Glance: the user saved design.md; new comments 3, 4 on design.md (/p/design.md). Read them with list_annotations and answer in Glance."]
        );
        let lines = wake_lines(&[ev(d, "save", None), ev(d, "save", None), ev("/p/b.md", "reply", Some(2)), ev("/p/b.md", "reply", Some(2))]);
        assert_eq!(
            lines,
            vec![
                "Glance: the user saved design.md (/p/design.md). Check what changed and answer in Glance.",
                "Glance: new replies on comment 2 on b.md (/p/b.md). Read them with list_annotations and answer in Glance.",
            ]
        );
        assert_eq!(
            wake_lines(&[ev(d, "comment", Some(1))]),
            vec!["Glance: new comment 1 on design.md (/p/design.md). Read them with list_annotations and answer in Glance."]
        );
        assert_eq!(
            wake_lines(&[ev(d, "comment", None), ev(d, "comment", Some(5))]),
            vec!["Glance: new comments on design.md (/p/design.md). Read them with list_annotations and answer in Glance."]
        );
        assert!(wake_lines(&[json!({"kind": "save"}), ev(d, "other", None)]).is_empty());
    }

    const QUICK: std::time::Duration = std::time::Duration::from_millis(20);

    #[test]
    fn wait_exits_at_once_when_off_or_nothing_is_owned() {
        use glance_lib::wake::{read_waiter_in, record_owner_in, set_wake_enabled_in};
        let (base, doc) = wake_base("idle");
        let limit = std::time::Duration::from_secs(5);
        let t = std::time::Instant::now();
        assert_eq!(wait_for_events(&base, "s1", 1, &|| true, limit, QUICK, QUICK), None, "owns nothing");
        assert_eq!(read_waiter_in(&base, "s1"), None, "no waiter file written");
        record_owner_in(&base, &doc, "s1").unwrap();
        set_wake_enabled_in(&base, false).unwrap();
        assert_eq!(wait_for_events(&base, "s1", 1, &|| true, limit, QUICK, QUICK), None, "toggle off");
        assert!(t.elapsed() < std::time::Duration::from_secs(1));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn wait_wakes_on_an_event_then_marks_the_session_busy() {
        use glance_lib::wake::{append_event_in, read_waiter_in, record_owner_in, EventKind, Waiter};
        let (base, doc) = wake_base("wake");
        record_owner_in(&base, &doc, "s1").unwrap();
        let writer = {
            let (base, doc) = (base.clone(), doc.clone());
            std::thread::spawn(move || {
                // Wait for the waiter to register, then save and comment.
                while !matches!(read_waiter_in(&base, "s1"), Some(Waiter::Waiting { .. })) {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                append_event_in(&base, &doc, EventKind::Save, None).unwrap();
                append_event_in(&base, &doc, EventKind::Comment, Some(3)).unwrap();
            })
        };
        let lines = wait_for_events(&base, "s1", 77, &|| true, std::time::Duration::from_secs(10), QUICK, std::time::Duration::from_millis(200));
        writer.join().unwrap();
        assert_eq!(
            lines,
            Some(vec![format!("Glance: the user saved design.md; new comment 3 on design.md ({doc}). Read them with list_annotations and answer in Glance.")])
        );
        assert_eq!(read_waiter_in(&base, "s1"), Some(Waiter::Busy));
        // Delivered once: nothing is left for the next prompt.
        assert!(pending_wake_lines(&base, "s1").is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn events_while_nobody_waits_reach_the_next_waiter_once() {
        use glance_lib::wake::{append_event_in, record_owner_in, EventKind};
        let (base, doc) = wake_base("backlog");
        record_owner_in(&base, &doc, "s1").unwrap();
        append_event_in(&base, &doc, EventKind::Comment, Some(1)).unwrap();
        let limit = std::time::Duration::from_secs(5);
        assert_eq!(wait_for_events(&base, "s1", 1, &|| true, limit, QUICK, QUICK).map(|l| l.len()), Some(1));
        // Nothing new: the next waiter waits out its limit.
        let t = std::time::Instant::now();
        assert_eq!(wait_for_events(&base, "s1", 1, &|| true, std::time::Duration::from_millis(150), QUICK, QUICK), None);
        assert!(t.elapsed() >= std::time::Duration::from_millis(150));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_prompt_cancels_the_waiter_and_takes_its_events() {
        use glance_lib::wake::{append_event_in, read_waiter_in, record_owner_in, EventKind, Waiter};
        let (base, doc) = wake_base("prompt");
        record_owner_in(&base, &doc, "s1").unwrap();
        let waiter = {
            let base = base.clone();
            std::thread::spawn(move || wait_for_events(&base, "s1", 1, &|| true, std::time::Duration::from_secs(10), QUICK, QUICK))
        };
        while !matches!(read_waiter_in(&base, "s1"), Some(Waiter::Waiting { .. })) {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        // The prompt lands first: it cancels the waiter, then the event comes in.
        assert!(pending_wake_lines(&base, "s1").is_empty());
        assert_eq!(read_waiter_in(&base, "s1"), Some(Waiter::Busy));
        assert_eq!(waiter.join().unwrap(), None);
        append_event_in(&base, &doc, EventKind::Save, None).unwrap();
        // Interrupted: the prompt after it still delivers, and is busy again.
        glance_lib::wake::end_turn_in(&base, "s1", std::time::SystemTime::now()).unwrap();
        assert_eq!(pending_wake_lines(&base, "s1").len(), 1, "the next prompt delivers it");
        assert_eq!(read_waiter_in(&base, "s1"), Some(Waiter::Busy));
        assert!(pending_wake_lines(&base, "s1").is_empty());
        // A newer waiter replaces an older one.
        let old = {
            let base = base.clone();
            std::thread::spawn(move || wait_for_events(&base, "s1", 1, &|| true, std::time::Duration::from_secs(10), QUICK, QUICK))
        };
        while !matches!(read_waiter_in(&base, "s1"), Some(Waiter::Waiting { .. })) {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let new = {
            let base = base.clone();
            std::thread::spawn(move || wait_for_events(&base, "s1", 2, &|| true, std::time::Duration::from_millis(300), QUICK, QUICK))
        };
        assert_eq!(old.join().unwrap(), None);
        assert_eq!(new.join().unwrap(), None);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn an_orphaned_waiter_exits_without_taking_events() {
        use glance_lib::wake::{append_event_in, record_owner_in, EventKind};
        let (base, doc) = wake_base("orphan");
        record_owner_in(&base, &doc, "s1").unwrap();
        append_event_in(&base, &doc, EventKind::Save, None).unwrap();
        let limit = std::time::Duration::from_secs(5);
        assert_eq!(wait_for_events(&base, "s1", 1, &|| false, limit, QUICK, QUICK), None);
        assert_eq!(pending_wake_lines(&base, "s1").len(), 1, "the event is still there");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn event_session_accepts_only_valid_ids() {
        assert_eq!(event_session(r#"{"session_id":"abc-1"}"#).as_deref(), Some("abc-1"));
        assert_eq!(event_session(r#"{"session_id":"../x"}"#), None);
        assert_eq!(event_session(r#"{"session_id":5}"#), None);
        assert_eq!(event_session("nope"), None);
    }

    #[test]
    fn pid_alive_sees_this_process_and_rejects_impossible_pids() {
        assert!(pid_alive(std::process::id()));
        assert!(!pid_alive(0), "kill(0, 0) would test the process group");
        assert!(!pid_alive(u32::MAX));
        assert!(!pid_alive(i32::MAX as u32));
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert!(!pid_alive(pid), "a reaped child is gone");
    }

    fn store_of(anns: Vec<Annotation>) -> AnnotationStore {
        AnnotationStore { doc_path: "/d.md".into(), annotations: anns, ..Default::default() }
    }

    #[test]
    fn build_views_defaults_to_open_only_and_resolves_lines() {
        let store = store_of(vec![ann("a", "hello", "open"), ann("b", "x", "resolved")]);
        let views = build_views(&store, "hello world\n", None);
        assert_eq!(views.len(), 1);
        assert_eq!(views[0].id, "a");
        assert_eq!(views[0].line_start, Some(1));
        assert_eq!(views[0].anchor, "exact"); // prefix="" suffix="" → full==quote → exact match
    }

    #[test]
    fn build_views_all_includes_resolved() {
        let store = store_of(vec![ann("a", "hello", "open"), ann("b", "x", "resolved")]);
        let views = build_views(&store, "hello x\n", Some("all"));
        assert_eq!(views.len(), 2);
    }

    #[test]
    fn build_views_carries_number_and_sorts_by_it() {
        let mut second = ann("b", "hello", "open");
        second.number = 2;
        let mut first = ann("a", "hello", "open");
        first.number = 1;
        let store = store_of(vec![second, first]);
        let views = build_views(&store, "hello world\n", None);
        let nums: Vec<u32> = views.iter().map(|v| v.number).collect();
        assert_eq!(nums, vec![1, 2]);
        assert_eq!(views[0].id, "a");
        let json = serde_json::to_value(&views[0]).unwrap();
        assert_eq!(json["number"], 1);
    }

    #[test]
    fn apply_resolve_sets_status_and_records_claude() {
        let mut store = store_of(vec![ann("a", "hello", "open")]);
        assert_eq!(apply_resolve(&mut store, "a", None), ResolveOutcome::Resolved);
        let a = &store.annotations[0];
        assert_eq!(a.status, "resolved");
        assert_eq!(a.resolved_by.as_deref(), Some("claude"));
        assert_eq!(a.resolved_at.as_ref().map(|t| t.len()), Some(20));
        assert!(a.resolved_at.as_deref().unwrap().ends_with('Z'));
        assert!(a.replies.is_empty());
        assert_eq!(apply_resolve(&mut store, "missing", None), ResolveOutcome::NotFound);
    }

    #[test]
    fn apply_resolve_leaves_an_already_resolved_annotation_alone() {
        let mut done = ann("u1", "hello", "resolved");
        done.resolved_by = Some("user".into());
        done.resolved_at = Some("2026-01-02T00:00:00Z".into());
        let mut store = store_of(vec![done]);
        let before = store.clone();
        assert_eq!(
            apply_resolve(&mut store, "u1", Some("I changed it")),
            ResolveOutcome::AlreadyResolved { by: Some("user".into()), at: Some("2026-01-02T00:00:00Z".into()) }
        );
        assert_eq!(store, before);
    }

    #[test]
    #[serial_test::serial]
    fn resolve_tool_reports_who_already_resolved_and_writes_nothing() {
        let home = fresh_home("already");
        let doc = home.join("doc.md").to_string_lossy().into_owned();
        std::fs::write(&doc, NINE).unwrap();
        let mut done = ann("u1", "l1", "resolved");
        done.resolved_by = Some("user".into());
        done.resolved_at = Some("2026-01-02T00:00:00Z".into());
        mutate_store(&doc, |s| s.annotations.push(done.clone())).unwrap();
        let store_path = glance_lib::annotations::store_path_for(&doc).unwrap();
        let on_disk = std::fs::read_to_string(&store_path).unwrap();
        let out = call_in(&home, "resolve_annotation", &json!({ "path": doc, "id": "u1", "note": "done" })).unwrap();
        let res = tool_json(&out);
        assert_eq!(res["alreadyResolved"], true);
        assert_eq!(res["resolvedBy"], "user");
        assert!(res["message"].as_str().unwrap().contains("Already resolved by user"));
        assert_eq!(std::fs::read_to_string(&store_path).unwrap(), on_disk);
    }

    #[test]
    fn apply_resolve_with_note_appends_claude_reply_then_resolves() {
        let mut store = store_of(vec![ann("a", "hello", "open")]);
        assert_eq!(apply_resolve(&mut store, "a", Some("Cut the cap to 5 min; batch keeps 10")), ResolveOutcome::Resolved);
        let a = &store.annotations[0];
        assert_eq!(a.status, "resolved");
        assert_eq!(a.replies.len(), 1);
        assert_eq!(a.replies[0].author, "claude");
        assert_eq!(a.replies[0].text, "Cut the cap to 5 min; batch keeps 10");
        assert_eq!(a.replies[0].created_at, a.resolved_at.clone().unwrap());
        // An empty or whitespace note is not a reply.
        let mut store = store_of(vec![ann("b", "hello", "open")]);
        assert_eq!(apply_resolve(&mut store, "b", Some("   ")), ResolveOutcome::Resolved);
        assert!(store.annotations[0].replies.is_empty());
    }

    #[test]
    fn apply_claude_reply_appends_and_leaves_status_open() {
        let mut store = store_of(vec![ann("a", "hello", "open")]);
        assert!(apply_claude_reply(&mut store, "a", "Which section did you mean?"));
        let a = &store.annotations[0];
        assert_eq!(a.status, "open");
        assert_eq!(a.resolved_by, None);
        assert_eq!(a.replies.len(), 1);
        assert_eq!(a.replies[0].author, "claude");
        assert_eq!(a.replies[0].text, "Which section did you mean?");
        assert!(!apply_claude_reply(&mut store, "missing", "x"));
    }

    #[test]
    fn view_json_includes_replies() {
        let open = ann("a", "hello", "open");
        let json = serde_json::to_value(view_of(&open, "hello\n")).unwrap();
        assert_eq!(json["replies"], json!([]));
        let mut threaded = ann("b", "hello", "open");
        threaded.replies.push(Reply { author: "claude".into(), text: "why?".into(), created_at: "2026-09-01T00:00:00Z".into() });
        let json = serde_json::to_value(view_of(&threaded, "hello\n")).unwrap();
        assert_eq!(json["replies"], json!([{ "author": "claude", "text": "why?", "createdAt": "2026-09-01T00:00:00Z" }]));
    }

    #[test]
    fn tool_schemas_list_reply_and_resolve_note() {
        let schemas = tool_schemas();
        let names: Vec<&str> = schemas.as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert!(names.contains(&"reply_annotation"));
        let resolve = schemas.as_array().unwrap().iter().find(|t| t["name"] == "resolve_annotation").unwrap();
        assert_eq!(resolve["inputSchema"]["properties"]["note"]["type"], "string");
        assert_eq!(resolve["inputSchema"]["required"], json!(["path", "id"]));
        let reply = schemas.as_array().unwrap().iter().find(|t| t["name"] == "reply_annotation").unwrap();
        assert_eq!(reply["inputSchema"]["required"], json!(["path", "id", "text"]));
    }

    #[test]
    fn view_carries_resolution_fields_only_when_present() {
        let open = ann("a", "hello", "open");
        let json = serde_json::to_value(view_of(&open, "hello\n")).unwrap();
        assert!(json.get("resolvedBy").is_none());
        let mut done = ann("b", "hello", "resolved");
        done.resolved_by = Some("claude".into());
        done.resolved_at = Some("2026-09-01T00:00:00Z".into());
        let json = serde_json::to_value(view_of(&done, "hello\n")).unwrap();
        assert_eq!(json["resolvedBy"], "claude");
        assert_eq!(json["resolvedAt"], "2026-09-01T00:00:00Z");
    }

    #[test]
    fn handle_ping_returns_empty_ok() {
        let result = handle("ping", &json!({}), None);
        assert!(matches!(result, Some(Ok(_))), "ping must return Some(Ok(_))");
        if let Some(Ok(v)) = result {
            assert_eq!(v, json!({}));
        }
    }

    const NINE: &str = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\n";

    fn strs(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn context_around_middle_of_file() {
        let c = context_around(NINE, 5, 5, 3);
        assert_eq!(c.before, strs(&["l2", "l3", "l4"]));
        assert_eq!(c.after, strs(&["l6", "l7", "l8"]));
        // Multi-line range: context hugs both ends.
        let c = context_around(NINE, 4, 6, 3);
        assert_eq!(c.before, strs(&["l1", "l2", "l3"]));
        assert_eq!(c.after, strs(&["l7", "l8", "l9"]));
    }

    #[test]
    fn context_around_first_line_has_nothing_before() {
        let c = context_around(NINE, 1, 1, 3);
        assert!(c.before.is_empty());
        assert_eq!(c.after, strs(&["l2", "l3", "l4"]));
        let c = context_around(NINE, 2, 2, 3);
        assert_eq!(c.before, strs(&["l1"]));
    }

    #[test]
    fn context_around_last_line_has_nothing_after() {
        let c = context_around(NINE, 9, 9, 3);
        assert_eq!(c.before, strs(&["l6", "l7", "l8"]));
        assert!(c.after.is_empty());
        let c = context_around(NINE, 8, 8, 3);
        assert_eq!(c.after, strs(&["l9"]));
    }

    #[test]
    fn context_around_short_file_clamps_both_sides() {
        let c = context_around("a\nb\n", 1, 1, 3);
        assert!(c.before.is_empty());
        assert_eq!(c.after, strs(&["b"]));
        let c = context_around("a\nb\n", 2, 2, 3);
        assert_eq!(c.before, strs(&["a"]));
        assert!(c.after.is_empty());
        // Range past the end of the file must not panic.
        let c = context_around("a\n", 7, 9, 3);
        assert_eq!(c.before, strs(&["a"]));
        assert!(c.after.is_empty());
    }

    #[test]
    fn context_around_huge_end_does_not_overflow() {
        let c = context_around(NINE, 5, usize::MAX, 3);
        assert_eq!(c.before, strs(&["l2", "l3", "l4"]));
        assert!(c.after.is_empty());
        let c = context_around(NINE, usize::MAX, usize::MAX, 3);
        assert_eq!(c.before, strs(&["l7", "l8", "l9"]));
    }

    #[test]
    fn line_hint_arg_accepts_only_sane_ranges() {
        let parse = |v: Value| line_hint_arg(Some(&v), 9);
        assert_eq!(parse(json!({ "start": 2 })), Ok(Some(LineHint { start: 2, end: 2 })));
        assert_eq!(parse(json!({ "start": 2, "end": 9 })), Ok(Some(LineHint { start: 2, end: 9 })));
        assert_eq!(parse(Value::Null), Ok(None));
        assert_eq!(line_hint_arg(None, 9), Ok(None));
        for bad in [
            json!({ "start": -3 }),
            json!({ "start": 0 }),
            json!({ "start": 7, "end": 2 }),
            json!({ "start": 2, "end": 10 }),
            json!({ "start": 2, "end": 18446744073709551615u64 }),
            json!({ "start": 9223372036854775808u64 }),
            json!({ "start": 2.5 }),
            json!({ "start": "2" }),
            json!({ "end": 3 }),
            json!(3),
        ] {
            let err = parse(bad.clone()).unwrap_err();
            assert!(err.contains("lineHint"), "{bad}: {err}");
        }
    }

    #[test]
    #[serial_test::serial]
    fn get_annotation_survives_a_stored_hint_end_near_u64_max() {
        let home = fresh_home("huge-hint");
        let doc = home.join("doc.md").to_string_lossy().into_owned();
        std::fs::write(&doc, NINE).unwrap();
        let mut a = ann("big", "GONE", "open");
        a.line_hint = LineHint { start: 2, end: usize::MAX };
        mutate_store(&doc, |s| s.annotations.push(a.clone())).unwrap();
        let out = call_in(&home, "get_annotation", &json!({ "path": doc, "id": "big" })).unwrap();
        let detail = tool_json(&out);
        assert_eq!(detail["anchor"], "drifted");
        assert_eq!((detail["lineStart"].as_u64(), detail["lineEnd"].as_u64()), (Some(2), Some(10)));
        assert_eq!(detail["context"]["before"], json!(["l1"]));
    }

    #[test]
    fn detail_of_orphaned_has_no_context() {
        let mut a = ann("a", "NOTINTEXTEVER", "open");
        a.line_hint = LineHint { start: 99, end: 99 };
        let json = serde_json::to_value(detail_of(&a, "hello world\n")).unwrap();
        assert_eq!(json["anchor"], "orphaned");
        assert_eq!(json["context"], Value::Null);
        // Anchored: the view's fields are flattened next to `context`.
        let json = serde_json::to_value(detail_of(&ann("b", "l5", "open"), NINE)).unwrap();
        assert_eq!(json["id"], "b");
        assert_eq!(json["lineStart"], 5);
        assert_eq!(json["context"]["before"], json!(["l2", "l3", "l4"]));
        assert_eq!(json["context"]["after"], json!(["l6", "l7", "l8"]));
    }

    #[test]
    #[serial_test::serial]
    fn get_annotation_tool_returns_context_from_disk() {
        let home = "/tmp/glance-test-mcp-context";
        let _ = std::fs::remove_dir_all(home);
        std::env::set_var("HOME", home);
        std::fs::create_dir_all(home).unwrap();
        let doc = format!("{home}/doc.md");
        std::fs::write(&doc, NINE).unwrap();
        mutate_store(&doc, |s| s.annotations.push(ann("mid", "l5", "open"))).unwrap();

        let out = call_in(&home, "get_annotation", &json!({ "path": doc, "id": "mid" })).unwrap();
        let payload: Value = serde_json::from_str(out["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(payload["id"], "mid");
        assert_eq!(payload["lineStart"], 5);
        assert_eq!(payload["lineEnd"], 5);
        assert_eq!(payload["context"]["before"], json!(["l2", "l3", "l4"]));
        assert_eq!(payload["context"]["after"], json!(["l6", "l7", "l8"]));

        // list_annotations is unchanged: no context field.
        let out = call_in(&home, "list_annotations", &json!({ "path": doc })).unwrap();
        let list: Value = serde_json::from_str(out["content"][0]["text"].as_str().unwrap()).unwrap();
        assert!(list[0].get("context").is_none());
    }

    #[test]
    #[serial_test::serial]
    fn add_annotation_tool_creates_claude_pointers_and_rejects_missing_quotes() {
        let home = "/tmp/glance-test-mcp-add";
        let _ = std::fs::remove_dir_all(home);
        std::env::set_var("HOME", home);
        std::fs::create_dir_all(home).unwrap();
        let doc = format!("{home}/doc.md");
        std::fs::write(&doc, NINE).unwrap();

        let out = call_in(&home, "add_annotation", &json!({ "path": doc, "quote": "l5", "note": "see here" })).unwrap();
        let first: Value = serde_json::from_str(out["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(first["number"], 1);
        assert_eq!(first["author"], "claude");
        assert_eq!(first["note"], "see here");
        assert_eq!(first["quote"], "l5");
        assert_eq!(first["lineStart"], 5);
        assert_eq!(first["anchor"], "exact");
        assert_eq!(first["id"].as_str().unwrap().len(), 8);

        let out = call_in(&home, "add_annotation", &json!({ "path": doc, "quote": "l7", "note": "and here" })).unwrap();
        let second: Value = serde_json::from_str(out["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(second["number"], 2);
        assert_ne!(second["id"], first["id"]);

        // The same quote and note twice in one second (a retry) still gets two ids.
        let out = call_in(&home, "add_annotation", &json!({ "path": doc, "quote": "l7", "note": "and here" })).unwrap();
        let retry: Value = serde_json::from_str(out["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_ne!(retry["id"], second["id"]);
        mutate_store(&doc, |s| s.annotations.retain(|a| a.id != retry["id"].as_str().unwrap())).unwrap();

        let store = read_store(&doc).unwrap();
        assert_eq!(store.annotations.len(), 2);
        assert!(store.annotations.iter().all(|a| a.author == "claude" && a.status == "open"));
        assert_eq!(store.annotations[0].line_hint, LineHint { start: 5, end: 5 });

        // A quote not in the file errors and writes nothing (line hint in range → "drifted").
        let err = call_in(&home, "add_annotation", &json!({ "path": doc, "quote": "NOTINTEXTEVER", "note": "x" })).unwrap_err();
        assert!(err.contains("quote not found"), "{err}");
        assert_eq!(read_store(&doc).unwrap().annotations.len(), 2);
        // A line hint past the end of the file is refused before anything is written.
        let err = call_in(&home, "add_annotation", &json!({ "path": doc, "quote": "NOTINTEXTEVER", "note": "x", "lineHint": { "start": 99 } })).unwrap_err();
        assert!(err.contains("lineHint"), "{err}");
        assert_eq!(read_store(&doc).unwrap().annotations.len(), 2);

        // list_annotations shows both, numbered.
        let out = call_in(&home, "list_annotations", &json!({ "path": doc })).unwrap();
        let list: Value = serde_json::from_str(out["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(list.as_array().unwrap().len(), 2);
        assert_eq!(list[1]["number"], 2);
    }

    #[test]
    #[serial_test::serial]
    fn reasons_for_changes_ask_nothing_until_the_user_answers() {
        let home = std::env::temp_dir().join("glance-test-mcp-reasons");
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        std::env::set_var("HOME", &home);
        let doc = home.join("d.md");
        std::fs::write(&doc, "Cap at 10.\n\nRetry twice.\n\nShip it.\n").unwrap();
        let doc = doc.to_string_lossy().into_owned();
        mutate_store(&doc, |s| push_annotation(s, ann("c1", "Cap at 20.", "open"))).unwrap();
        let open = || tool_json(&call_in(&home, "list_annotations", &json!({ "path": doc })).unwrap()).as_array().unwrap().len();
        let reasons = || read_store(&doc).unwrap().annotations.into_iter().filter(|a| a.kind.as_deref() == Some("change")).collect::<Vec<_>>();

        // A quote that isn't there, or no note, leaves the comment open.
        for (args, want) in [(json!({ "note": "n", "changed": "Cap at 30." }), "nothing was resolved"), (json!({ "changed": "Cap at 10." }), "needs a 'note'")] {
            let mut args = args;
            args["path"] = doc.clone().into();
            args["id"] = "c1".into();
            assert!(call_in(&home, "resolve_annotation", &args).unwrap_err().contains(want));
            assert_eq!(read_store(&doc).unwrap().annotations[0].status, "open");
        }
        assert!(reasons().is_empty());

        call_in(&home, "resolve_annotation", &json!({ "path": doc, "id": "c1", "note": "Halved it.", "changed": "Cap at 10." })).unwrap();
        assert_eq!(read_store(&doc).unwrap().annotations[0].status, "resolved");
        let r = reasons();
        assert_eq!((r.len(), r[0].note.as_str(), r[0].extra["answers"].as_str(), r[0].line_hint.start), (1, "Halved it.", Some("c1"), 1));
        call_in(&home, "resolve_annotation", &json!({ "path": doc, "id": "c1", "note": "Again.", "changed": "Cap at 10." })).unwrap();
        assert_eq!(reasons().len(), 1, "an already resolved comment adds no second reason");

        call_in(&home, "add_annotation", &json!({ "path": doc, "quote": "Retry twice.", "note": "The API drops one in ten.", "kind": "change" })).unwrap();
        assert_eq!((reasons().len(), open()), (2, 0));
        let store = read_store(&doc).unwrap();
        assert!(pending_lines(&home, vec![(home.clone(), store.clone())], |_| Some("Cap at 10. Retry twice.".into())).is_empty());
        assert!(plan_comments(&store, "Cap at 10. Retry twice.").is_none());

        // The user's answer makes it a comment, which later edits leave alone.
        let id = reasons()[1].id.clone();
        mutate_store(&doc, |s| apply_reply(s.annotations.iter_mut().find(|a| a.id == id).unwrap(), "user", "says who?", "t")).unwrap();
        assert_eq!(open(), 1);

        // Rewriting explained text retires the reason that no longer applies.
        std::fs::write(&doc, "Cap at 5.\n\nRetry once.\n\nShip it.\n").unwrap();
        call_in(&home, "add_annotation", &json!({ "path": doc, "quote": "Cap at 5.", "note": "Tighter.", "kind": "change" })).unwrap();
        call_in(&home, "add_annotation", &json!({ "path": doc, "quote": "Cap at 5.", "note": "Tighter still.", "kind": "change" })).unwrap();
        assert_eq!(reasons().iter().map(|a| a.note.as_str()).collect::<Vec<_>>(), ["The API drops one in ten.", "Tighter still."]);
    }

    #[test]
    #[serial_test::serial]
    fn a_reason_lands_on_the_copy_its_comment_was_about() {
        let home = std::env::temp_dir().join("glance-test-mcp-reason-copies");
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        std::env::set_var("HOME", &home);
        let path = home.join("d.md");
        std::fs::write(&path, "Retry once.\n\na\n\nRetry once.\n\nb\n\nRetry once.\n").unwrap();
        let doc = path.to_string_lossy().into_owned();
        for (id, line) in [("c5", 5), ("c9", 9)] {
            let c = Annotation { line_hint: LineHint { start: line, end: line }, ..ann(id, "Retry forever.", "open") };
            mutate_store(&doc, |s| push_annotation(s, c.clone())).unwrap();
            call_in(&home, "resolve_annotation", &json!({ "path": doc, "id": id, "note": id, "changed": "Retry once." })).unwrap();
        }
        let reasons = || {
            let text = std::fs::read_to_string(&path).unwrap();
            let all = read_store(&doc).unwrap().annotations;
            all.iter().filter(|a| a.kind.is_some()).map(|a| (a.note.clone(), resolve_anchor(&text, a).start_line.unwrap())).collect::<Vec<_>>()
        };
        assert_eq!(reasons(), [("c5".to_string(), 5), ("c9".to_string(), 9)]);

        // Explaining the same text again replaces its reason, though its line moved.
        std::fs::write(&path, "new\n\nnew\n\nCap at 10.\n").unwrap();
        mutate_store(&doc, |s| {
            s.annotations.clear();
            push_annotation(s, Annotation { kind: Some("change".into()), author: "claude".into(), ..ann("old", "Cap at 10.", "open") });
        })
        .unwrap();
        call_in(&home, "add_annotation", &json!({ "path": doc, "quote": "Cap at 10.", "note": "again", "kind": "change" })).unwrap();
        assert_eq!(reasons(), [("again".to_string(), 5)]);
    }

    #[test]
    #[serial_test::serial]
    fn damaged_store_errors_on_every_tool_and_is_left_alone() {
        let home = std::env::temp_dir().join("glance-test-mcp-damaged");
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        std::env::set_var("HOME", &home);
        let doc = home.join("doc.md").to_string_lossy().to_string();
        std::fs::write(&doc, NINE).unwrap();
        mutate_store(&doc, |s| s.annotations.push(ann("mid", "l5", "open"))).unwrap();
        let store_path = glance_lib::annotations::store_path_for(&doc).unwrap();
        let damaged = std::fs::read_to_string(&store_path).unwrap().replacen("\"prefix\"", "\"prefx\"", 1);
        std::fs::write(&store_path, &damaged).unwrap();

        for (tool, extra) in [
            ("list_annotations", json!({})),
            ("get_annotation", json!({ "id": "mid" })),
            ("resolve_annotation", json!({ "id": "mid", "note": "done" })),
            ("reply_annotation", json!({ "id": "mid", "text": "why?" })),
            ("add_annotation", json!({ "quote": "l7", "note": "x" })),
        ] {
            let mut args = extra;
            args["path"] = json!(doc);
            let err = call_in(&home, tool, &args).unwrap_err();
            assert!(err.contains("damaged"), "{tool}: {err}");
        }
        let uri = format!("glance://annotations/{doc}");
        assert!(matches!(handle_in(&home, "resources/read", &json!({ "uri": uri })), Some(Err(_))));
        assert_eq!(std::fs::read_to_string(&store_path).unwrap(), damaged);
    }

    fn fresh_home(name: &str) -> PathBuf {
        let home = std::env::temp_dir().join(format!("glance-test-mcp-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        std::env::set_var("HOME", &home);
        home
    }

    /// A tool call on a server whose project root is `dir`.
    fn call_in(dir: impl AsRef<Path>, name: &str, args: &Value) -> Result<Value, String> {
        call_tool(name, args, Some(&std::fs::canonicalize(dir).unwrap()))
    }

    fn handle_in(dir: impl AsRef<Path>, method: &str, params: &Value) -> Option<Result<Value, (i64, String)>> {
        handle(method, params, Some(&std::fs::canonicalize(dir).unwrap()))
    }

    fn tool_json(out: &Value) -> Value {
        serde_json::from_str(out["content"][0]["text"].as_str().unwrap()).unwrap()
    }

    #[test]
    #[serial_test::serial]
    fn tools_only_touch_existing_markdown_and_text_files() {
        let home = fresh_home("paths");
        let doc = home.join("doc.md");
        std::fs::write(&doc, NINE).unwrap();
        std::fs::write(home.join("secret.env"), "password=hunter2\n").unwrap();
        std::fs::write(home.join("profile"), "password=hunter2\n").unwrap();
        std::os::unix::fs::symlink(home.join("profile"), home.join("notes.md")).unwrap();
        std::fs::create_dir_all(home.join("dir.md")).unwrap();
        let p = |name: &str| home.join(name).to_string_lossy().into_owned();
        let cases = [
            (p("secret.env"), "only annotates markdown and text"),
            (p("notes.md"), "only annotates markdown and text"), // judged by the symlink's target
            (p("dir.md"), "not a file"),
            (p("missing.md"), "no such file"),
            ("doc.md".to_string(), "must be absolute"),
            ("~/missing.md".to_string(), "no such file"),
        ];
        for (path, want) in &cases {
            for tool in ["list_annotations", "get_annotation", "add_annotation", "resolve_annotation", "reply_annotation"] {
                let args = json!({ "path": path, "id": "x", "quote": "password", "note": "n", "text": "t" });
                let err = call_in(&home, tool, &args).unwrap_err();
                assert!(err.contains(want), "{tool} {path}: {err}");
            }
        }
        assert!(!home.join(".glance").exists(), "a refused path must not create a store");

        // A symlink to a doc, `~/`, `./` and `//` all reach the one store.
        std::os::unix::fs::symlink(&doc, home.join("alias.md")).unwrap();
        call_in(&home, "add_annotation", &json!({ "path": p("alias.md"), "quote": "l2", "note": "n" })).unwrap();
        for spelling in ["~/doc.md".to_string(), p("./doc.md"), format!("{}//doc.md", home.display()), p("doc.md")] {
            let out = call_in(&home, "list_annotations", &json!({ "path": spelling })).unwrap();
            assert_eq!(tool_json(&out).as_array().unwrap().len(), 1, "{spelling}");
        }
    }

    #[test]
    fn project_root_is_the_canonical_cwd_unless_it_holds_home() {
        let base = std::env::temp_dir().join(format!("glance-test-mcp-root-{}", std::process::id()));
        let home = base.join("Users/me");
        let proj = home.join("dev/proj");
        std::fs::create_dir_all(&proj).unwrap();
        let canonical = std::fs::canonicalize(&proj).unwrap();
        assert_ne!(canonical, proj); // the temp dir sits behind /var -> /private/var
        assert_eq!(project_root(&proj, Some(&home)), Some(canonical.clone()));
        assert_eq!(project_root(&proj, None), Some(canonical));
        let canonical_home = std::fs::canonicalize(&home).unwrap();
        for too_broad in [home.clone(), canonical_home, home.join("dev/.."), base.join("Users"), base.clone(), PathBuf::from("/")] {
            assert_eq!(project_root(&too_broad, Some(&home)), None, "{}", too_broad.display());
        }
        assert_eq!(project_root(Path::new("/"), None), None);
        assert_eq!(project_root(&base.join("missing"), Some(&home)), None);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    #[serial_test::serial]
    fn tools_only_reach_docs_in_the_project_or_with_glance_comments() {
        let home = fresh_home("scope");
        let s = |p: &Path| p.to_string_lossy().into_owned();
        let proj = home.join("proj");
        std::fs::create_dir_all(&proj).unwrap();
        let inside = proj.join("plan.md");
        std::fs::write(&inside, NINE).unwrap();
        std::fs::write(home.join("secrets.txt"), "l1\npassword=hunter2\nl3\n").unwrap();
        std::os::unix::fs::symlink(home.join("secrets.txt"), proj.join("leak.md")).unwrap();
        std::fs::create_dir_all(home.join("other")).unwrap();
        let other = home.join("other/notes.md");
        std::fs::write(&other, NINE).unwrap();
        // proj/link -> outside/sub, so proj/link/../x is outside/x, not proj/x.
        std::fs::create_dir_all(home.join("outside/sub")).unwrap();
        std::fs::write(home.join("outside/exists.md"), NINE).unwrap();
        std::fs::write(home.join("outside/id_rsa"), "key\n").unwrap();
        std::os::unix::fs::symlink(home.join("outside/sub"), proj.join("link")).unwrap();
        std::os::unix::fs::symlink(home.join("outside/gone.md"), proj.join("dangling.md")).unwrap();

        // Inside the project: no store needed. A missing file there is just missing.
        call_in(&proj, "add_annotation", &json!({ "path": s(&inside), "quote": "l5", "note": "n" })).unwrap();
        let err = call_in(&proj, "list_annotations", &json!({ "path": s(&proj.join("nope.md")) })).unwrap_err();
        assert!(err.contains("no such file"), "{err}");

        // Outside it with no comments: refused before the file is read or a
        // store is made, and the same answer whether or not the file exists.
        let refused = "Glance only works with documents in this project or ones with Glance comments";
        for path in [
            s(&home.join("secrets.txt")),
            s(&proj.join("leak.md")),
            s(&other),
            "~/secrets.txt".into(),
            s(&home.join("missing.md")),
            s(&proj.join("link/../exists.md")),
            s(&proj.join("link/../id_rsa")),
            s(&proj.join("link/../nope.md")),
            s(&proj.join("dangling.md")),
        ] {
            for tool in TOOL_NAMES.iter().filter(|t| **t != "debrief") {
                let args = json!({ "path": path, "id": "x", "quote": "password", "note": "n", "text": "t" });
                let err = call_in(&proj, tool, &args).unwrap_err();
                assert!(err.contains(refused), "{tool} {path}: {err}");
            }
            let uri = format!("glance://annotations/{path}");
            match handle_in(&proj, "resources/read", &json!({ "uri": uri })) {
                Some(Err((_, e))) => assert!(e.contains(refused), "{uri}: {e}"),
                other => panic!("{uri}: {other:?}"),
            }
            assert!(!glance_lib::annotations::store_path_for(&path.replace('~', &s(&home))).unwrap().exists(), "{path}");
        }

        // Opened in Glance, which writes an empty store, isn't enough: `mdview`
        // is open to the agent too. A store holding a comment is.
        glance_lib::annotations::ensure_annotation_store(s(&other)).unwrap();
        let err = call_in(&proj, "list_annotations", &json!({ "path": s(&other) })).unwrap_err();
        assert!(err.contains(refused), "{err}");
        glance_lib::annotations::add_annotation(s(&other), ann("u1", "l7", "open")).unwrap();
        let out = call_in(&proj, "add_annotation", &json!({ "path": s(&other), "quote": "l2", "note": "n" })).unwrap();
        assert_eq!(tool_json(&out)["lineStart"], 2);
        let uri = format!("glance://annotations/{}", s(&other));
        assert!(matches!(handle_in(&proj, "resources/read", &json!({ "uri": uri })), Some(Ok(_))));

        // A server started in $HOME has no project, so only opened docs are reachable.
        let root = project_root(&home, std::env::var_os("HOME").map(PathBuf::from).as_deref());
        assert_eq!(root, None);
        let fresh = home.join("fresh.md");
        std::fs::write(&fresh, NINE).unwrap();
        for path in [&fresh, &home.join("secrets.txt")] {
            let err = call_tool("list_annotations", &json!({ "path": s(path) }), root.as_deref()).unwrap_err();
            assert!(err.contains(refused), "{err}");
        }
        for path in [&inside, &other] {
            call_tool("list_annotations", &json!({ "path": s(path) }), root.as_deref()).unwrap();
        }

        // Every doc the pending hook names has a store, so its pointer always works.
        let lines = pending_lines(&home, load_stores(), |p| std::fs::read_to_string(p).ok());
        assert_eq!(lines.len(), 2, "{lines:?}");
        for line in lines {
            let doc = line.split(" on ").nth(1).and_then(|r| r.strip_suffix(". Read them with list_annotations before continuing.")).unwrap();
            call_tool("list_annotations", &json!({ "path": doc }), None).unwrap();
        }
    }

    #[test]
    #[serial_test::serial]
    fn a_link_swapped_after_the_scope_check_cant_redirect_the_store() {
        let home = fresh_home("swap");
        let proj = home.join("proj");
        std::fs::create_dir_all(proj.join("a")).unwrap();
        std::fs::create_dir_all(home.join("outside")).unwrap();
        std::fs::write(proj.join("a/x.md"), NINE).unwrap();
        std::fs::write(home.join("outside/x.md"), NINE).unwrap();
        std::os::unix::fs::symlink(proj.join("a"), proj.join("cur")).unwrap();
        let raw = proj.join("cur/x.md").to_string_lossy().into_owned();
        let doc = doc_path_arg(&raw, Some(&std::fs::canonicalize(&proj).unwrap())).unwrap();

        std::fs::remove_file(proj.join("cur")).unwrap();
        std::os::unix::fs::symlink(home.join("outside"), proj.join("cur")).unwrap();
        mutate_store_with_key(&doc.spelled, &doc.canonical, |s| s.annotations.push(ann("a", "l2", "open"))).unwrap();
        let store_of = |p: &Path| glance_lib::annotations::store_path_for(&p.to_string_lossy()).unwrap();
        assert!(store_of(&proj.join("a/x.md")).exists());
        assert!(!store_of(&home.join("outside/x.md")).exists());
        assert_eq!(read_store_with_key(&doc.spelled, &doc.canonical).unwrap().annotations.len(), 1);
    }

    fn tools_call(dir: &Path, name: Value, arguments: Value) -> Option<Result<Value, (i64, String)>> {
        handle_in(dir, "tools/call", &json!({ "name": name, "arguments": arguments }))
    }

    /// The text of a tool result that must be flagged `isError`.
    fn tool_err(dir: &Path, name: &str, arguments: Value) -> String {
        match tools_call(dir, json!(name), arguments) {
            Some(Ok(v)) => {
                assert_eq!(v["isError"], true, "{v}");
                v["content"][0]["text"].as_str().unwrap().to_string()
            }
            other => panic!("expected an isError result, got {other:?}"),
        }
    }

    #[test]
    #[serial_test::serial]
    fn tool_failures_are_is_error_results_with_accurate_messages() {
        let home = fresh_home("errors");
        let doc = home.join("doc.md").to_string_lossy().into_owned();
        std::fs::write(&doc, NINE).unwrap();

        assert!(tool_err(&home, "get_annotation", json!({ "path": doc, "id": "nope" })).contains("no annotation 'nope'"));
        assert!(tool_err(&home, "list_annotations", json!({ "path": doc, "status": "Open" })).contains("must be one of open, resolved, orphaned, all"));
        assert!(tool_err(&home, "list_annotations", json!({ "path": doc, "status": 5 })).contains("'status' must be a string"));
        assert!(tool_err(&home, "list_annotations", json!({ "path": 5 })).contains("'path' must be a string"));
        assert!(tool_err(&home, "list_annotations", json!({})).contains("missing 'path'"));
        assert!(tool_err(&home, "resolve_annotation", json!({ "path": doc, "id": "x", "note": 5 })).contains("'note' must be a string"));
        assert!(tool_err(&home, "add_annotation", json!({ "path": doc, "quote": "l1", "note": "n", "prefix": 1 })).contains("'prefix' must be a string"));
        assert!(tool_err(&home, "reply_annotation", json!({ "path": doc, "id": "x", "text": "  " })).contains("missing 'text'"));
        assert!(tool_err(&home, "list_annotations", json!("x")).contains("'arguments' must be an object"));

        // An unknown tool is a protocol error, whether or not a path came with it.
        for args in [json!({ "path": doc }), json!({})] {
            match tools_call(&home, json!("nope"), args) {
                Some(Err((code, msg))) => assert_eq!((code, msg.as_str()), (-32602, "Unknown tool: nope")),
                other => panic!("{other:?}"),
            }
        }
        assert!(matches!(handle_in(&home, "tools/call", &json!({ "arguments": {} })), Some(Err((-32602, _)))));

        // Success carries no isError flag; a null status means the default.
        let ok = tools_call(&home, json!("list_annotations"), json!({ "path": doc, "status": null })).unwrap().unwrap();
        assert!(ok.get("isError").is_none(), "{ok}");
        assert!(handle_in(&home, "tools/call", &json!({ "name": "list_annotations" })).unwrap().unwrap()["isError"] == true);
    }

    fn serve_lines(input: &[u8]) -> Vec<Value> {
        let mut out = Vec::new();
        serve(std::io::Cursor::new(input.to_vec()), &mut out, None);
        String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }

    fn ping(id: i64) -> String {
        format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}"#)
    }

    #[test]
    fn bad_bytes_and_bad_json_get_parse_errors_and_serving_continues() {
        let mut input = b"\xff\xfe garbage\n".to_vec();
        input.extend(format!("{}\n", ping(1)).bytes());
        input.extend(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\",\"x\":\"\xc3\x28\"}\n");
        input.extend(b"{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"ping\"\n");
        input.extend(format!("{}\r\n\n", ping(4)).bytes());
        input.extend(ping(5).bytes()); // no newline at EOF
        let out = serve_lines(&input);
        assert_eq!(out.len(), 6, "{out:?}");
        for i in [0, 2, 3] {
            assert_eq!(out[i]["error"]["code"], -32700, "{}", out[i]);
            assert_eq!(out[i]["id"], Value::Null);
        }
        assert_eq!((out[1]["id"].clone(), out[1]["result"].clone()), (json!(1), json!({})));
        assert_eq!(out[4]["id"], 4);
        assert_eq!(out[5]["id"], 5);
    }

    #[test]
    fn batches_client_responses_and_invalid_requests() {
        let note = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
        let out = serve_lines(format!("[{},{note},{}]\n", ping(1), ping(2)).as_bytes());
        assert_eq!(out.len(), 1);
        let ids: Vec<Value> = out[0].as_array().unwrap().iter().map(|r| r["id"].clone()).collect();
        assert_eq!(ids, vec![json!(1), json!(2)]);
        // A batch of notifications gets no answer at all.
        assert!(serve_lines(format!("[{note}]\n").as_bytes()).is_empty());
        // An invalid member is answered in place.
        let out = serve_lines(format!("[5,{}]\n", ping(8)).as_bytes());
        let answers = out[0].as_array().unwrap();
        assert_eq!((answers[0]["error"]["code"].clone(), answers[0]["id"].clone()), (json!(-32600), Value::Null));
        assert_eq!(answers[1]["id"], 8);
        assert_eq!(serve_lines(b"[]\n")[0]["error"]["code"], -32600);

        // Responses from the client are never answered.
        let responses = b"{\"jsonrpc\":\"2.0\",\"id\":99,\"result\":{}}\n{\"jsonrpc\":\"2.0\",\"id\":98,\"error\":{\"code\":1,\"message\":\"x\"}}\n";
        assert!(serve_lines(responses).is_empty());

        let out = serve_lines(b"5\n{\"jsonrpc\":\"2.0\",\"id\":7}\n{\"jsonrpc\":\"2.0\",\"id\":6,\"method\":3}\n");
        assert_eq!(out.len(), 3);
        assert_eq!((out[0]["error"]["code"].clone(), out[0]["id"].clone()), (json!(-32600), Value::Null));
        assert_eq!((out[1]["error"]["code"].clone(), out[1]["id"].clone()), (json!(-32600), json!(7)));
        assert_eq!((out[2]["error"]["code"].clone(), out[2]["id"].clone()), (json!(-32600), json!(6)));

        // Unknown method: -32601 for a request, silence for a notification.
        let out = serve_lines(b"{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"foo/bar\"}\n{\"jsonrpc\":\"2.0\",\"method\":\"foo/bar\"}\n");
        assert_eq!(out.len(), 1);
        assert_eq!(out[0]["error"]["code"], -32601);
    }

    #[test]
    fn percent_decode_handles_escapes_and_rejects_bad_ones() {
        assert_eq!(percent_decode("%2FUsers%2Fme%2Fmy%20doc.md").unwrap(), "/Users/me/my doc.md");
        assert_eq!(percent_decode("/plain/path.md").unwrap(), "/plain/path.md");
        assert_eq!(percent_decode("caf%C3%A9.md").unwrap(), "café.md");
        for bad in ["%", "%2", "%zz", "%+1x", "%FF"] {
            assert!(percent_decode(bad).is_err(), "{bad}");
        }
    }

    #[test]
    #[serial_test::serial]
    fn resources_read_decodes_the_uri_and_rejects_other_schemes() {
        let home = fresh_home("resources");
        let doc = home.join("my doc.md").to_string_lossy().into_owned();
        std::fs::write(&doc, NINE).unwrap();
        mutate_store(&doc, |s| s.annotations.push(ann("a", "l2", "open"))).unwrap();
        let encoded: String = doc.bytes().map(|b| match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'.' | b'-' | b'_' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        }).collect();
        for uri in [format!("glance://annotations/{doc}"), format!("glance://annotations/{encoded}")] {
            let out = handle_in(&home, "resources/read", &json!({ "uri": uri })).unwrap().unwrap();
            let views: Value = serde_json::from_str(out["contents"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(views.as_array().unwrap().len(), 1, "{uri}");
            assert_eq!(out["contents"][0]["uri"], uri.as_str());
        }
        for uri in [
            "file:///etc/hosts".to_string(),
            "glance://other/x.md".to_string(),
            format!("glance://annotations/{}%2", home.display()),
        ] {
            match handle_in(&home, "resources/read", &json!({ "uri": uri })) {
                Some(Err((-32602, _))) => {}
                other => panic!("{uri}: {other:?}"),
            }
        }
        assert!(matches!(handle_in(&home, "resources/read", &json!({})), Some(Err((-32602, _)))));
        // The path rules apply here too.
        let env = home.join("x.env");
        std::fs::write(&env, "k=v").unwrap();
        let uri = format!("glance://annotations/{}", env.display());
        assert!(matches!(handle_in(&home, "resources/read", &json!({ "uri": uri })), Some(Err(_))));
    }

    #[test]
    #[serial_test::serial]
    fn tools_migrate_stores_filed_under_the_callers_old_spelling() {
        let home = fresh_home("migrate");
        std::fs::create_dir_all(home.join("real")).unwrap();
        std::fs::write(home.join("real/Plan.md"), NINE).unwrap();
        std::os::unix::fs::symlink(home.join("real"), home.join("link")).unwrap();
        let dir = store_dir().unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        let legacy = |raw: &str, id: &str| {
            let p = dir.join(format!("{}.json", glance_lib::annotations::sha1_hex(raw)));
            let a = json!({ "id": id, "quote": "l4", "prefix": "", "suffix": "", "lineHint": { "start": 4, "end": 4 },
                "note": "old", "status": "open", "author": "user", "createdAt": "t", "number": 1 });
            std::fs::write(&p, json!({ "docPath": raw, "annotations": [a] }).to_string()).unwrap();
            p
        };
        // The app's (or an old glance-mcp's) raw spelling, and a literal `~/` key.
        let via_link = home.join("link/Plan.md").to_string_lossy().into_owned();
        let old_link = legacy(&via_link, "fromlink");
        let old_tilde = legacy("~/link/Plan.md", "fromtilde");
        let out = call_in(&home, "list_annotations", &json!({ "path": via_link })).unwrap();
        assert_eq!(tool_json(&out).as_array().unwrap().len(), 1);
        assert!(!old_link.exists());
        let out = call_in(&home, "list_annotations", &json!({ "path": "~/link/Plan.md" })).unwrap();
        let ids: Vec<Value> = tool_json(&out).as_array().unwrap().iter().map(|v| v["id"].clone()).collect();
        assert_eq!(ids, vec![json!("fromlink"), json!("fromtilde")]);
        assert!(!old_tilde.exists());
    }

    #[test]
    #[serial_test::serial]
    fn failed_resolve_or_reply_on_an_existing_doc_creates_nothing() {
        let home = fresh_home("noop");
        let doc = home.join("doc.md").to_string_lossy().into_owned();
        std::fs::write(&doc, NINE).unwrap();
        assert!(call_in(&home, "resolve_annotation", &json!({ "path": doc, "id": "zzz" })).unwrap_err().contains("no annotation"));
        assert!(call_in(&home, "reply_annotation", &json!({ "path": doc, "id": "zzz", "text": "hi" })).unwrap_err().contains("no annotation"));
        assert!(call_in(&home, "get_annotation", &json!({ "path": doc, "id": "zzz" })).is_err());
        assert!(!home.join(".glance").exists());
    }

    #[test]
    fn build_views_orphaned_filter_returns_unresolvable() {
        // Quote absent from text AND line_hint out of range → resolve_anchor returns "orphaned".
        // (If line_hint were in range the fallback would be "drifted", not "orphaned".)
        let a = Annotation {
            id: "a".into(),
            quote: "NOTINTEXTEVER".into(),
            prefix: "".into(),
            suffix: "".into(),
            line_hint: LineHint { start: 99, end: 99 },
            note: "note".into(),
            status: "open".into(),
            author: "user".into(),
            created_at: "t".into(),
            number: 0,
            resolved_by: None,
            resolved_at: None,
            replies: Vec::new(),
            kind: None,
            options: Vec::new(),
            extra: Default::default(),
        };
        let store = store_of(vec![a]);
        let text = "hello world\n"; // 1 line only, so line_hint 99 is out of range → orphaned
        let orphaned = build_views(&store, text, Some("orphaned"));
        assert_eq!(orphaned.len(), 1, "orphaned filter must include unresolvable annotation");
        assert_eq!(orphaned[0].id, "a");
        assert_eq!(orphaned[0].anchor, "orphaned");
        let open = build_views(&store, text, Some("open"));
        assert_eq!(open.len(), 0, "open filter must exclude orphaned annotations");
    }

    // --- pending ----------------------------------------------------------

    fn store_at(doc_path: &str, anns: Vec<Annotation>) -> (PathBuf, AnnotationStore) {
        (
            PathBuf::from(format!("/nonexistent/{}.json", doc_path.replace('/', "_"))),
            AnnotationStore { doc_path: doc_path.into(), annotations: anns, ..Default::default() },
        )
    }

    // Every doc reads as "hello world\n" so a quote of "hello" anchors exactly.
    fn any_doc(_: &str) -> Option<String> {
        Some("hello world\n".into())
    }

    #[test]
    fn pending_lines_excludes_docs_outside_cwd() {
        let stores = vec![
            store_at("/proj/docs/plan.md", vec![ann("a", "hello", "open")]),
            store_at("/other/notes.md", vec![ann("b", "hello", "open")]),
            store_at("/projects/x.md", vec![ann("c", "hello", "open")]), // prefix match, not a child
        ];
        let lines = pending_lines(Path::new("/proj"), stores, any_doc);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].contains("docs/plan.md"), "{}", lines[0]);
    }

    #[test]
    fn pending_lines_skips_zero_open_and_missing_docs() {
        let mut orphan = ann("o", "NOTINTEXTEVER", "open");
        orphan.line_hint = LineHint { start: 99, end: 99 }; // quote gone + hint out of range → orphaned
        let stores = vec![
            store_at("/proj/resolved.md", vec![ann("a", "hello", "resolved")]),
            store_at("/proj/orphaned.md", vec![orphan]),
            store_at("/proj/drifted.md", vec![ann("b", "NOTINTEXT", "open")]), // hint in range → drifted, still open
            store_at("/proj/gone.md", vec![ann("c", "hello", "open")]),
            store_at("/proj/empty.md", vec![]),
        ];
        let lines = pending_lines(Path::new("/proj"), stores, |p| if p.ends_with("gone.md") { None } else { any_doc(p) });
        // resolved/orphaned → 0 open; gone → doc missing; empty → nothing; drifted stays open.
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(lines[0].contains("drifted.md"));
        // trailing slash on cwd is tolerated
        let stores = vec![store_at("/proj/a.md", vec![ann("a", "hello", "open")])];
        assert_eq!(pending_lines(Path::new("/proj/"), stores, any_doc).len(), 1);
    }

    #[test]
    fn pending_lines_wording_and_absolute_path() {
        let one = vec![store_at("/proj/docs/plan.md", vec![ann("a", "hello", "open")])];
        assert_eq!(
            pending_lines(Path::new("/proj"), one, any_doc),
            vec!["Glance: 1 open review comment on /proj/docs/plan.md. Read them with list_annotations before continuing."]
        );
        let three = vec![store_at(
            "/proj/docs/plan.md",
            vec![ann("a", "hello", "open"), ann("b", "world", "open"), ann("c", "hello", "open"), ann("d", "x", "resolved")],
        )];
        assert_eq!(
            pending_lines(Path::new("/proj"), three, any_doc),
            vec!["Glance: 3 open review comments on /proj/docs/plan.md. Read them with list_annotations before continuing."]
        );
    }

    #[test]
    fn pending_lines_matches_a_symlinked_cwd_against_canonical_doc_paths() {
        let dir = Path::new("/tmp").join(format!("glance-test-pending-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let canonical = std::fs::canonicalize(&dir).unwrap();
        assert_ne!(canonical, dir); // /tmp -> /private/tmp
        let stores = vec![
            store_at(&format!("{}/new.md", canonical.display()), vec![ann("a", "hello", "open")]),
            store_at(&format!("{}/old.md", dir.display()), vec![ann("b", "hello", "open")]),
        ];
        let lines = pending_lines(&dir, stores, any_doc);
        assert_eq!(lines.len(), 2, "{lines:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn pending_lines_caps_at_five() {
        let stores = (0..8).map(|i| store_at(&format!("/proj/d{i}.md"), vec![ann("a", "hello", "open")])).collect();
        assert_eq!(pending_lines(Path::new("/proj"), stores, any_doc).len(), PENDING_MAX_DOCS);
    }

    #[test]
    fn pending_event_without_cwd_yields_nothing() {
        assert_eq!(pending_event_cwd(r#"{"cwd":"/proj","prompt":"hi"}"#).as_deref(), Some("/proj"));
        assert_eq!(pending_event_cwd(r#"{"prompt":"hi"}"#), None);
        assert_eq!(pending_event_cwd("not json"), None);
        assert_eq!(pending_event_cwd(""), None);
    }
}

const PROTOCOL_VERSION: &str = "2024-11-05";

const PATH_DESC: &str = "Absolute path (or ~/...) to an existing markdown or text file inside this project (the directory your session started in) or one that already has Glance comments. Other files are refused.";

fn tool_schemas() -> Value {
    json!([
        {
            "name": "list_annotations",
            "description": "List the user's review annotations on a markdown file, with line numbers resolved against the file's current contents. Defaults to open annotations.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": PATH_DESC },
                    "status": { "type": "string", "enum": ["open", "resolved", "orphaned", "all"], "description": "Filter (default: open)." }
                },
                "required": ["path"]
            }
        },
        {
            "name": "get_annotation",
            "description": "Get one annotation by id with its current line range, quoted text, replies, and three lines of context before and after.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": PATH_DESC },
                    "id": { "type": "string" }
                },
                "required": ["path", "id"]
            }
        },
        {
            "name": "resolve_annotation",
            "description": "Mark an annotation resolved after you have applied the requested change. Pass `note` so the user sees what changed on the card. One that is already resolved is left as it is.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": PATH_DESC },
                    "id": { "type": "string" },
                    "note": { "type": "string", "description": "One line saying what you changed. Appended to the comment's thread as your reply. With `changed`, the user sees the new text and their comment next to it, so don't restate either: say how you settled it, such as why this value or wording, or what else it affects." },
                    "changed": { "type": "string", "description": "The main text you wrote or edited for this comment, a phrase or sentence copied verbatim from the file as it is now. Glance shows your note and the user's comment beside that change." }
                },
                "required": ["path", "id"]
            }
        },
        {
            "name": "add_annotation",
            "description": "Leave a pointer of your own on the file: a short note attached to a verbatim quote, shown in Glance as a Claude card. Use it for a 'look here' the user should see in the document; do not restate what you already said in chat. With kind \"decision\" and options, it becomes a question the user answers with one click; with kind \"risk\", a warning pinned above the comments; with kind \"change\", your reason for an edit, shown beside it until the user has reviewed it.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": PATH_DESC },
                    "quote": { "type": "string", "description": "Text copied verbatim from the file. The call fails if it is not found." },
                    "note": { "type": "string", "description": "One line saying what to look at and why. For a decision, the question; for a risk, what could go wrong; for a change, why you made it, not what it says." },
                    "kind": { "type": "string", "enum": ["decision", "risk", "change"], "description": "Optional. A decision or risk is pinned to the top of the user's comments. A change explains an edit you made that no comment asked for; for one that did, use resolve_annotation with `changed`." },
                    "options": { "type": "array", "items": { "type": "string" }, "minItems": 2, "maxItems": MAX_OPTIONS, "description": "The choices for a decision, a few words each, your recommendation first." },
                    "prefix": { "type": "string", "description": "Optional text immediately before the quote, to disambiguate repeated phrases." },
                    "suffix": { "type": "string", "description": "Optional text immediately after the quote." },
                    "lineHint": {
                        "type": "object",
                        "description": "Optional 1-based line range the quote sits on; defaults to where the quote resolves.",
                        "properties": { "start": { "type": "integer" }, "end": { "type": "integer" } },
                        "required": ["start"]
                    }
                },
                "required": ["path", "quote", "note"]
            }
        },
        {
            "name": "reply_annotation",
            "description": "Reply on an annotation without resolving it: ask what a drifted or orphaned comment meant, or say why you are not making the change. The comment stays open until the user answers.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": PATH_DESC },
                    "id": { "type": "string" },
                    "text": { "type": "string", "description": "Your question or reason, one or two lines." }
                },
                "required": ["path", "id", "text"]
            }
        },
        {
            "name": "debrief",
            "description": "Write a one-page debrief the user reads in Glance after a big task: the outcome, what they need to decide, and the evidence behind each claim. Call it when the user asks for a debrief, or when this server's instructions ask for one. Glance writes and opens the document, and each decision becomes a card they answer with a click. Write for someone who did not follow the work: plain words, one idea per item, no names you made up along the way. The result says whether you'll be told when the user answers. Once they have, read the answers with list_annotations, act on them, and resolve each with a note. If the answers change the outcome, call this again with `revise` and drop the decisions they settled.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "maxLength": MAX_TITLE, "description": "What was asked, in a few words." },
                    "outcome": { "type": "string", "maxLength": MAX_OUTCOME, "description": "What happened or what you found, answering what the user asked. One to three sentences." },
                    "decisions": {
                        "type": "array", "maxItems": MAX_DECISIONS,
                        "description": "Choices only the user can make. Leave out any you can settle yourself.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "question": { "type": "string", "maxLength": MAX_TEXT },
                                "context": { "type": "string", "maxLength": MAX_TEXT, "description": "What the user needs to know to answer, assuming they have not seen the question before." },
                                "options": { "type": "array", "items": { "type": "string", "maxLength": MAX_OPTION }, "minItems": 2, "maxItems": MAX_OPTIONS, "description": "A few words each, your recommendation first." }
                            },
                            "required": ["question", "context", "options"]
                        }
                    },
                    "risks": { "type": "array", "maxItems": MAX_RISKS, "items": { "type": "string", "maxLength": MAX_TEXT }, "description": "What could break, lose data or be hard to undo." },
                    "open": { "type": "array", "maxItems": MAX_OPEN, "items": { "type": "string", "maxLength": MAX_TEXT }, "description": "What was asked for but isn't done, and why." },
                    "claims": {
                        "type": "array", "minItems": 1, "maxItems": MAX_CLAIMS,
                        "description": "What the outcome rests on, most important first.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "claim": { "type": "string", "maxLength": MAX_TEXT },
                                "basis": { "type": "string", "enum": ["checked", "inferred", "unchecked"], "description": "checked: you ran or read something that shows it. inferred: other facts point to it. unchecked: you did not verify it." },
                                "evidence": { "type": "string", "maxLength": MAX_TEXT, "description": "The command and its result, the file and line, or the link. If not checked, what stopped you." }
                            },
                            "required": ["claim", "basis", "evidence"]
                        }
                    },
                    "revise": { "type": "string", "description": "Path of an earlier debrief to replace with this one." }
                },
                "required": ["title", "outcome", "claims"]
            }
        }
    ])
}

/// Same list as `TEXT_EXTENSIONS` in commands.rs: the files the app opens.
const DOC_EXTENSIONS: &[&str] = &["md", "markdown", "mdown", "mkd", "mkdn", "mdx", "txt"];

/// A validated tool path: `canonical` is the file to read and its store key;
/// `spelled` is the caller's absolute spelling, used only to find a store an
/// older version filed under it.
struct DocPath {
    canonical: String,
    spelled: String,
}

/// The project this server may work in: its canonical working directory,
/// which Claude Code sets to the directory the session was launched from.
/// `None` when that is `/`, `home`, or an ancestor of `home`, which would put
/// every project and the rest of the home directory in scope.
fn project_root(cwd: &Path, home: Option<&Path>) -> Option<PathBuf> {
    let root = std::fs::canonicalize(cwd).ok()?;
    let home = home.map(|h| std::fs::canonicalize(h).unwrap_or_else(|_| h.to_path_buf()));
    if root.parent().is_none() || home.is_some_and(|h| h.starts_with(&root)) {
        return None;
    }
    Some(root)
}

/// Validate a tool's `path` (see `canonical_doc_path`), fold in any store an
/// older glance-mcp filed under the literal `~/…` spelling, and refuse a doc
/// that is neither inside `root` (see `project_root`), a debrief, nor already
/// commented on in Glance. Without the scope check, quoting and context would read any text
/// file.
///
/// The path is resolved once. The scope check, the read and the store key all
/// use that one canonical path, so a symlink swapped after the check can't
/// point the read or the store at another file.
fn doc_path_arg(raw: &str, root: Option<&Path>) -> Result<DocPath, String> {
    let expanded = expand_doc_path(raw)?;
    let spelled = expanded.to_string_lossy().into_owned();
    let resolved = std::fs::canonicalize(&expanded);
    // Scope before existence or type, so a refused path reveals nothing: a
    // missing file is placed where the OS would look for it, not lexically.
    let location = match &resolved {
        Ok(canonical) => Some(canonical.clone()),
        Err(_) => missing_location(&expanded),
    };
    let key = location.as_ref().map(|l| l.to_string_lossy().into_owned());
    if let Some(key) = key.as_deref().filter(|_| raw.starts_with('~')) {
        adopt_alias_store(raw, key)?;
    }
    let in_root = matches!((root, &location), (Some(r), Some(l)) if l.starts_with(r));
    let ours = matches!((glance_lib::wake::glance_dir(), &location), (Some(b), Some(l)) if glance_lib::debrief::is_debrief(&b, l));
    if !in_root && !ours && !key.is_some_and(|k| has_annotations(&spelled, &k)) {
        return Err(format!("Glance only works with documents in this project or ones with Glance comments: {raw}"));
    }
    let canonical = canonical_doc_path(raw, resolved)?;
    Ok(DocPath { canonical, spelled })
}

/// Where a path that doesn't resolve points: symlinks are followed a
/// component at a time and `..` steps out of the real directory reached so
/// far, as the OS walks a path, so `proj/link/../x.md` with `link` → `/out/sub`
/// is `/out/x.md`. The deepest existing ancestor is then canonicalized (for
/// case) and the missing names appended. `None` on a symlink loop or a link
/// that can't be read.
fn missing_location(path: &Path) -> Option<PathBuf> {
    fn owned(c: Component) -> PathBuf {
        PathBuf::from(c.as_os_str())
    }
    let mut todo: Vec<PathBuf> = path.components().rev().map(owned).collect();
    let mut real = PathBuf::new();
    let mut links = 0;
    while let Some(next) = todo.pop() {
        match next.components().next() {
            Some(Component::Normal(name)) => {
                let candidate = real.join(name);
                if std::fs::symlink_metadata(&candidate).is_ok_and(|m| m.file_type().is_symlink()) {
                    links += 1;
                    if links > 40 {
                        return None;
                    }
                    todo.extend(std::fs::read_link(&candidate).ok()?.components().rev().map(owned));
                } else {
                    real = candidate;
                }
            }
            Some(Component::ParentDir) => {
                real.pop();
            }
            Some(Component::RootDir) => real = PathBuf::from("/"),
            _ => {}
        }
    }
    let mut missing = Vec::new();
    let mut cur = real.as_path();
    loop {
        if let Ok(mut found) = std::fs::canonicalize(cur) {
            found.extend(missing.iter().rev());
            return Some(found);
        }
        missing.push(cur.file_name()?);
        cur = cur.parent()?;
    }
}

/// Expand a leading `~` in a tool's `path`. A relative path is refused: this
/// server's cwd isn't necessarily the caller's.
fn expand_doc_path(raw: &str) -> Result<PathBuf, String> {
    let expanded = match raw.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => {
            let home = std::env::var_os("HOME").ok_or("can't expand '~': $HOME is not set")?;
            PathBuf::from(home).join(rest.trim_start_matches('/'))
        }
        _ => PathBuf::from(raw),
    };
    if !expanded.is_absolute() {
        return Err(format!("'path' must be absolute (or start with ~/): {raw}"));
    }
    Ok(expanded)
}

/// Check a tool path's canonicalized form. Only an existing regular file whose
/// real target (symlinks followed) has a markdown or text extension is
/// accepted, so the tools can't be used to read any other file.
fn canonical_doc_path(raw: &str, resolved: std::io::Result<PathBuf>) -> Result<String, String> {
    let target = resolved.map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => format!("no such file: {raw}"),
        _ => format!("can't open {raw}: {e}"),
    })?;
    if !target.is_file() {
        return Err(format!("not a file: {raw}"));
    }
    let is_doc = target
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| DOC_EXTENSIONS.iter().any(|d| e.eq_ignore_ascii_case(d)));
    if !is_doc {
        return Err(format!("Glance only annotates markdown and text files: {raw}"));
    }
    Ok(target.to_string_lossy().into_owned())
}

fn read_doc(path: &str) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|e| format!("can't read {path}: {e}"))
}

fn text_result(value: Value) -> Value {
    json!({ "content": [ { "type": "text", "text": value.to_string() } ] })
}

const TOOL_NAMES: &[&str] = &["list_annotations", "get_annotation", "resolve_annotation", "add_annotation", "reply_annotation", "debrief"];
const STATUS_FILTERS: &[&str] = &["open", "resolved", "orphaned", "all"];

/// A string argument, `None` when absent or null. Any other type is an error
/// rather than being silently treated as absent.
fn str_arg<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        Some(_) => Err(format!("'{key}' must be a string")),
    }
}

/// A required string argument; blank counts as missing when `trim` is set.
fn required_str<'a>(args: &'a Value, key: &str, trim: bool) -> Result<&'a str, String> {
    let v = str_arg(args, key)?.map(|s| if trim { s.trim() } else { s });
    v.filter(|s| !s.is_empty()).ok_or_else(|| format!("missing '{key}'"))
}

/// The `debrief` tool: write the doc, pin its cards and open it as this
/// session's, so the user's answers come back here.
fn write_debrief(args: &Value) -> Result<Value, String> {
    let debrief: glance_lib::debrief::Debrief = serde_json::from_value(args.clone()).map_err(|e| e.to_string())?;
    let base = glance_lib::wake::glance_dir().ok_or("no home directory")?;
    let (path, store) = glance_lib::debrief::write_in(&base, &debrief, &glance_lib::debrief::today(), pid_alive)?;
    // This id can be out of date: Claude Code doesn't update it after `/clear`.
    // `--own` replaces it once this call returns, so the app must not record an
    // owner of its own, which could land after that.
    let session = std::env::var("CLAUDE_CODE_SESSION_ID").ok().filter(|s| glance_lib::wake::valid_session_id(s));
    let _ = match &session {
        Some(s) => glance_lib::wake::record_owner_in(&base, &path, s),
        None => glance_lib::wake::clear_owner_in(&base, &path),
    };
    let opened = open_in_glance(&[glance_lib::cli::KEEP_OWNER_FLAG, &path]);
    let decisions: Vec<Value> = store
        .annotations
        .iter()
        .filter(|a| a.is_undecided())
        .map(|a| json!({ "number": a.number, "question": a.note }))
        .collect();
    let next = if opened {
        "It is open in Glance. Now give the user the outcome in a sentence or two; don't repeat the debrief."
    } else {
        "Glance didn't open it, so give the user the path along with the outcome."
    };
    let answers = if session.is_some() {
        "You'll get a line naming the comments when the user answers."
    } else {
        "Nothing tells you when the user answers, so ask them to say when they have, then call list_annotations."
    };
    Ok(text_result(json!({ "path": path, "opened": opened, "decisions": decisions, "next": next, "answers": answers })))
}

/// The debrief a `PostToolUse` event for the `debrief` tool wrote. The path is
/// in the tool's JSON text, wherever the client nests that in the event.
fn written_debrief(base: &Path, response: &Value) -> Option<String> {
    match response {
        Value::String(s) => serde_json::from_str::<Value>(s).ok().filter(|v| !v.is_string()).and_then(|v| written_debrief(base, &v)),
        Value::Array(items) => items.iter().find_map(|v| written_debrief(base, v)),
        Value::Object(map) => match map.get("path").and_then(Value::as_str) {
            Some(path) => glance_lib::debrief::is_debrief(base, Path::new(path)).then(|| path.to_string()),
            None => map.values().find_map(|v| written_debrief(base, v)),
        },
        _ => None,
    }
}

/// Make the session in a hook event the owner of the debrief it just wrote.
fn own_debrief(base: &Path, input: &str) -> Option<()> {
    let session = event_session(input)?;
    let event: Value = serde_json::from_str(input).ok()?;
    let doc = written_debrief(base, event.get("tool_response")?)?;
    glance_lib::wake::record_owner_in(base, &doc, &session).ok()
}

/// `glance-mcp --own`: run by the `PostToolUse` hook for `debrief`. Hooks get
/// the live session id, which this server's environment may not have. Always
/// exits 0.
fn run_own() {
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    if let Some(base) = glance_lib::wake::glance_dir() {
        let _ = own_debrief(&base, &input);
    }
}

fn call_tool(name: &str, args: &Value, root: Option<&Path>) -> Result<Value, String> {
    if !TOOL_NAMES.contains(&name) {
        return Err(format!("unknown tool '{name}'"));
    }
    if !args.is_object() {
        return Err("'arguments' must be an object".to_string());
    }
    if name == "debrief" {
        return write_debrief(args);
    }
    let doc = doc_path_arg(required_str(args, "path", false)?, root)?;
    let (path, spelled) = (doc.canonical.as_str(), doc.spelled.as_str());
    match name {
        "list_annotations" => {
            let status = str_arg(args, "status")?.unwrap_or("open");
            if !STATUS_FILTERS.contains(&status) {
                return Err(format!("'status' must be one of {}; got '{status}'", STATUS_FILTERS.join(", ")));
            }
            let text = read_doc(path)?;
            let store = read_store_with_key(spelled, path)?;
            let views = build_views(&store, &text, Some(status));
            Ok(text_result(serde_json::to_value(views).unwrap()))
        }
        "get_annotation" => {
            let id = required_str(args, "id", false)?;
            let text = read_doc(path)?;
            let store = read_store_with_key(spelled, path)?;
            match store.annotations.iter().find(|a| a.id == id) {
                Some(a) => Ok(text_result(serde_json::to_value(detail_of(a, &text)).unwrap())),
                None => Err(format!("no annotation '{id}'")),
            }
        }
        "resolve_annotation" => {
            let id = required_str(args, "id", false)?;
            let note = str_arg(args, "note")?;
            let reason = match str_arg(args, "changed")?.filter(|q| !q.trim().is_empty()) {
                None => None,
                Some(quote) => {
                    let why = note.map(str::trim).filter(|n| !n.is_empty()).ok_or("'changed' needs a 'note' saying what you changed")?;
                    let text = read_doc(path)?;
                    // The new text may appear more than once: take the copy by the comment.
                    let store = read_store_with_key(spelled, path)?;
                    let near = store.annotations.iter().find(|c| c.id == id).map(|c| match resolve_anchor(&text, c) {
                        Resolution { start_line: Some(start), end_line: Some(end), .. } => LineHint { start, end },
                        _ => c.line_hint.clone(),
                    });
                    let mut a = Annotation { kind: Some("change".into()), ..claude_annotation(path, quote, why, "", "", near) };
                    a.extra.insert("answers".into(), id.into());
                    anchor_new(&mut a, &text, false).map_err(|_| "'changed' was not found in the file, so nothing was resolved. Pass text copied from the file as it is after your edit.")?;
                    Some((a, text))
                }
            };
            // Read-modify-write under the shared cross-process lock so a
            // concurrent add/remove from the GUI isn't clobbered.
            let outcome = mutate_store_with_key(spelled, path, |store| {
                let outcome = apply_resolve(store, id, note);
                if let (ResolveOutcome::Resolved, Some((a, text))) = (&outcome, &reason) {
                    push_claude(store, a.clone(), text);
                }
                outcome
            })?;
            match outcome {
                ResolveOutcome::Resolved => Ok(text_result(json!({ "ok": true, "id": id }))),
                ResolveOutcome::AlreadyResolved { by, at } => {
                    let who = by.as_deref().unwrap_or("someone");
                    Ok(text_result(json!({
                        "ok": true,
                        "id": id,
                        "alreadyResolved": true,
                        "resolvedBy": by,
                        "resolvedAt": at,
                        "message": format!("Already resolved by {who}; left unchanged and no note added. Use reply_annotation to comment on it, or add_annotation with kind \"change\" to explain an edit."),
                    })))
                }
                ResolveOutcome::NotFound => Err(format!("no annotation '{id}'")),
            }
        }
        "add_annotation" => {
            let quote = required_str(args, "quote", false)?;
            let note = required_str(args, "note", true)?;
            let prefix = str_arg(args, "prefix")?.unwrap_or("");
            let suffix = str_arg(args, "suffix")?.unwrap_or("");
            let text = read_doc(path)?;
            let hint = line_hint_arg(args.get("lineHint"), line_count(&text))?;
            let has_hint = hint.is_some();
            let (kind, options) = card_args(args)?;
            let mut a = Annotation { kind, options, ..claude_annotation(path, quote, note, prefix, suffix, hint) };
            anchor_new(&mut a, &text, has_hint)?;
            let stored = mutate_store_with_key(spelled, path, |store| push_claude(store, a.clone(), &text))?;
            Ok(text_result(serde_json::to_value(view_of(&stored, &text)).unwrap()))
        }
        "reply_annotation" => {
            let id = required_str(args, "id", false)?;
            let text = required_str(args, "text", true)?;
            if mutate_store_with_key(spelled, path, |store| apply_claude_reply(store, id, text))? {
                Ok(text_result(json!({ "ok": true, "id": id })))
            } else {
                Err(format!("no annotation '{id}'"))
            }
        }
        other => Err(format!("unknown tool '{other}'")),
    }
}

const RESOURCE_PREFIX: &str = "glance://annotations/";

/// Decode `%XX` escapes. A client that expands the `{path}` template the
/// RFC 6570 way sends `/` as `%2F`; a raw path decodes to itself.
fn percent_decode(s: &str) -> Result<String, String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3).filter(|h| h.iter().all(u8::is_ascii_hexdigit));
            let hex = hex.ok_or("bad %-escape in resource URI")?;
            out.push(u8::from_str_radix(std::str::from_utf8(hex).unwrap(), 16).unwrap());
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "resource URI does not decode to UTF-8".to_string())
}

/// A failed tool call, reported the MCP way: a normal result the model can
/// read and act on, flagged `isError`, rather than a JSON-RPC error.
fn tool_error(message: &str) -> Value {
    json!({ "content": [ { "type": "text", "text": message } ], "isError": true })
}

/// What Claude is told about Glance at the start of every session, for what it
/// has to know before a skill would load. By then a plan is already in.
/// `plan_cards` reads the two sections it asks for.
const PLAN_CARD_INSTRUCTIONS: &str = "The user reviews your plans in Glance and often skims them, so Glance pins two sections of the plan file as cards. In plan mode, write them near the top of the plan, before you call ExitPlanMode. `## Decisions for you`: one bullet per choice you made that the user could reasonably make differently and that would change the work. The bullet is the question on one line, with 2 to 4 short nested bullets as the options, yours first and ending in `(recommended)`; write the plan as if it were chosen. `## Risks`: one bullet per thing that could break, lose data or be hard to undo, on one line. At most 3 decisions and 2 risks, only real ones; leave a section out when it would be empty. When a plan comes back with a decision answered, update the plan to match and take that decision out of the section.";

/// Up front for the same reason: Claude has to know before it writes a long
/// summary in chat.
const DEBRIEF_INSTRUCTIONS: &str = "When you finish a task that took many steps, such as research, an investigation, a review or a change with several parts, and the user has to judge or act on the result, call this server's `debrief` tool, then reply in chat with the outcome in a sentence or two and how many decisions are waiting in Glance. Don't repeat the debrief in chat. Skip it for quick answers and small fixes, when nothing needs judging, in plan mode, and if you are a subagent.";

/// Up front because Claude edits a doc without loading the skill.
const REASON_INSTRUCTIONS: &str = "When you revise a markdown document the user is reviewing in Glance, give the reason for each change that alters its meaning, right after the edit. If a comment asked for it, pass `changed` to `resolve_annotation`; otherwise call `add_annotation` with kind `change`. Skip typos, formatting, new files and plan mode.";

fn initialize_result(plan_review: bool, debriefs: bool) -> Value {
    let mut out = json!({
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": { "tools": {}, "resources": {} },
        "serverInfo": { "name": "glance", "version": env!("CARGO_PKG_VERSION") }
    });
    let parts: Vec<&str> = [(true, REASON_INSTRUCTIONS), (plan_review, PLAN_CARD_INSTRUCTIONS), (debriefs, DEBRIEF_INSTRUCTIONS)].into_iter().filter(|(on, _)| *on).map(|(_, t)| t).collect();
    out["instructions"] = parts.join("\n\n").into();
    out
}

fn handle(method: &str, params: &Value, root: Option<&Path>) -> Option<Result<Value, (i64, String)>> {
    match method {
        "initialize" => Some(Ok(initialize_result(glance_lib::wake::plan_review_enabled(), glance_lib::wake::debriefs_enabled()))),
        "tools/list" => Some(Ok(json!({ "tools": tool_schemas() }))),
        "tools/call" => {
            // An unknown or missing tool name is a protocol error; anything
            // that goes wrong inside a known tool is a tool result.
            let Some(name) = params.get("name").and_then(|v| v.as_str()) else {
                return Some(Err((-32602, "tools/call needs a tool 'name'".to_string())));
            };
            if !TOOL_NAMES.contains(&name) {
                return Some(Err((-32602, format!("Unknown tool: {name}"))));
            }
            let empty = json!({});
            let args = match params.get("arguments") {
                None | Some(Value::Null) => &empty,
                Some(a) => a,
            };
            Some(Ok(call_tool(name, args, root).unwrap_or_else(|e| tool_error(&e))))
        }
        "resources/list" => Some(Ok(json!({ "resources": [] }))),
        "resources/templates/list" => Some(Ok(json!({
            "resourceTemplates": [ {
                "uriTemplate": "glance://annotations/{path}",
                "name": "Glance annotations",
                "description": "Open annotations for a markdown file in this project, or one that already has Glance comments.",
                "mimeType": "application/json"
            } ]
        }))),
        "resources/read" => {
            let Some(uri) = params.get("uri").and_then(|v| v.as_str()) else {
                return Some(Err((-32602, "resources/read needs a 'uri'".to_string())));
            };
            let Some(encoded) = uri.strip_prefix(RESOURCE_PREFIX) else {
                return Some(Err((-32602, format!("Unknown resource URI: {uri} (expected {RESOURCE_PREFIX}{{path}})"))));
            };
            let raw = match percent_decode(encoded) {
                Ok(r) => r,
                Err(e) => return Some(Err((-32602, format!("{e}: {uri}")))),
            };
            let views = match doc_path_arg(&raw, root).and_then(|doc| {
                let text = read_doc(&doc.canonical)?;
                Ok(build_views(&read_store_with_key(&doc.spelled, &doc.canonical)?, &text, Some("open")))
            }) {
                Ok(v) => v,
                Err(e) => return Some(Err((-32000, e))),
            };
            Some(Ok(json!({
                "contents": [ {
                    "uri": uri,
                    "mimeType": "application/json",
                    "text": serde_json::to_string(&views).unwrap()
                } ]
            })))
        }
        "ping" => Some(Ok(json!({}))),
        _ => None, // JSON-RPC notifications (no id): stay silent; unknown requests handled in main
    }
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// Answer one JSON-RPC message, or return `None` when nothing may be sent: a
/// notification (no id), or a response from the client (result or error and
/// no method), which must not itself be answered.
fn handle_message(msg: &Value, root: Option<&Path>) -> Option<Value> {
    let Some(obj) = msg.as_object() else {
        return Some(rpc_error(Value::Null, -32600, "Invalid Request: expected a JSON-RPC object"));
    };
    let id = obj.get("id").cloned();
    let method = match obj.get("method") {
        Some(Value::String(m)) => m.as_str(),
        None if obj.contains_key("result") || obj.contains_key("error") => return None,
        Some(_) => return Some(rpc_error(id.unwrap_or(Value::Null), -32600, "Invalid Request: 'method' must be a string")),
        None => return Some(rpc_error(id.unwrap_or(Value::Null), -32600, "Invalid Request: missing 'method'")),
    };
    let empty = json!({});
    let params = obj.get("params").unwrap_or(&empty);
    let response = handle(method, params, root);
    let id = id?; // notification: never answered
    Some(match response {
        Some(Ok(result)) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Some(Err((code, message))) => rpc_error(id, code, &message),
        None => rpc_error(id, -32601, &format!("Method not found: {method}")),
    })
}

/// Answer one line of input. Bytes that aren't UTF-8 or text that isn't JSON
/// get a -32700 parse error with a null id; a batch (array) gets an array of
/// the answers to its members, or nothing if all were notifications.
fn handle_line(bytes: &[u8], root: Option<&Path>) -> Option<Value> {
    let Ok(line) = std::str::from_utf8(bytes) else {
        return Some(rpc_error(Value::Null, -32700, "Parse error: input is not valid UTF-8"));
    };
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    let msg: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(e) => return Some(rpc_error(Value::Null, -32700, &format!("Parse error: {e}"))),
    };
    match msg {
        Value::Array(items) if items.is_empty() => Some(rpc_error(Value::Null, -32600, "Invalid Request: empty batch")),
        Value::Array(items) => {
            let answers: Vec<Value> = items.iter().filter_map(|m| handle_message(m, root)).collect();
            (!answers.is_empty()).then_some(Value::Array(answers))
        }
        msg => handle_message(&msg, root),
    }
}

/// Serve newline-delimited JSON-RPC until EOF. Lines are read as bytes so one
/// bad line is answered with an error instead of ending the server.
fn serve(mut input: impl BufRead, mut output: impl Write, root: Option<&Path>) {
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match input.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
        if let Some(resp) = handle_line(&buf, root) {
            let _ = writeln!(output, "{resp}");
            let _ = output.flush();
        }
    }
}

fn main() {
    let argv: Vec<String> = std::env::args().collect();
    if argv.get(1).map(String::as_str) == Some("--pending") {
        run_pending(&argv);
        return;
    }
    if argv.get(1).map(String::as_str) == Some("--guard") {
        std::process::exit(run_guard());
    }
    if argv.get(1).map(String::as_str) == Some("--idle") {
        run_idle();
        return;
    }
    if argv.get(1).map(String::as_str) == Some("--own") {
        run_own();
        return;
    }
    if argv.get(1).map(String::as_str) == Some("--plan") {
        run_plan();
        return;
    }
    if argv.get(1).map(String::as_str) == Some("--wait") {
        std::process::exit(run_wait());
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let root = std::env::current_dir().ok().and_then(|cwd| project_root(&cwd, home.as_deref()));
    serve(std::io::stdin().lock(), std::io::stdout(), root.as_deref());
}
