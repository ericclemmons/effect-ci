//! `effect-ci-trace [--end-leftovers] <out.json> <program> [args...]`
//!
//! Runs the program under fspy, then writes every path it touched to `<out.json>` (the folders it
//! made count as writes), its output
//! to `<out.json>.stdout` and `<out.json>.stderr`, and exits with the program's code. The output
//! also streams through as it runs.
//!
//! With `--end-leftovers`, as a host runs it, every process the program leaves behind is ended before
//! anything is written: one that lived on could change what is written here. If one can't be ended, the
//! exit code is 127. Without it they live on: a step may start a server for its next command. Linux only;
//! macOS ignores it.
//!
//! With `EFFECT_CI_TRACE_GIT` set, what each short `git` command read in a `.git` folder is reported apart, in
//! `git`, and not in `reads` and `readDirs`. Linux only.
//!
//! `effect-ci-trace --untraced <program> [args...]` (Linux) runs the program without a trace, and ends
//! what it leaves behind.

use std::{collections::{BTreeMap, BTreeSet}, env::args_os, path::PathBuf, process::{ExitCode, Stdio}};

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

    use tokio::signal::unix::{Signal, SignalKind, signal};

    /// Before the program starts. Says when a child of this process ended.
    pub fn adopt() -> Result<Signal, Error> {
        let ended = signal(SignalKind::child())?;
        // SAFETY: prctl with integer arguments only.
        if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } == 0 { Ok(ended) } else { Err(Error::last_os_error()) }
    }

    /// Reaps adopted processes that ended while the program runs, as PID 1 would: a program that stops its own
    /// daemon waits until its pid is gone. The program itself is left for its own `wait`.
    pub fn reap(program: Option<u32>) {
        loop {
            // SAFETY: siginfo_t is plain data, zero is valid, and WNOWAIT leaves what it finds as it is.
            let pid = unsafe {
                let mut found: libc::siginfo_t = std::mem::zeroed();
                if libc::waitid(libc::P_ALL, 0, &mut found, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) != 0 { return }
                found.si_pid()
            };
            if pid == 0 || u32::try_from(pid).ok() == program { return }
            // SAFETY: waitpid accepts a null status.
            if unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) } != pid { return }
        }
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
    let ran = async {
        let mut ended = leftovers::adopt()?;
        let mut child = tokio::process::Command::new(program).args(args).spawn()?;
        let pid = child.id();
        loop {
            tokio::select! {
                status = child.wait() => break status,
                Some(()) = ended.recv() => leftovers::reap(pid),
            }
        }
    }.await;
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

