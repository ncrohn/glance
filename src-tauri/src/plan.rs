//! Plan review: a Claude Code session's `ExitPlanMode` hook (`glance-mcp
//! --plan`) holds the plan while the user reads it in Glance. The hook and the
//! app talk through files under `~/.glance/`, so either can die at any point:
//!
//! - `app.pid`: the running Glance. No live pid means no hold.
//! - `plans/<sha1(doc_key)>.request`: `<token> <hook pid>` while a hook waits.
//!   Trusted only while that pid runs, so a killed hook leaves nothing pending.
//! - `plans/<…>.ack`: the token, once Glance is showing the plan for review.
//! - `plans/<…>.decision`: `<token> <decision>`, the user's answer.

use crate::annotations::{doc_key, sha1_hex, write_atomic};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Approve,
    SendBack,
    /// Let Claude Code show its own approval prompt.
    Release,
}

impl Decision {
    fn as_str(self) -> &'static str {
        match self {
            Decision::Approve => "approve",
            Decision::SendBack => "send_back",
            Decision::Release => "release",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        [Decision::Approve, Decision::SendBack, Decision::Release].into_iter().find(|d| d.as_str() == s)
    }
}

fn plan_file(base: &Path, doc: &str, ext: &str) -> PathBuf {
    base.join("plans").join(format!("{}.{ext}", sha1_hex(&doc_key(doc))))
}

fn remove(path: &Path) {
    let _ = std::fs::remove_file(path);
}

fn read_pair(path: &Path) -> Option<(String, String)> {
    let text = std::fs::read_to_string(path).ok()?;
    let (a, b) = text.trim().split_once(' ')?;
    Some((a.to_string(), b.to_string()))
}

pub fn set_app_pid_in(base: &Path) -> Result<(), String> {
    write_atomic(&base.join("app.pid"), std::process::id().to_string().as_bytes())
}

/// Only our own mark: another Glance may have started since.
pub fn clear_app_pid_in(base: &Path) {
    if app_pid_in(base) == Some(std::process::id()) {
        remove(&base.join("app.pid"));
    }
}

fn app_pid_in(base: &Path) -> Option<u32> {
    std::fs::read_to_string(base.join("app.pid")).ok()?.trim().parse().ok()
}

fn request_in(base: &Path, doc: &str) -> Option<(String, u32)> {
    let (token, pid) = read_pair(&plan_file(base, doc, "request"))?;
    Some((token, pid.parse().ok()?))
}

/// The token of the hook waiting on this plan, if it is still running.
pub fn pending_in(base: &Path, doc: &str, alive: impl Fn(u32) -> bool) -> Option<String> {
    request_in(base, doc).filter(|(_, pid)| alive(*pid)).map(|(token, _)| token)
}

/// Tell the waiting hook the plan is on screen.
pub fn ack_in(base: &Path, doc: &str, token: &str) -> Result<(), String> {
    write_atomic(&plan_file(base, doc, "ack"), token.as_bytes())
}

/// Record the user's answer. An error means no hook is waiting under `token`
/// any more, so the answer reached nobody.
pub fn decide_in(base: &Path, doc: &str, token: &str, decision: Decision, alive: impl Fn(u32) -> bool) -> Result<(), String> {
    let gone = || "Claude is no longer waiting on this plan.".to_string();
    if pending_in(base, doc, &alive).as_deref() != Some(token) {
        return Err(gone());
    }
    let path = plan_file(base, doc, "decision");
    write_atomic(&path, format!("{token} {}", decision.as_str()).as_bytes())?;
    // A hook that gives up withdraws its request and then looks for a decision
    // once more, so one of the two sides always sees the other. A decision
    // already taken is gone from disk; one still there was missed.
    if pending_in(base, doc, &alive).as_deref() != Some(token) && path.exists() {
        remove(&path);
        return Err(gone());
    }
    Ok(())
}

fn take_decision(base: &Path, doc: &str, token: &str) -> Option<Decision> {
    let path = plan_file(base, doc, "decision");
    let (t, d) = read_pair(&path)?;
    if t != token {
        return None;
    }
    remove(&path);
    Decision::parse(&d)
}

pub struct Limits {
    /// How long Glance has to put the plan on screen.
    pub ack: Duration,
    /// How long the user has to answer.
    pub total: Duration,
    pub poll: Duration,
}

