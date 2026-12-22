//! `effect-ci-trace <out.json> <program> [args...]`
//!
//! Runs the program under fspy, then writes every path it touched to `<out.json>` (the folders it
//! made count as writes), its output
//! to `<out.json>.stdout` and `<out.json>.stderr`, and exits with the program's code. The output
//! also streams through as it runs.
//!
//! On Linux, every process the program leaves behind is ended before anything is written: one that
//! lived on could change what is written here. If one can't be ended, the exit code is 127.
//!
//! `effect-ci-trace --end-leftovers <program> [args...]` (Linux) runs the program without a trace,
//! and ends what it leaves behind too.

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

/// How long output may still arrive once the program has exited: `> >(tee log)` ends just after its shell.
#[cfg(target_os = "linux")]
const LAST_OUTPUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Ends the processes a program leaves behind. Whatever a process does (`setsid`, an empty
/// environment, a double fork), the kernel hands it to this process once its own parent is gone.
#[cfg(target_os = "linux")]
mod leftovers {
    use std::{io::Error, time::{Duration, Instant}};

    /// Before the program starts.
    pub fn adopt() -> Result<(), Error> {
        // SAFETY: prctl with integer arguments only.
        if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } == 0 { Ok(()) } else { Err(Error::last_os_error()) }
    }

    /// The parent of `pid`: the second field after the name, which may itself hold spaces and parentheses.
    fn parent(pid: i32) -> Option<i32> {
        let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
        let after = stat.iter().rposition(|byte| *byte == b')')? + 1;
        String::from_utf8_lossy(&stat[after..]).split_whitespace().nth(1)?.parse().ok()
    }

    /// Kills this process's children until it has none: a killed one's own children become its children.
    pub async fn end() -> Result<(), String> {
        let me = i32::try_from(std::process::id()).map_err(|error| error.to_string())?;
        let started = Instant::now();
        loop {
            loop {
                // SAFETY: waitpid accepts a null status. The program itself was already waited for.
                match unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) } {
                    0 => break,
                    -1 if Error::last_os_error().raw_os_error() == Some(libc::ECHILD) => return Ok(()),
                    -1 => return Err(Error::last_os_error().to_string()),
                    _ => {}
                }
            }
            if started.elapsed() > Duration::from_secs(10) {
                return Err("a process it left running can't be ended".into());
            }
            for entry in std::fs::read_dir("/proc").map_err(|error| error.to_string())?.flatten() {
                let Some(pid) = entry.file_name().to_str().and_then(|name| name.parse::<i32>().ok()) else { continue };
                if parent(pid) == Some(me) {
                    // SAFETY: a child that wasn't waited for keeps its pid, so this can't hit another process.
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                }
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }
}

#[cfg(target_os = "linux")]
async fn untraced(mut args: impl Iterator<Item = std::ffi::OsString>) -> ExitCode {
    let Some(program) = args.next() else { return ExitCode::from(2) };
    let ran = match leftovers::adopt() {
        Ok(()) => tokio::process::Command::new(program).args(args).status().await,
        Err(error) => Err(error),
    };
    if let Err(error) = leftovers::end().await {
        eprintln!("effect-ci-trace: {error}");
        return ExitCode::from(127);
    }
    match ran {
        Ok(status) => ExitCode::from(status.code().and_then(|code| u8::try_from(code).ok()).unwrap_or(1)),
        Err(error) => {
            eprintln!("effect-ci-trace: {error}");
            ExitCode::from(127)
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let mut args = args_os().skip(1).peekable();
    #[cfg(target_os = "linux")]
    if args.next_if(|first| first == "--end-leftovers").is_some() {
        return untraced(args).await;
    }
    let (Some(out), Some(program)) = (args.next(), args.next()) else {
        eprintln!("usage: effect-ci-trace <out.json> <program> [args...]");
        return ExitCode::from(2);
    };
    #[cfg(target_os = "linux")]
    if let Err(error) = leftovers::adopt() {
        eprintln!("effect-ci-trace: {error}");
        return ExitCode::from(127);
    }
    let mut command = fspy::Command::new(PathBuf::from(program));
    command.envs(std::env::vars_os()).args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    let (mut child, tracker) = match command.spawn() {
        Ok(spawned) => spawned,
        Err(error) => {
            eprintln!("effect-ci-trace: {error}");
            return ExitCode::from(127);
        }
    };
    let (out_pipe, err_pipe) = (child.stdout.take(), child.stderr.take());
    let mut output = std::pin::pin!(async { tokio::join!(tee(out_pipe, tokio::io::stdout()), tee(err_pipe, tokio::io::stderr())) });
    let mut printed = None;
    let status = loop {
        tokio::select! {
            status = child.wait() => break status,
            all = &mut output, if printed.is_none() => printed = Some(all),
        }
    };
    #[cfg(target_os = "linux")]
    {
        if printed.is_none() { printed = tokio::time::timeout(LAST_OUTPUT, &mut output).await.ok(); }
        if let Err(error) = leftovers::end().await {
            eprintln!("effect-ci-trace: {error}");
            return ExitCode::from(127);
        }
    }
    let (stdout, stderr) = match printed {
        Some(all) => all,
        None => output.await,
    };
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
