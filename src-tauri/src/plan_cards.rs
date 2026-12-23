//! Decision and risk cards read from a plan's own text. Plan mode asks the user
//! before every annotation tool call, so Claude writes these as two sections of
//! the plan instead, and the plan hook pins them before Glance shows it:
//!
//! ```text
//! ## Decisions for you
//! - Which store should hold the index?
//!   - SQLite (recommended)
//!   - A JSON file
//!
//! ## Risks
//! - The migration rewrites the user's only copy.
//! ```

use crate::anchor::{Annotation, LineHint, Reply};
use crate::annotations::{push_annotation, unique_id, AnnotationStore};

pub const DECISIONS_HEADING: &str = "Decisions for you";
pub const RISKS_HEADING: &str = "Risks";
pub const REPLIES_HEADING: &str = "Replies to your comments";
const MAX_PER_KIND: usize = 5;
pub const MAX_OPTIONS: usize = 4;
pub const RECOMMENDED: &str = "(recommended)";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlanCard {
    pub kind: &'static str,
    pub text: String,
    /// Recommended first; empty for a risk.
    pub options: Vec<String>,
    /// 1-indexed line of the item.
    pub line: usize,
}

/// `(level, title)` of an ATX heading.
fn heading(line: &str) -> Option<(usize, &str)> {
    let level = line.bytes().take_while(|b| *b == b'#').count();
    let title = line[level..].strip_prefix(' ')?;
    (1..=6).contains(&level).then(|| (level, title.trim().trim_end_matches('#').trim()))
}

/// `(indent, text)` of a `-`, `*`, `+`, `1.` or `1)` list item.
fn item(line: &str) -> Option<(usize, &str)> {
    let body = line.trim_start();
    let digits = body.bytes().take_while(u8::is_ascii_digit).count();
    let rest = if digits > 0 { body[digits..].strip_prefix(['.', ')'])? } else { body.strip_prefix(['-', '*', '+'])? };
    let text = rest.strip_prefix(' ')?.trim();
    (!text.is_empty()).then_some((line.len() - body.len(), text))
}