/// Show `doc` in the running Glance with `launch` and wait for the user's
/// answer. Every way this can go wrong is `Release`, which leaves the user
/// with Claude Code's own prompt: Glance isn't running, quits or never shows
/// the plan, a newer hook takes over, time runs out, or the session that
/// started this hook goes away (`parented`).
pub fn hold(
    base: &Path,
    doc: &str,
    token: &str,
    launch: impl FnOnce() -> bool,
    alive: &dyn Fn(u32) -> bool,
    parented: &dyn Fn() -> bool,
    limits: &Limits,
) -> Decision {
    let app_alive = || app_pid_in(base).is_some_and(alive);
    if !app_alive() {
        return Decision::Release;
    }
    let request = plan_file(base, doc, "request");
    if write_atomic(&request, format!("{token} {}", std::process::id()).as_bytes()).is_err() {
        return Decision::Release;
    }
    let ours = || request_in(base, doc).is_some_and(|(t, _)| t == token);
    let start = Instant::now();
    let mut shown = false;
    let mut waiting = launch();
    while waiting {
        if let Some(d) = take_decision(base, doc, token) {
            if ours() {
                remove(&request);
            }
            remove(&plan_file(base, doc, "ack"));
            return d;
        }
        shown = shown || std::fs::read_to_string(plan_file(base, doc, "ack")).is_ok_and(|t| t == token);
        waiting = ours()
            && app_alive()
            && parented()
            && start.elapsed() < limits.total
            && (shown || start.elapsed() < limits.ack);
        if waiting {
            std::thread::sleep(limits.poll);
        }
    }
    if ours() {
        remove(&request);
        remove(&plan_file(base, doc, "ack"));
    }
    take_decision(base, doc, token).unwrap_or(Decision::Release)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOC: &str = "/plans/p.md";

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("glance-plan-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn limits(ack: u64, total: u64) -> Limits {
        Limits { ack: Duration::from_millis(ack), total: Duration::from_millis(total), poll: Duration::from_millis(5) }
    }

    fn left(base: &Path) -> usize {
        std::fs::read_dir(base.join("plans")).map(|d| d.count()).unwrap_or(0)
    }

    #[test]
    fn each_answer_reaches_the_hook_and_leaves_nothing_behind() {
        for want in [Decision::Approve, Decision::SendBack, Decision::Release] {
            let base = scratch("answer");
            set_app_pid_in(&base).unwrap();
            let b = base.clone();
            let got = hold(
                &base,
                DOC,
                "t1",
                || {
                    std::thread::spawn(move || {
                        let token = pending_in(&b, DOC, |_| true).unwrap();
                        ack_in(&b, DOC, &token).unwrap();
                        std::thread::sleep(Duration::from_millis(60));
                        decide_in(&b, DOC, &token, want, |_| true).unwrap();
                    });
                    true
                },
                &|_| true,
                &|| true,
                &limits(40, 5000),
            );
            assert_eq!(got, want);
            assert_eq!(left(&base), 0);
            let _ = std::fs::remove_dir_all(&base);
        }
    }

    #[test]
    fn nothing_is_held_without_a_running_glance() {
        let base = scratch("no-app");
        let never = || -> bool { panic!("launched") };
        assert_eq!(hold(&base, DOC, "t", never, &|_| true, &|| true, &limits(50, 50)), Decision::Release);
        set_app_pid_in(&base).unwrap();
        assert_eq!(hold(&base, DOC, "t", never, &|_| false, &|| true, &limits(50, 50)), Decision::Release);
        assert_eq!(left(&base), 0);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_hold_ends_when_the_plan_is_never_shown_or_never_answered_or_its_parent_goes() {
        let base = scratch("give-up");
        set_app_pid_in(&base).unwrap();
        let start = Instant::now();
        assert_eq!(hold(&base, DOC, "t", || true, &|_| true, &|| true, &limits(30, 60_000)), Decision::Release);
        assert_eq!(hold(&base, DOC, "t", || false, &|_| true, &|| true, &limits(60_000, 60_000)), Decision::Release);
        assert_eq!(hold(&base, DOC, "t", || true, &|_| true, &|| false, &limits(60_000, 60_000)), Decision::Release);
        let shown = || ack_in(&base, DOC, "t").is_ok();
        assert_eq!(hold(&base, DOC, "t", shown, &|_| true, &|| true, &limits(10, 80)), Decision::Release);
        assert!(start.elapsed() < Duration::from_secs(20));
        assert_eq!(left(&base), 0);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_newer_hook_for_the_same_plan_takes_over() {
        let base = scratch("newer");
        set_app_pid_in(&base).unwrap();
        let takeover = || write_atomic(&plan_file(&base, DOC, "request"), b"t2 1").is_ok();
        assert_eq!(hold(&base, DOC, "t1", takeover, &|_| true, &|| true, &limits(5000, 5000)), Decision::Release);
        assert_eq!(pending_in(&base, DOC, |_| true).as_deref(), Some("t2"));
        assert!(decide_in(&base, DOC, "t1", Decision::Approve, |_| true).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn an_answer_to_a_dead_hook_is_an_error() {
        let base = scratch("dead");
        write_atomic(&plan_file(&base, DOC, "request"), b"t 1").unwrap();
        assert_eq!(pending_in(&base, DOC, |_| false), None);
        assert!(decide_in(&base, DOC, "t", Decision::Approve, |_| false).is_err());
        assert!(!plan_file(&base, DOC, "decision").exists());
        let _ = std::fs::remove_dir_all(&base);
    }
}
