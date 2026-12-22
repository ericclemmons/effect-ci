//! `effect-ci-trace <out.json> <program> [args...]`
//!
//! Runs the program under fspy, then writes every path it touched to `<out.json>` (the folders it
//! made count as writes), its output
//! to `<out.json>.stdout` and `<out.json>.stderr`, and exits with the program's code. The output
//! also streams through as it runs.

use std::{collections::BTreeSet, env::args_os, path::PathBuf, process::{ExitCode, Stdio}};

use fspy::PathAccess;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Copies `source` to `sink` as it arrives, and returns everything it copied.
async fn tee(source: Option<impl AsyncRead + Unpin>, mut sink: impl AsyncWrite + Unpin) -> Vec<u8> {
    let mut seen = Vec::new();
    let Some(mut source) = source else { return seen };
    let mut buffer = [0u8; 16 * 1024];
    while let Ok(count) = source.read(&mut buffer).await {
        if count == 0 { break }
        let _ = sink.write_all(&buffer[..count]).await;
        let _ = sink.flush().await;
        seen.extend_from_slice(&buffer[..count]);
    }
    seen
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let mut args = args_os().skip(1);
    let (Some(out), Some(program)) = (args.next(), args.next()) else {
        eprintln!("usage: effect-ci-trace <out.json> <program> [args...]");
        return ExitCode::from(2);
    };
    let mut command = fspy::Command::new(PathBuf::from(program));
    command.envs(std::env::vars_os()).args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    let (mut child, tracker) = match command.spawn() {
        Ok(spawned) => spawned,
        Err(error) => {
            eprintln!("effect-ci-trace: {error}");
            return ExitCode::from(127);
        }
    };
    let (stdout, stderr, status) = tokio::join!(
        tee(child.stdout.take(), tokio::io::stdout()),
        tee(child.stderr.take(), tokio::io::stderr()),
        child.wait(),
    );
    let status = match status {
        Ok(status) => status,
        Err(error) => {
            eprintln!("effect-ci-trace: {error}");
            return ExitCode::from(127);
        }
    };
    let code = status.code().unwrap_or(1);
    let (mut reads, mut dirs, mut writes, mut folders) = (BTreeSet::new(), BTreeSet::new(), BTreeSet::new(), BTreeSet::new());
    // Written, linked or moved to: not only a folder it made.
    let mut entries = BTreeSet::new();
    let incomplete = match &tracker.finish() {
        Ok(accesses) => {
            for access in accesses.iter() {
                let (set, path) = match access {
                    PathAccess::Read(path) => (&mut reads, path),
                    PathAccess::ReadDir(path) => (&mut dirs, path),
                    PathAccess::ReadWrite(path) => {
                        reads.insert(format!("{path:?}"));
                        entries.insert(format!("{path:?}"));
                        (&mut writes, path)
                    }
                    // A folder the command made is its output, like a file it wrote, never its input.
                    PathAccess::Mkdir(path) => {
                        folders.insert(format!("{path:?}"));
                        (&mut writes, path)
                    }
                    PathAccess::Write(path) | PathAccess::RenameTarget(path) => {
                        entries.insert(format!("{path:?}"));
                        (&mut writes, path)
                    }
                };
                // IpcPath's Debug is a quoted string; parse it back to keep escapes right.
                set.insert(format!("{path:?}"));
            }
            None
        }
        Err(error) => Some(error.to_string()),
    };
    let parse = |set: BTreeSet<String>| -> Vec<String> {
        set.into_iter().map(|quoted| serde_json::from_str(&quoted).unwrap_or(quoted)).collect()
    };
    let body = serde_json::json!({
        "exitCode": code,
        "incomplete": incomplete,
        "reads": parse(reads),
        "readDirs": parse(dirs),
        "writes": parse(writes),
        "folders": parse(folders.difference(&entries).cloned().collect()),
    });
    let path = PathBuf::from(&out);
    let written = std::fs::write(path.with_added_extension("stdout"), stdout)
        .and_then(|()| std::fs::write(path.with_added_extension("stderr"), stderr))
        .and_then(|()| std::fs::write(&path, body.to_string()));
    if let Err(error) = written {
        eprintln!("effect-ci-trace: can't write {}: {error}", PathBuf::from(out).display());
        return ExitCode::from(127);
    }
    ExitCode::from(u8::try_from(code).unwrap_or(1))
}
