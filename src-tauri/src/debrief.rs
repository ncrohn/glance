//! Debriefs: the short doc Claude leaves at the end of a big task, kept in
//! `~/.glance/debriefs/`. Claude passes the parts and this module writes the
//! markdown, so every debrief has the same shape and stays short however big the
//! task was. Its decisions and risks become cards through [`crate::plan_cards`].

use crate::annotations::{doc_key, mutate_store, now_iso8601, sha1_hex, write_atomic, AnnotationStore};
use crate::plan_cards::{self, PlanCard};
use serde::Deserialize;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const MAX_DECISIONS: usize = 4;
pub const MAX_RISKS: usize = 3;
pub const MAX_OPEN: usize = 5;
pub const MAX_CLAIMS: usize = 7;
pub const MAX_TITLE: usize = 80;
pub const MAX_OUTCOME: usize = 500;
pub const MAX_TEXT: usize = 300;
pub const MAX_OPTION: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Basis {
    Unchecked,
    Inferred,
    Checked,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Claim {
    pub claim: String,
    pub basis: Basis,
    pub evidence: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Decision {
    pub question: String,
    pub context: String,
    /// Recommended first.
    pub options: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Debrief {
    pub title: String,
    pub outcome: String,
    #[serde(default)]
    pub decisions: Vec<Decision>,
    #[serde(default)]
    pub risks: Vec<String>,
    #[serde(default)]
    pub open: Vec<String>,
    pub claims: Vec<Claim>,
    /// An earlier debrief to replace.
    #[serde(default)]
    pub revise: Option<String>,
}

/// `s` on one line, with nothing at its start that markdown would read as a
/// heading, list or quote, and no code fence for the card parser to trip on.
fn one_line(s: &str) -> String {
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ").replace("```", "`").replace("~~~", "~");
    let mut rest = s.as_str();
    loop {
        let hashless = rest.trim_start_matches('#');
        let heading = hashless.len() < rest.len() && (hashless.is_empty() || hashless.starts_with(' '));
        let next = if heading { Some(hashless) } else { ["- ", "* ", "+ ", "> "].iter().find_map(|m| rest.strip_prefix(m)) };
        match next {
            Some(r) => rest = r.trim_start(),
            None => return rest.to_string(),
        }
    }
}

/// `text` as a paragraph of its own: a leading "1." or "1)" is escaped, so it
/// reads the same but doesn't start a list.
fn paragraph(text: &str) -> String {
    let digits = text.bytes().take_while(u8::is_ascii_digit).count();
    if digits > 0 && text[digits..].starts_with(['.', ')']) {
        return format!("{}\\{}", &text[..digits], &text[digits..]);
    }
    text.to_string()
}

/// The cards in a rendered debrief. Its title is blanked first, so one that
/// reads "Risks" doesn't open a section; line numbers stay the same.
fn cards(text: &str) -> Vec<PlanCard> {
    plan_cards::parse(text.find('\n').map_or("", |end| &text[end..]))
}

fn field(name: &str, value: &str, max: usize) -> Result<String, String> {
    let text = one_line(value);
    let len = text.chars().count();
    match len {
        0 => Err(format!("{name} is empty")),
        _ if len > max => Err(format!("{name} is {len} characters; keep it to {max}")),
        _ => Ok(text),
    }
}

fn at_most(name: &str, count: usize, max: usize) -> Result<(), String> {
    if count > max {
        return Err(format!("{count} {name}; keep it to the {max} that matter most"));
    }
    Ok(())
}

impl Debrief {
    /// The doc's markdown, or what Claude has to fix first.
    pub fn render(&self) -> Result<String, String> {
        at_most("decisions", self.decisions.len(), MAX_DECISIONS)?;
        at_most("risks", self.risks.len(), MAX_RISKS)?;
        at_most("open items", self.open.len(), MAX_OPEN)?;
        at_most("claims", self.claims.len(), MAX_CLAIMS)?;
        if self.claims.is_empty() {
            return Err("claims is empty; list what the outcome rests on".into());
        }
        let mut out = format!("# {}\n\n{}\n", field("title", &self.title, MAX_TITLE)?, paragraph(&field("outcome", &self.outcome, MAX_OUTCOME)?));
        if !self.decisions.is_empty() {
            out.push_str(&format!("\n## {}\n", plan_cards::DECISIONS_HEADING));
        }
        let mut questions: Vec<String> = Vec::new();
        for d in &self.decisions {
            let question = field("a question", &d.question, MAX_TEXT)?;
            if questions.contains(&question) {
                return Err(format!("\"{question}\" is asked twice"));
            }
            if !(2..=plan_cards::MAX_OPTIONS).contains(&d.options.len()) {
                return Err(format!("\"{question}\" needs 2 to {} options, your recommendation first", plan_cards::MAX_OPTIONS));
            }
            out.push_str(&format!("\n- {question}\n\n  {}\n\n", paragraph(&field("a decision's context", &d.context, MAX_TEXT)?)));
            let mut options: Vec<String> = Vec::new();
            for o in &d.options {
                let (option, recommended) = plan_cards::split_recommended(o);
                let option = field("an option", &option, MAX_OPTION)?;
                if options.contains(&option) {
                    return Err(format!("option \"{option}\" is listed twice"));
                }
                if recommended && !options.is_empty() {
                    return Err(format!("\"{option}\" is marked recommended; put it first"));
                }
                let mark = if options.is_empty() { format!(" {}", plan_cards::RECOMMENDED) } else { String::new() };
                out.push_str(&format!("  - {option}{mark}\n"));
                options.push(option);
            }
            questions.push(question);
        }
        for (heading, name, items) in [(plan_cards::RISKS_HEADING, "a risk", &self.risks), ("Still open", "an open item", &self.open)] {
            if !items.is_empty() {
                out.push_str(&format!("\n## {heading}\n\n"));
            }
            for item in items {
                out.push_str(&format!("- {}\n", field(name, item, MAX_TEXT)?));
            }
        }
        out.push_str("\n## Evidence\n");
        for c in &self.claims {
            let label = match c.basis {
                Basis::Unchecked => "Not checked",
                Basis::Inferred => "Inferred",
                Basis::Checked => "Checked",
            };
            out.push_str(&format!("\n- {}\n\n  **{label}:** {}\n", field("a claim", &c.claim, MAX_TEXT)?, field("a claim's evidence", &c.evidence, MAX_TEXT)?));
        }
        Ok(out)
    }
}

/// Lowercase ASCII words of `title` joined by hyphens, for the file name.
fn slug(title: &str) -> String {
    let mut out = String::new();
    for word in title.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()) {
        if !out.is_empty() && out.len() + word.len() > 50 {
            break;
        }
        if !out.is_empty() {
            out.push('-');
        }
        out.push_str(&word[..word.len().min(50)].to_ascii_lowercase());
    }
    if out.is_empty() { "debrief".into() } else { out }
}

/// Today as `YYYY-MM-DD` in the user's time zone.
pub fn today() -> String {
    // SAFETY: `time` accepts null, and `localtime_r` only writes to `tm`.
    let tm = unsafe {
        let now = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&now, &mut tm);
        tm
    };
    format!("{:04}-{:02}-{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday)
}

/// Where the hash of what Glance last wrote to a debrief is kept, to tell when
/// the user has edited it since.
fn written_path(doc: &Path) -> Option<PathBuf> {
    Some(doc.parent()?.join(".written").join(doc.file_name()?))
}

/// Whether `path` is a file in `base`'s debriefs folder.
pub fn is_debrief(base: &Path, path: &Path) -> bool {
    let dir = std::fs::canonicalize(base.join("debriefs")).ok();
    let path = std::fs::canonicalize(path).ok();
    matches!((dir, path), (Some(d), Some(p)) if p.parent() == Some(d.as_path()) && p.extension().is_some_and(|e| e == "md"))
}

fn create(dir: &Path, date: &str, title: &str, text: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let stem = format!("{date}-{}", slug(title));
    for n in 1..100 {
        let path = dir.join(if n == 1 { format!("{stem}.md") } else { format!("{stem}-{n}.md") });
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut f) => return f.write_all(text.as_bytes()).map(|_| path).map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Err(format!("too many debriefs named {stem}"))
}

/// The debrief `raw` names, refusing any other file, one with unsaved changes in
/// Glance, and one the user has edited: a rewrite would drop their edits.
fn revisable(base: &Path, raw: &str, alive: impl Fn(u32) -> bool) -> Result<PathBuf, String> {
    let not_ours = || format!("'revise' must be the path of an earlier debrief: {raw}");
    let path = std::fs::canonicalize(raw).map_err(|_| not_ours())?;
    if !is_debrief(base, &path) {
        return Err(not_ours());
    }
    if crate::wake::unsaved_pid_in(base, &path.to_string_lossy()).is_some_and(alive) {
        return Err("The user has unsaved changes to this debrief in Glance. Reply on its cards instead, and revise it after they save.".into());
    }
    let text = std::fs::read(&path).map_err(|e| e.to_string())?;
    let written = written_path(&path).and_then(|p| std::fs::read_to_string(p).ok());
    if written.as_deref() != Some(sha1_hex(&String::from_utf8_lossy(&text)).as_str()) {
        return Err("The user has edited this debrief, so it wasn't replaced. Reply on its cards, or leave out 'revise' to write a new one.".into());
    }
    Ok(path)
}

/// Write `debrief` under `base` (`~/.glance`) and pin its cards. Returns the
/// doc's path and its comments.
pub fn write_in(base: &Path, debrief: &Debrief, date: &str, alive: impl Fn(u32) -> bool) -> Result<(String, AnnotationStore), String> {
    let text = debrief.render()?;
    let path = match &debrief.revise {
        Some(raw) => {
            let path = revisable(base, raw, alive)?;
            write_atomic(&path, text.as_bytes())?;
            path
        }
        None => create(&base.join("debriefs"), date, &debrief.title, &text)?,
    };
    if let Some(p) = written_path(&path) {
        write_atomic(&p, sha1_hex(&text).as_bytes())?;
    }
    let doc = doc_key(&path.to_string_lossy());
    let cards = cards(&text);
    let store = mutate_store(&doc, |s| {
        plan_cards::sync_from(s, "debrief", &cards, &now_iso8601());
        s.clone()
    })?;
    Ok((doc, store))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Debrief {
        serde_json::from_value(serde_json::json!({
            "title": "Slow search: cause found",
            "outcome": "Search is slow because the index is rebuilt on every query.",
            "decisions": [{
                "question": "Where should the index live?",
                "context": "It is rebuilt in memory today, which takes 2 s on your notes folder.",
                "options": ["SQLite", "A JSON file"]
            }],
            "risks": ["The migration rewrites the only copy."],
            "open": ["Windows wasn't tried."],
            "claims": [
                { "claim": "The rebuild takes 2 s.", "basis": "checked", "evidence": "`cargo bench search`: 2.04 s" },
                { "claim": "Large folders are worse.", "basis": "unchecked", "evidence": "No large folder to test on." },
                { "claim": "SQLite would fix it.", "basis": "inferred", "evidence": "Lookups are by key." }
            ]
        }))
        .unwrap()
    }

    #[test]
    fn renders_outcome_first_and_labels_each_claim() {
        let text = sample().render().unwrap();
        assert!(text.starts_with("# Slow search: cause found\n\nSearch is slow because"), "{text}");
        let at = |s: &str| text.find(s).unwrap_or_else(|| panic!("no {s} in {text}"));
        assert!(at("## Decisions for you") < at("## Risks") && at("## Risks") < at("## Still open") && at("## Still open") < at("## Evidence"));
        assert!(at("**Checked:** `cargo bench") < at("**Not checked:** No large") && at("**Not checked:** No large") < at("**Inferred:** Lookups"));

        let cards = cards(&text);
        assert_eq!(cards.iter().map(|c| c.kind).collect::<Vec<_>>(), ["decision", "risk"]);
        assert_eq!(cards[0].text, "Where should the index live?");
        assert_eq!(cards[0].options, ["SQLite", "A JSON file"]);
    }

    #[test]
    fn refuses_a_debrief_that_is_long_or_unsupported() {
        let bad = |change: fn(&mut Debrief)| {
            let mut d = sample();
            change(&mut d);
            d.render().unwrap_err()
        };
        assert!(bad(|d| d.outcome = "x".repeat(MAX_OUTCOME + 1)).contains("keep it to 500"));
        assert!(bad(|d| d.claims = vec![d.claims[0].clone(); MAX_CLAIMS + 1]).contains("8 claims"));
        assert!(bad(|d| d.claims.clear()).contains("claims is empty"));
        assert!(bad(|d| d.claims[0].evidence = " \n".into()).contains("evidence is empty"));
        assert!(bad(|d| d.decisions[0].context.clear()).contains("context is empty"));
        assert!(bad(|d| d.decisions[0].options.truncate(1)).contains("2 to 4 options"));
        assert!(bad(|d| d.decisions[0].options[1] = "SQLite (recommended)".into()).contains("listed twice"));
        assert!(bad(|d| d.decisions[0].options[1] = "SQLite (Recommended)".into()).contains("listed twice"));
        assert!(bad(|d| d.decisions[0].options[1] = "JSON (Recommended)".into()).contains("put it first"));
        assert!(bad(|d| d.decisions.push(d.decisions[0].clone())).contains("asked twice"));
        assert!(serde_json::from_value::<Debrief>(serde_json::json!({ "title": "t", "outcome": "o" })).is_err());
    }

    #[test]
    fn text_cannot_break_the_layout() {
        let mut d = sample();
        d.decisions[0].context = "- one\n## Risks\n```\n- two".into();
        d.risks = vec!["# Loud\nrisk".into()];
        let cards = cards(&d.render().unwrap());
        assert_eq!(cards.iter().map(|c| c.text.as_str()).collect::<Vec<_>>(), ["Where should the index live?", "Loud risk"]);
        assert_eq!(cards[0].options, ["SQLite", "A JSON file"]);
    }

    #[test]
    fn numbered_context_is_not_an_option() {
        for context in ["1. Rebuilt today.", "1) Rebuilt today.", "2025. Was slow.", "* 1. Rebuilt today."] {
            for n in 2..=plan_cards::MAX_OPTIONS {
                let mut d = sample();
                d.decisions[0].context = context.into();
                d.decisions[0].options = (0..n).map(|i| format!("Option {i}")).collect();
                let text = d.render().unwrap();
                assert_eq!(cards(&text)[0].options, d.decisions[0].options, "{text}");
            }
        }
        assert_eq!(paragraph("1. Rebuilt"), "1\\. Rebuilt");
        assert_eq!(paragraph("2025 was slow"), "2025 was slow");
    }

    #[test]
    fn a_capitalised_mark_is_dropped() {
        let mut d = sample();
        d.decisions[0].options[0] = "SQLite (Recommended)".into();
        let text = d.render().unwrap();
        assert!(text.contains("  - SQLite (recommended)\n  - A JSON file\n"), "{text}");
        assert_eq!(cards(&text)[0].options, ["SQLite", "A JSON file"]);
    }

    #[test]
    fn issue_references_keep_their_hash() {
        assert_eq!(one_line("#94 passes CI"), "#94 passes CI");
        assert_eq!(one_line("## Loud"), "Loud");
        assert_eq!(one_line("- # Loud"), "Loud");
        assert_eq!(one_line("##"), "");
    }

    #[test]
    fn a_title_that_names_a_section_pins_nothing() {
        let mut d = sample();
        d.decisions.clear();
        d.risks.clear();
        for title in ["Risks", "Decisions for you"] {
            d.title = title.into();
            assert_eq!(cards(&d.render().unwrap()), []);
        }
        let text = sample().render().unwrap();
        assert_eq!(text.lines().nth(cards(&text)[0].line - 1), Some("- Where should the index live?"));
    }

    #[test]
    fn slugs_and_dates_are_safe_file_names() {
        assert_eq!(slug("Slow search: cause found"), "slow-search-cause-found");
        assert_eq!(slug("../../etc/passwd"), "etc-passwd");
        assert_eq!(slug("日本語"), "debrief");
        assert!(slug(&"word ".repeat(40)).len() <= 55);
        assert_eq!(today().len(), 10);
    }

    #[test]
    #[serial_test::serial]
    fn writes_pins_and_revises_without_losing_the_users_edits() {
        let home = std::env::temp_dir().join(format!("glance-debrief-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        std::env::set_var("HOME", &home);
        let base = home.join(".glance");

        let (doc, store) = write_in(&base, &sample(), "2026-01-02", |_| true).unwrap();
        assert!(doc.ends_with(".glance/debriefs/2026-01-02-slow-search-cause-found.md"), "{doc}");
        assert_eq!(store.annotations.len(), 2);
        assert!(store.annotations.iter().all(|a| a.author == "claude" && !plan_cards::is_from_plan(a)));
        let (second, _) = write_in(&base, &sample(), "2026-01-02", |_| true).unwrap();
        assert!(second.ends_with("cause-found-2.md"));

        let mut next = sample();
        next.revise = Some(doc.clone());
        next.decisions.clear();
        let (same, store) = write_in(&base, &next, "2026-01-03", |_| true).unwrap();
        assert_eq!(same, doc);
        assert_eq!(store.annotations.iter().map(|a| a.status.as_str()).collect::<Vec<_>>(), ["resolved", "open"]);

        crate::wake::set_unsaved_in(&base, &doc, true).unwrap();
        assert!(write_in(&base, &next, "d", |_| true).unwrap_err().contains("unsaved changes"));
        crate::wake::set_unsaved_in(&base, &doc, false).unwrap();
        std::fs::write(&doc, "mine").unwrap();
        assert!(write_in(&base, &next, "d", |_| true).unwrap_err().contains("has edited"));
        assert_eq!(std::fs::read_to_string(&doc).unwrap(), "mine");
        let other = home.join("notes.md");
        std::fs::write(&other, "notes").unwrap();
        for raw in [other.to_string_lossy().into_owned(), format!("{doc}/../../../notes.md"), "/nope.md".into()] {
            next.revise = Some(raw);
            assert!(write_in(&base, &next, "d", |_| true).unwrap_err().contains("earlier debrief"));
        }
        let _ = std::fs::remove_dir_all(&home);
    }
}