/// A record's own bytes, as text.
fn bytes(of: &fspy::IpcPath) -> String {
    of.strip_path_prefix("", |all| all.map(|all| all.to_string_lossy().into_owned())).unwrap_or_default()
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let mut args = args_os().skip(1).peekable();
    #[cfg(target_os = "linux")]
    if args.next_if(|first| first == "--untraced").is_some() {
        return untraced(args).await;
    }
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
    let end_leftovers = args.next_if(|first| first == "--end-leftovers").is_some();
    let (Some(out), Some(program)) = (args.next(), args.next()) else {
        eprintln!("usage: effect-ci-trace [--end-leftovers] <out.json> <program> [args...]");
        return ExitCode::from(2);
    };
    #[cfg(target_os = "linux")]
    let mut ended = match end_leftovers.then(leftovers::adopt).transpose() {
        Ok(ended) => ended,
        Err(error) => {
            eprintln!("effect-ci-trace: {error}");
            return ExitCode::from(127);
        }
    };
    // Whoever sets it puts what Git read back, or knows Git's answer (packages/cloudflare/src/trace-links.ts).
    const GIT_APART: &str = "EFFECT_CI_TRACE_GIT";
    let git_apart = std::env::var_os(GIT_APART).is_some();
    let mut command = fspy::Command::new(PathBuf::from(program));
    command.envs(std::env::vars_os().filter(|(name, _)| name != GIT_APART)).args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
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
    #[cfg(target_os = "linux")]
    let pid = child.id();
    // An adopted process that ended is reaped at once; without `--end-leftovers` there are none.
    let mut reaped = std::pin::pin!(async {
        #[cfg(target_os = "linux")]
        if let Some(ended) = &mut ended {
            while ended.recv().await.is_some() { leftovers::reap(pid) }
        }
        std::future::pending::<()>().await
    });
    let status = loop {
        tokio::select! {
            status = child.wait() => break status,
            all = &mut output, if printed.is_none() => printed = Some(all),
            () = &mut reaped => {}
        }
    };
    #[cfg(target_os = "linux")]
    if end_leftovers {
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
    // Each link it made or moved, with where it led, and each folder it moved, from and to.
    let (mut links, mut moves) = (BTreeSet::new(), BTreeSet::new());
    // What each short `git` command read of a `.git` folder: the command, the path, and whether it listed it.
    let mut git = BTreeSet::new();
    // macOS: how often each program started, less the starts that failed, and the programs the tracer got into.
    let (mut started, mut loaded) = (BTreeMap::<String, i64>::new(), BTreeSet::new());
    let incomplete = match &tracker.finish() {
        Ok(accesses) => {
            for access in accesses.iter() {
                let (set, path) = match access {
                    PathAccess::Symlink { path, target } => {
                        links.insert((format!("{path:?}"), format!("{target:?}")));
                        continue;
                    }
                    PathAccess::Rename { from, to } => {
                        moves.insert((format!("{from:?}"), format!("{to:?}")));
                        continue;
                    }
                    PathAccess::Started(path) => {
                        *started.entry(format!("{path:?}")).or_default() += 1;
                        continue;
                    }
                    PathAccess::Failed(path) => {
                        *started.entry(format!("{path:?}")).or_default() -= 1;
                        continue;
                    }
                    PathAccess::Loaded(path) => {
                        loaded.insert(format!("{path:?}"));
                        continue;
                    }
                    PathAccess::GitRead { path, asked, listed } if git_apart => {
                        git.insert((bytes(asked), format!("{path:?}"), listed));
                        continue;
                    }
                    PathAccess::GitRead { path, listed, .. } => (if listed { &mut dirs } else { &mut reads }, path),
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
            // Neither what such a program read nor what it started is in the record.
            started.iter().find(|(path, times)| **times > 0 && !loaded.contains(*path)).map(|(unseen, _)| {
                let program: String = serde_json::from_str(unseen).unwrap_or_else(|_| unseen.clone());
                format!("it ran {program}, whose reads macOS hides")
            })
        }
        Err(error) => Some(error.to_string()),
    };
    let text = |quoted: String| -> String { serde_json::from_str(&quoted).unwrap_or(quoted) };
    let parse = |set: BTreeSet<String>| -> Vec<String> { set.into_iter().map(text).collect() };
    let pairs = |set: BTreeSet<(String, String)>| -> Vec<[String; 2]> {
        set.into_iter().map(|(one, other)| [text(one), text(other)]).collect()
    };
    let mut body = serde_json::json!({
        "exitCode": code,
        "incomplete": incomplete,
        "reads": parse(reads),
        "readDirs": parse(dirs),
        "writes": parse(writes),
        "folders": parse(folders.difference(&entries).cloned().collect()),
        "links": pairs(links),
        "moves": pairs(moves),
    });
    if git_apart {
        body["git"] = git.into_iter().map(|(asked, path, listed)| {
            let (asked, variables) = asked.split_once("\0\0").unwrap_or((&asked, ""));
            let list = |text: &str| -> Vec<String> { text.split_terminator('\0').map(str::to_owned).collect() };
            serde_json::json!({ "asked": list(asked), "variables": list(variables), "path": text(path), "listed": listed })
        }).collect();
    }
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