/// The cards a plan declares. A decision with fewer than two options isn't one
/// the user can answer with a click, so it is left as text.
pub fn parse(plan: &str) -> Vec<PlanCard> {
    let mut cards: Vec<PlanCard> = Vec::new();
    let mut section: Option<(&'static str, usize)> = None;
    let mut fence: Option<&str> = None;
    let mut top = 0;
    let mut nested = usize::MAX;
    for (i, line) in plan.lines().enumerate() {
        let start = line.trim_start();
        if let Some(mark) = fence {
            if start.starts_with(mark) {
                fence = None;
            }
            continue;
        }
        if let Some(mark) = ["```", "~~~"].into_iter().find(|m| start.starts_with(m)) {
            fence = Some(mark);
            continue;
        }
        if let Some((level, title)) = heading(line) {
            if title.eq_ignore_ascii_case(DECISIONS_HEADING) {
                section = Some(("decision", level));
            } else if title.eq_ignore_ascii_case(RISKS_HEADING) {
                section = Some(("risk", level));
            } else if section.is_some_and(|(_, l)| level <= l) {
                section = None;
            }
            top = usize::MAX;
            continue;
        }
        let Some((kind, _)) = section else { continue };
        let Some((indent, text)) = item(line) else { continue };
        if indent <= top {
            top = indent;
            nested = usize::MAX;
            cards.push(PlanCard { kind, text: text.to_string(), options: Vec::new(), line: i + 1 });
        } else if kind == "decision" && indent <= nested {
            // Anything deeper is detail on the option above it.
            nested = indent;
            if let Some(card) = cards.last_mut() {
                add_option(&mut card.options, text);
            }
        }
    }
    cards.retain(|c| c.kind == "risk" || (2..=MAX_OPTIONS).contains(&c.options.len()));
    let mut kept: Vec<PlanCard> = Vec::new();
    for c in cards {
        let same_kind = kept.iter().filter(|k| k.kind == c.kind).count();
        if same_kind < MAX_PER_KIND && !kept.iter().any(|k| k.kind == c.kind && k.text == c.text) {
            kept.push(c);
        }
    }
    kept
}

/// An option without its "(recommended)" mark, in any case, and whether it had one.
pub fn split_recommended(text: &str) -> (String, bool) {
    match text.to_ascii_lowercase().find(RECOMMENDED) {
        Some(at) => (format!("{}{}", text[..at].trim_end(), &text[at + RECOMMENDED.len()..]).trim().to_string(), true),
        None => (text.trim().to_string(), false),
    }
}

fn add_option(options: &mut Vec<String>, text: &str) {
    let (text, recommended) = split_recommended(text);
    if text.is_empty() || options.contains(&text) {
        return;
    }
    options.insert(if recommended { 0 } else { options.len() }, text);
}

fn is_from(a: &Annotation, source: &str) -> bool {
    a.extra.get("source").and_then(|v| v.as_str()) == Some(source)
}

pub fn is_from_plan(a: &Annotation) -> bool {
    is_from(a, "plan")
}

/// Make the store's plan cards match `cards`. A card the plan no longer lists
/// is resolved, which is how an answered decision clears after a revision. One
/// still listed keeps its number, answer and thread, and one the user resolved
/// stays resolved. The question is matched on the card's quote as well as its
/// note, which the user can edit. The user's comments and Claude's other cards are left alone.
pub fn sync(store: &mut AnnotationStore, cards: &[PlanCard], now: &str) {
    sync_from(store, "plan", cards, now);
}

/// [`sync`] for the cards of any doc that declares them the way a plan does.
/// `source` marks which cards are its own.
pub fn sync_from(store: &mut AnnotationStore, source: &str, cards: &[PlanCard], now: &str) {
    let matches = |a: &Annotation, c: &PlanCard| a.kind.as_deref() == Some(c.kind) && (a.quote == c.text || a.note == c.text);
    for a in store.annotations.iter_mut().filter(|a| is_from(a, source) && a.status == "open") {
        match cards.iter().find(|c| matches(a, c)) {
            Some(c) => {
                if a.quote != c.text {
                    a.quote = c.text.clone();
                    a.prefix.clear();
                    a.suffix.clear();
                }
                a.options = c.options.clone();
                a.line_hint = LineHint { start: c.line, end: c.line };
            }
            None => {
                a.status = "resolved".into();
                a.resolved_by = Some("claude".into());
                a.resolved_at = Some(now.into());
            }
        }
    }
    for c in cards {
        let settled = store
            .annotations
            .iter()
            .any(|a| is_from(a, source) && matches(a, c) && (a.status == "open" || a.resolved_by.as_deref() == Some("user")));
        if settled {
            continue;
        }
        let mut extra = serde_json::Map::new();
        extra.insert("source".into(), source.into());
        push_annotation(
            store,
            Annotation {
                id: unique_id(&c.text),
                quote: c.text.clone(),
                prefix: String::new(),
                suffix: String::new(),
                line_hint: LineHint { start: c.line, end: c.line },
                note: c.text.clone(),
                status: "open".into(),
                author: "claude".into(),
                created_at: now.into(),
                number: 0,
                resolved_by: None,
                resolved_at: None,
                replies: Vec::new(),
                kind: Some(c.kind.into()),
                options: c.options.clone(),
                extra,
            },
        );
    }
}

/// Claude's answer to one comment, written in the plan's replies section as
/// `- 8: text`, or `- 8 (done): text` for a comment it has dealt with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlanReply {
    pub number: u32,
    pub done: bool,
    pub text: String,
}

fn reply_item(text: &str) -> Option<PlanReply> {
    let mut rest = text.trim_start_matches(['*', '#']);
    for word in ["Comment ", "Decision ", "Risk "] {
        rest = rest.strip_prefix(word).unwrap_or(rest);
    }
    let rest = rest.trim_start_matches('#');
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    let number = rest[..digits].parse().ok()?;
    let (mark, text) = rest[digits..].split_once(':')?;
    let done = match mark.trim_matches(['*', ' ']) {
        "" => false,
        "(done)" => true,
        _ => return None,
    };
    let text = text.trim_start_matches('*').trim();
    (!text.is_empty()).then(|| PlanReply { number, done, text: text.to_string() })
}

