//! Recovery copies of unsaved edits: `~/.glance/recovery/<sha1(doc_key)>.json`,
//! one per doc with unsaved edits. A Dock quit, logout, crash or force quit
//! skips Glance's own unsaved prompt, so the copy is what brings the text back.
//! The frontend writes it shortly after typing stops and clears it once the
//! edits are saved or let go.

use crate::annotations::{doc_key, now_iso8601, sha1_hex, write_atomic};
use crate::commands::{ensure_text_document, OpenDocs};
use serde::{Deserialize, Serialize};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recovery {
    pub doc_path: String,
    /// The unsaved text.
    pub text: String,
    /// What the file held when the copy was made, to tell a later outside change.
    pub base: String,
    pub saved_at: String,
}

fn store_dir() -> Result<PathBuf, String> {
    crate::wake::glance_dir()
        .map(|d| d.join("recovery"))
        .ok_or_else(|| "Could not determine $HOME".to_string())
}

fn copy_file(dir: &Path, doc: &str) -> PathBuf {
    dir.join(format!("{}.json", sha1_hex(&doc_key(doc))))
}

fn write_in(dir: &Path, doc: &str, text: String, base: String) -> Result<(), String> {
    use std::os::unix::fs::DirBuilderExt;
    // The doc may be readable by its owner only, so its copies are too.
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(|e| e.to_string())?;
    let copy = Recovery { doc_path: doc_key(doc), text, base, saved_at: now_iso8601() };
    let json = serde_json::to_vec(&copy).map_err(|e| e.to_string())?;
    write_atomic(&copy_file(dir, doc), &json)
}

fn read_in(dir: &Path, doc: &str) -> Result<Option<Recovery>, String> {
    match std::fs::read(copy_file(dir, doc)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| e.to_string()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn clear_in(dir: &Path, doc: &str) -> Result<(), String> {
    match std::fs::remove_file(copy_file(dir, doc)) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

fn list_in(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut paths: Vec<String> = entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| serde_json::from_slice::<Recovery>(&std::fs::read(e.path()).ok()?).ok())
        .map(|r| r.doc_path)
        .collect();
    paths.sort();
    paths
}

fn ensure_open(docs: &OpenDocs, path: &str) -> Result<(), String> {
    if docs.contains(path) {
        return Ok(());
    }
    Err(format!("Glance can only keep recovery copies of documents it has open: {path}"))
}

/// The doc's recovery copy, if it has one. Glance only writes copies of docs it
/// had open, so one counts as open again: when its file is gone, `read_file`
/// can't mark it, and saving the recovered text needs that.
#[tauri::command]
pub fn read_recovery(path: String, docs: tauri::State<OpenDocs>) -> Result<Option<Recovery>, String> {
    ensure_text_document(&path)?;
    let copy = read_in(&store_dir()?, &path)?;
    if copy.is_some() {
        docs.add(&path);
    }
    Ok(copy)
}

// Off the main thread: the write waits for the disk, and it happens while typing.
#[tauri::command(async)]
pub fn write_recovery(
    path: String,
    text: String,
    base: String,
    docs: tauri::State<OpenDocs>,
) -> Result<(), String> {
    ensure_open(&docs, &path)?;
    write_in(&store_dir()?, &path, text, base)
}

#[tauri::command(async)]
pub fn clear_recovery(path: String, docs: tauri::State<OpenDocs>) -> Result<(), String> {
    ensure_open(&docs, &path)?;
    clear_in(&store_dir()?, &path)
}

/// Every doc with a recovery copy, for the launch check.
#[tauri::command]
pub fn list_recoveries() -> Vec<String> {
    store_dir().map(|d| list_in(&d)).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("glance-recovery-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::canonicalize(&dir).unwrap()
    }

    fn doc_in(root: &Path, name: &str) -> String {
        let doc = root.join(name);
        std::fs::write(&doc, "disk").unwrap();
        doc.to_string_lossy().into_owned()
    }

    #[test]
    fn a_copy_round_trips_and_the_latest_wins() {
        let root = scratch("round-trip");
        let dir = root.join("recovery");
        let doc = doc_in(&root, "a.md");
        assert_eq!(read_in(&dir, &doc), Ok(None));
        write_in(&dir, &doc, "one".into(), "disk".into()).unwrap();
        write_in(&dir, &doc, "two\r\n\"é\"".into(), "disk".into()).unwrap();
        let got = read_in(&dir, &doc).unwrap().unwrap();
        assert_eq!((got.text.as_str(), got.base.as_str()), ("two\r\n\"é\"", "disk"));
        assert_eq!(got.doc_path, doc);
        assert_eq!(std::fs::read_to_string(&doc).unwrap(), "disk");
        assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn clearing_removes_only_that_docs_copy() {
        let root = scratch("clear");
        let dir = root.join("recovery");
        let (a, b) = (doc_in(&root, "a.md"), doc_in(&root, "b.md"));
        write_in(&dir, &a, "A".into(), String::new()).unwrap();
        write_in(&dir, &b, "B".into(), String::new()).unwrap();
        assert_eq!(list_in(&dir), vec![a.clone(), b.clone()]);
        clear_in(&dir, &a).unwrap();
        clear_in(&dir, &a).unwrap();
        assert_eq!(read_in(&dir, &a), Ok(None));
        assert_eq!(list_in(&dir), vec![b]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_copy_is_found_by_any_spelling_and_after_its_file_is_deleted() {
        let root = scratch("spelling");
        let dir = root.join("recovery");
        let doc = doc_in(&root, "a.md");
        write_in(&dir, &format!("{}/./a.md", root.display()), "typed".into(), "disk".into()).unwrap();
        assert_eq!(read_in(&dir, &doc).unwrap().unwrap().text, "typed");
        std::fs::remove_file(&doc).unwrap();
        assert_eq!(read_in(&dir, &doc).unwrap().unwrap().text, "typed");
        assert_eq!(list_in(&dir), vec![doc]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_damaged_copy_is_an_error_and_is_left_out_of_the_list() {
        let root = scratch("damaged");
        let dir = root.join("recovery");
        let doc = doc_in(&root, "a.md");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(copy_file(&dir, &doc), "{oops").unwrap();
        assert!(read_in(&dir, &doc).is_err());
        assert!(list_in(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn copies_are_only_kept_for_open_docs() {
        let docs = OpenDocs::default();
        assert!(ensure_open(&docs, "/m/never-opened.md").is_err());
        docs.add("/m/opened.md");
        assert!(ensure_open(&docs, "/m/opened.md").is_ok());
    }
}
