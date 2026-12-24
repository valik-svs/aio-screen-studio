//! The daemon as a process: starting it, not too often, and ending one that hangs.

use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// The pause before each further start within `MEMORY`. A daemon that dies as it
/// starts was started again by every status poll, for as long as the app ran.
const PAUSES: [u64; 5] = [0, 1, 2, 5, 30];
const MEMORY: Duration = Duration::from_secs(300);

/// What the daemon prints, crashes included, goes here, beside the themes.
const LOG_FILE: &str = "daemon.log";
const OLD_LOG_FILE: &str = "daemon.old.log";
const LOG_LIMIT: u64 = 256 * 1024;

#[derive(Default)]
pub struct DaemonProcess {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    child: Option<Child>,
    starts: VecDeque<Instant>,
    /// The folder of the log; no log before it is known.
    directory: Option<PathBuf>,
}

/// How long after the last start the next one may be made.
fn pause(recent_starts: usize) -> Duration {
    Duration::from_secs(PAUSES[recent_starts.min(PAUSES.len() - 1)])
}

impl DaemonProcess {
    pub fn log_to(&self, directory: PathBuf) {
        self.state.lock().unwrap().directory = Some(directory);
    }

    /// Starts the daemon as a hidden background process unless the last one
    /// started is still running.
    pub fn start(&self) -> Result<(), String> {
        let mut state = self.state.lock().unwrap();
        if let Some(child) = state.child.as_mut() {
            match child.try_wait() {
                Ok(None) => return Ok(()),
                Ok(Some(status)) => {
                    state.child = None;
                    // A crash inside a system library prints nothing; its code is all there is.
                    state.log(&format!("the daemon ended: {status}"));
                }
                Err(_) => state.child = None,
            }
        }
        while state.starts.front().is_some_and(|at| at.elapsed() > MEMORY) {
            state.starts.pop_front();
        }
        let wait = pause(state.starts.len());
        if state.starts.back().is_some_and(|at| at.elapsed() < wait) {
            return Err("The daemon keeps ending; waiting before the next start".into());
        }
        let path = candidates().into_iter().find(|path| path.exists()).ok_or("The daemon is missing")?;
        let mut command = Command::new(&path);
        command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(state.open_log().map_or_else(Stdio::null, Stdio::from));
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        state.child = Some(command.spawn().map_err(|error| format!("The daemon did not start: {error}"))?);
        state.starts.push_back(Instant::now());
        Ok(())
    }

    /// Ends a daemon that no longer answers. `pid` is the one it gave in INFO,
    /// for a daemon started by an earlier run of the app.
    pub fn kill(&self, pid: Option<u32>) -> bool {
        let mut state = self.state.lock().unwrap();
        if let Some(mut child) = state.child.take() {
            if matches!(child.try_wait(), Ok(None)) {
                let ended = child.kill().is_ok();
                let _ = child.wait();
                state.log("the daemon did not answer and was ended");
                return ended;
            }
        }
        let Some(pid) = pid.map(sysinfo::Pid::from_u32) else { return false };
        let mut system = sysinfo::System::new();
        system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[pid]), true);
        // The number may belong to another program by now.
        let ours = |path: &Path| candidates().iter().any(|own| fs::canonicalize(own).ok() == fs::canonicalize(path).ok());
        match system.process(pid) {
            Some(process) if process.exe().is_some_and(ours) => {
                state.log("a daemon from an earlier run did not answer and was ended");
                process.kill()
            }
            _ => false,
        }
    }

    /// Keeps the log of a daemon that runs for weeks from growing without end.
    pub fn trim_log(&self) {
        let state = self.state.lock().unwrap();
        let Some(path) = state.directory.as_ref().map(|directory| directory.join(LOG_FILE)) else { return };
        if fs::metadata(&path).is_ok_and(|file| file.len() > 4 * LOG_LIMIT) {
            // The daemon appends, so it carries on at the new end.
            let _ = OpenOptions::new().write(true).open(&path).and_then(|file| file.set_len(0));
        }
    }
}

impl State {
    fn open_log(&self) -> Option<fs::File> {
        let directory = self.directory.as_ref()?;
        let path = directory.join(LOG_FILE);
        if fs::metadata(&path).is_ok_and(|file| file.len() > LOG_LIMIT) {
            let _ = fs::rename(&path, directory.join(OLD_LOG_FILE));
        }
        OpenOptions::new().create(true).append(true).open(path).ok()
    }

    fn log(&self, line: &str) {
        if let Some(mut file) = self.open_log() {
            let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |at| at.as_secs());
            let _ = writeln!(file, "[app] {at} {line}");
        }
    }
}

fn candidates() -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        // 1. Installed layout: bundled as a Tauri resource, or beside the app.
        if let Some(dir) = exe.parent() {
            v.push(dir.join("resources/aio-screen-daemon.exe"));
            v.push(dir.join("aio-screen-daemon.exe"));
        }
        // 2. Dev layout: <project>/daemon/target/release/aio-screen-daemon.exe
        //    exe is at <project>/src-tauri/target/release/aio-screen-studio.exe
        let mut project = exe.clone();
        for _ in 0..4 {
            project.pop(); // release -> target -> src-tauri -> project root
        }
        v.push(project.join("daemon/target/release/aio-screen-daemon.exe"));
    }
    // 3. Relative to cwd.
    v.push(PathBuf::from("daemon/target/release/aio-screen-daemon.exe"));
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_get_rarer_and_never_stop() {
        let pauses: Vec<u64> = (0..7).map(|starts| pause(starts).as_secs()).collect();
        assert_eq!(pauses, [0, 1, 2, 5, 30, 30, 30]);
    }
}