/// The replies section of a plan, and the plan without it. `None` when there is
/// no such section, or when any of it can't be read as replies: then it stays in
/// the plan, where the user still sees it.
pub fn take_replies(plan: &str) -> Option<(Vec<PlanReply>, String)> {
    let mut replies: Vec<PlanReply> = Vec::new();
    let mut rest = String::new();
    let mut section: Option<usize> = None;
    let mut found = false;
    let mut fence: Option<&str> = None;
    let mut top = usize::MAX;
    for line in plan.split_inclusive('\n') {
        let start = line.trim_start();
        let fenced = fence.is_some();
        match fence {
            Some(mark) if start.starts_with(mark) => fence = None,
            None => fence = ["```", "~~~"].into_iter().find(|m| start.starts_with(m)),
            _ => {}
        }
        if let Some((level, title)) = heading(line).filter(|_| !fenced) {
            if title.eq_ignore_ascii_case(REPLIES_HEADING) {
                section = Some(level);
                found = true;
                continue;
            }
            if section.is_some_and(|l| level <= l) {
                section = None;
            }
        }
        if section.is_none() {
            rest.push_str(line);
            continue;
        }
        if line.trim().is_empty() {
            continue;
        }
        match item(line).filter(|(indent, _)| !fenced && *indent <= top) {
            Some((indent, text)) => {
                top = indent;
                replies.push(reply_item(text)?);
            }
            None => {
                let last = replies.last_mut()?;
                last.text.push('\n');
                last.text.push_str(line.trim());
            }
        }
    }
    found.then(|| (replies, format!("{}\n", rest.trim_end())))
}

/// Put Claude's answers on their comments, resolving the ones it is done with.
/// A plan's own card stays open: it clears when the plan stops listing it. All
/// or nothing: false, with nothing changed, if a number matches no comment.
pub fn apply_replies(store: &mut AnnotationStore, replies: &[PlanReply], now: &str) -> bool {
    if !replies.iter().all(|r| store.annotations.iter().any(|a| a.number == r.number)) {
        return false;
    }
    for r in replies {
        let Some(a) = store.annotations.iter_mut().find(|a| a.number == r.number && a.status == "open") else { continue };
        a.replies.push(Reply { author: "claude".into(), text: r.text.clone(), created_at: now.into() });
        if r.done && !is_from_plan(a) {
            a.status = "resolved".into();
            a.resolved_by = Some("claude".into());
            a.resolved_at = Some(now.into());
        }
    }
    true
}

/// Close every open decision once the plan is approved: Claude has its answers,
/// so one picked later would never reach it. A decision the user left open says
/// which option Claude takes.
pub fn close_decisions(store: &mut AnnotationStore, now: &str) {
    for a in store.annotations.iter_mut().filter(|a| a.is_decision() && a.status == "open") {
        if a.is_undecided() {
            let pick = a.options.first().map(|o| format!(": {o}")).unwrap_or_default();
            a.replies.push(Reply {
                author: "claude".into(),
                text: if a.replies.iter().any(|r| r.author == "user") {
                    format!("Approved without picking an option. Unless your replies say otherwise, I'm going with my recommendation{pick}")
                } else {
                    format!("Approved without an answer, so I'm going with my recommendation{pick}")
                },
                created_at: now.into(),
            });
        }
        a.status = "resolved".into();
        a.resolved_by = Some("claude".into());
        a.resolved_at = Some(now.into());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLAN: &str = "# Sync\n\n## Decisions for you\n\n1. Which **store**?\n   - A JSON file\n   - SQLite (recommended)\n2. Only one option?\n   - Yes\n\n### Note\n- Which sync?\n  - iCloud\n  - Git\n\n## Decisions already made\n- Not a card\n  - a\n  - b\n\n## Risks\n- Rewrites the only copy.\n  - detail\n```\n## Risks\n- in code\n```\n\n## Open risks\n- not this one\n";

    fn texts(cards: &[PlanCard]) -> Vec<(&str, &str, Vec<&str>, usize)> {
        cards.iter().map(|c| (c.kind, c.text.as_str(), c.options.iter().map(String::as_str).collect(), c.line)).collect()
    }

    #[test]
    fn reads_only_the_two_sections_and_puts_the_recommendation_first() {
        assert_eq!(
            texts(&parse(PLAN)),
            vec![
                ("decision", "Which **store**?", vec!["SQLite", "A JSON file"], 5),
                ("decision", "Which sync?", vec!["iCloud", "Git"], 12),
                ("risk", "Rewrites the only copy.", vec![], 22),
            ]
        );
        assert!(parse("# Plan\n\n- a\n  - b\n  - c\n").is_empty());
    }

    #[test]
    fn caps_cards_and_skips_repeats() {
        let many: String = (0..9).map(|i| format!("- r{}\n", i / 2)).collect();
        assert_eq!(parse(&format!("## Risks\n{many}{many}- six\n- seven\n")).len(), MAX_PER_KIND);
    }

    #[test]
    fn finds_the_recommendation_wherever_it_is_marked_and_skips_detail_under_an_option() {
        let options = |second: &str| parse(&format!("## Decisions for you\n- Which?\n  - JSON\n  - {second}\n")).remove(0).options;
        assert_eq!(options("SQLite (recommended)"), ["SQLite", "JSON"]);
        assert_eq!(options("SQLite (Recommended): faster"), ["SQLite: faster", "JSON"]);
        assert_eq!(options("**SQLite (recommended)**"), ["**SQLite**", "JSON"]);

        let nested = "## Decisions for you\n- Which?\n  - SQLite\n    - needs a migration\n    - one file\n  - JSON\n    - slow\n    - simple\n- Next?\n    - a\n    - b\n";
        let cards = parse(nested);
        assert_eq!(cards.iter().map(|c| c.options.clone()).collect::<Vec<_>>(), [["SQLite", "JSON"], ["a", "b"]]);
    }

    #[test]
    fn a_question_the_user_reworded_keeps_its_card_and_answer() {
        let mut store = AnnotationStore::default();
        sync(&mut store, &parse(PLAN), "t1");
        let asked = store.annotations[0].note.clone();
        store.annotations[0].note = "Which store, really?".into();
        store.annotations[0].replies.push(Reply { author: "user".into(), text: "SQLite".into(), created_at: "t".into() });

        sync(&mut store, &parse(PLAN), "t2");
        assert_eq!((store.annotations.len(), store.annotations[0].replies.len()), (3, 1));
        assert_eq!(store.annotations[0].status, "open");

        let mut reworded = parse(PLAN);
        reworded[0].text = "Which store, really?".into();
        sync(&mut store, &reworded, "t3");
        assert_eq!((store.annotations.len(), store.annotations[0].status.as_str()), (3, "open"));
        assert_eq!(store.annotations[0].quote, "Which store, really?");
        assert_ne!(store.annotations[0].quote, asked);
    }

    #[test]
    fn takes_the_replies_section_out_of_the_plan() {
        let plan = "# Plan\n\nStep 1.\n\n## Replies to your comments\n\n- 8: Yes, once.\n  It shows on launch.\n- **Comment 12 (done):** Dropped step 3.\n\n## Next\n\nStep 2.\n";
        let (replies, rest) = take_replies(plan).unwrap();
        assert_eq!(rest, "# Plan\n\nStep 1.\n\n## Next\n\nStep 2.\n");
        assert_eq!(
            replies,
            [
                PlanReply { number: 8, done: false, text: "Yes, once.\nIt shows on launch.".into() },
                PlanReply { number: 12, done: true, text: "Dropped step 3.".into() },
            ]
        );
        for kept in [
            "# Plan\n\n## Replies\n- 8: a feature\n",
            "# Plan\n```\n## Replies to your comments\n- 8: in code\n```\n",
            "## Replies to your comments\n- 8: fine\n- the second one: no number\n",
            "## Replies to your comments\nloose text\n- 8: fine\n",
            "## Replies to your comments\n- 8, 9 (done): both\n",
        ] {
            assert_eq!(take_replies(kept), None, "{kept}");
        }
    }

    #[test]
    fn replies_land_on_their_comments_and_only_done_ones_resolve() {
        let mut store = AnnotationStore::default();
        sync(&mut store, &parse(PLAN), "t1");
        for id in ["mine", "asked"] {
            let mut c = store.annotations[0].clone();
            (c.id, c.kind, c.number) = (id.into(), None, 0);
            c.extra.clear();
            push_annotation(&mut store, c);
        }
        let n = |id: &str, s: &AnnotationStore| s.annotations.iter().find(|a| a.id == id).unwrap().number;
        let reply = |number: u32, done: bool| PlanReply { number, done, text: "ok".into() };
        let (mine, asked) = (n("mine", &store), n("asked", &store));

        let before = store.clone();
        assert!(!apply_replies(&mut store, &[reply(mine, true), reply(999, false)], "t2"));
        assert_eq!(store, before);

        assert!(apply_replies(&mut store, &[reply(1, true), reply(mine, true), reply(asked, false)], "t2"));
        let state = |number: u32| store.annotations.iter().find(|a| a.number == number).map(|a| (a.status.as_str(), a.last_author(), a.replies.len())).unwrap();
        assert_eq!(state(1), ("open", "claude", 1), "a plan's card clears with the plan, not here");
        assert_eq!(state(mine), ("resolved", "claude", 1));
        assert_eq!(state(asked), ("open", "claude", 1));
    }

    #[test]
    fn sync_adds_keeps_answers_clears_dropped_cards_and_respects_the_users_resolve() {
        let mut store = AnnotationStore::default();
        sync(&mut store, &parse(PLAN), "t1");
        assert_eq!(store.annotations.iter().map(|a| a.number).collect::<Vec<_>>(), vec![1, 2, 3]);
        store.annotations[0].replies.push(Reply { author: "user".into(), text: "SQLite".into(), created_at: "t".into() });
        store.annotations[2].status = "resolved".into();
        store.annotations[2].resolved_by = Some("user".into());
        let mut pointer = store.annotations[0].clone();
        pointer.id = "own".into();
        pointer.extra.clear();
        store.annotations.push(pointer);

        sync(&mut store, &parse(PLAN), "t2");
        assert_eq!(store.annotations.len(), 4);
        assert_eq!((store.annotations[0].status.as_str(), store.annotations[0].replies.len()), ("open", 1));

        sync(&mut store, &[], "t3");
        let state: Vec<_> = store.annotations.iter().map(|a| (a.status.as_str(), a.resolved_by.as_deref())).collect();
        assert_eq!(state, vec![("resolved", Some("claude")), ("resolved", Some("claude")), ("resolved", Some("user")), ("open", None)]);

        sync(&mut store, &parse(PLAN), "t4");
        assert_eq!(store.annotations.len(), 6, "a question asked again after it cleared gets a new card; one the user resolved doesn't");
    }

    #[test]
    fn approving_closes_decisions_and_leaves_risks_and_comments() {
        let mut store = AnnotationStore::default();
        sync(&mut store, &parse(PLAN), "t1");
        let at = store.annotations.iter().position(|a| a.is_undecided()).unwrap();
        store.annotations[at].replies.push(Reply { author: "user".into(), text: "my own idea".into(), created_at: "t".into() });
        let mut comment = store.annotations[at].clone();
        comment.id = "mine".into();
        comment.kind = None;
        store.annotations.push(comment);

        close_decisions(&mut store, "t2");
        for a in &store.annotations {
            let decision = a.kind.as_deref() == Some("decision");
            assert_eq!(a.status == "resolved", decision, "{}", a.note);
        }
        assert_eq!(store.annotations[at].replies.len(), 1, "an answered card needs no note");
        let open: Vec<_> = store.annotations.iter().filter(|a| a.kind.as_deref() == Some("decision") && a.last_author() == "claude").collect();
        assert!(!open.is_empty());
        for a in open {
            assert!(a.replies[0].text.ends_with(&format!("going with my recommendation: {}", a.options[0])), "{}", a.replies[0].text);
        }
    }
}
