//! Programs the agent runs on this computer (server/laptopRun.ts asks, src/laptopRun.ts carries): started hidden, as the
//! user the app runs as, their output read and their input written over the app's own connection to the box. Nothing
//! listens here. One that ends by itself leaves alone what it started (an app it opened stays open); one that is
//! stopped, runs past its limit, or that nobody has asked after for ORPHAN goes with everything it started, and so does
//! any still running when the app ends.
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

/// Unread output kept per stream; past it the program waits, as on a full pipe.
const BUFFER: usize = 4 * 1024 * 1024;
/// The most one poll gives of each stream.
const PIECE: usize = 256 * 1024;
/// A program the page no longer polls (it was reloaded, or the box went away).
const ORPHAN: Duration = Duration::from_secs(90);
/// How long output is still awaited after the program ended (what it opened may hold the pipe for ever).
const DRAIN: Duration = Duration::from_millis(700);
const MOST: usize = 12;

#[derive(Default)]
struct State {
    out: [Vec<u8>; 2],
    open: usize,
    code: Option<i32>,
    ended: Option<Instant>,
    why: Option<&'static str>,
    polled: Option<Instant>,
    /// When output last came in or was taken.
    moved: Option<Instant>,
    /// Forgotten: what still comes is dropped.
    gone: bool,
}
impl State {
    /// It ended and all it wrote was taken. What it opened may hold its pipes for ever, so they are not waited on.
    fn done(&self) -> bool {
        self.out.iter().all(|o| o.is_empty())
            && self.ended.is_some_and(|e| self.open == 0 || e.elapsed() > DRAIN * 7 || (e.elapsed() > DRAIN && !self.moved.is_some_and(|m| m.elapsed() < DRAIN)))
    }
}

struct Run {
    state: Mutex<State>,
    changed: Condvar,
    stdin: Mutex<Option<ChildStdin>>,
    tree: tree::Tree,
}

#[derive(serde::Serialize, Debug)]
pub struct Piece {
    out: String,
    err: String,
    running: bool,
    code: Option<i32>,
    /// "stopped" | "time" | "orphan": it was ended, and why.
    why: Option<&'static str>,
}

fn runs() -> &'static Mutex<HashMap<String, Arc<Run>>> {
    static R: OnceLock<Mutex<HashMap<String, Arc<Run>>>> = OnceLock::new();
    R.get_or_init(Default::default)
}
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
fn find(id: &str) -> Result<Arc<Run>, String> {
    lock(runs()).get(id).cloned().ok_or_else(|| "no such program".to_string())
}

/// %NAME% as cmd.exe reads it; one that is not set stays as written.
fn expand(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(a) = rest.find('%') {
        out.push_str(&rest[..a]);
        let tail = &rest[a + 1..];
        match tail.find('%').map(|b| (b, std::env::var(&tail[..b]))) {
            Some((b, Ok(v))) if b > 0 => {
                out.push_str(&v);
                rest = &tail[b + 1..];
            }
            _ => {
                out.push('%');
                rest = tail;
            }
        }
    }
    out + rest
}

pub fn start(id: String, program: &str, args: &[String], cwd: Option<&str>, stdin: bool, limit: Option<Duration>) -> Result<u32, String> {
    let mut all = lock(runs());
    if all.contains_key(&id) {
        return Err("already started".into());
    }
    if all.len() >= MOST {
        return Err(format!("{MOST} programs are running already: stop one first"));
    }
    let mut cmd = Command::new(expand(program));
    cmd.args(args.iter().map(|a| expand(a)));
    let home = std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).ok();
    if let Some(d) = cwd.map(expand).or(home) {
        cmd.current_dir(d);
    }
    cmd.stdin(if stdin { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    tree::hide(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("{program} could not start: {e}"))?;
    let pid = child.id();
    let run = Arc::new(Run {
        state: Mutex::new(State { open: 2, polled: Some(Instant::now()), ..Default::default() }),
        changed: Condvar::new(),
        stdin: Mutex::new(child.stdin.take()),
        tree: tree::Tree::of(&child),
    });
    let pipes: [Option<Box<dyn Read + Send>>; 2] = [child.stdout.take().map(|p| Box::new(p) as _), child.stderr.take().map(|p| Box::new(p) as _)];
    for (i, pipe) in pipes.into_iter().enumerate() {
        let run = run.clone();
        std::thread::spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            if let Some(mut pipe) = pipe {
                while let Ok(n) = pipe.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    let mut s = lock(&run.state);
                    while s.out[i].len() > BUFFER && !s.gone {
                        s = run.changed.wait(s).unwrap_or_else(|e| e.into_inner());
                    }
                    if s.gone {
                        continue;
                    }
                    s.out[i].extend_from_slice(&buf[..n]);
                    s.moved = Some(Instant::now());
                    run.changed.notify_all();
                }
            }
            lock(&run.state).open -= 1;
            run.changed.notify_all();
        });
    }
    all.insert(id.clone(), run.clone());
    drop(all);
    // The one that waits for its end, and ends it when it must.
    std::thread::spawn(move || {
        let began = Instant::now();
        let code = loop {
            match child.try_wait() {
                Ok(Some(s)) => break s.code(),
                Err(_) => break None,
                Ok(None) => {}
            }
            let why = {
                let s = lock(&run.state);
                match () {
                    _ if s.why.is_some() => s.why,
                    _ if limit.is_some_and(|l| began.elapsed() > l) => Some("time"),
                    _ if s.polled.is_some_and(|p| p.elapsed() > ORPHAN) => Some("orphan"),
                    _ => None,
                }
            };
            if why.is_some() {
                lock(&run.state).why = why;
                run.tree.end();
                let _ = child.kill();
            }
            std::thread::sleep(Duration::from_millis(if began.elapsed().as_secs() < 5 { 10 } else { 60 }));
        };
        if lock(&run.state).why.is_none() {
            run.tree.leave();
        }
        *lock(&run.stdin) = None;
        let mut s = lock(&run.state);
        s.code = code;
        s.ended = Some(Instant::now());
        drop(s);
        run.changed.notify_all();
        // Its last output waits for the page; a page that is gone does not come for it.
        std::thread::sleep(ORPHAN);
        lock(runs()).remove(&id);
        lock(&run.state).gone = true;
        run.changed.notify_all();
    });
    Ok(pid)
}

/// What it wrote since the last poll; waits up to `wait` for something new. After the piece that says it no longer
/// runs, it is forgotten.
pub fn poll(id: &str, wait: Duration) -> Result<Piece, String> {
    let run = find(id)?;
    let until = Instant::now() + wait;
    let mut s = lock(&run.state);
    loop {
        s.polled = Some(Instant::now());
        let some = s.out.iter().any(|o| !o.is_empty());
        let now = Instant::now();
        if some || s.done() || now >= until {
            let mut take = |i: usize| {
                let n = s.out[i].len().min(PIECE);
                B64.encode(s.out[i].drain(..n).collect::<Vec<u8>>())
            };
            let (out, err) = (take(0), take(1));
            if some {
                s.moved = Some(now);
            }
            let running = !s.done();
            s.gone = !running;
            let piece = Piece { out, err, running, code: s.code, why: s.why };
            drop(s);
            run.changed.notify_all();
            if !running {
                lock(runs()).remove(id);
            }
            return Ok(piece);
        }
        let step = if s.ended.is_some() { Duration::from_millis(50) } else { Duration::from_secs(1) };
        s = run.changed.wait_timeout(s, step.min(until - now)).unwrap_or_else(|e| e.into_inner()).0;
    }
}

/// Write to its input; `close`: that was all.
pub fn write(id: &str, data: &[u8], close: bool) -> Result<(), String> {
    let run = find(id)?;
    let mut pipe = lock(&run.stdin);
    let p = pipe.as_mut().ok_or("its input is closed")?;
    p.write_all(data).and_then(|_| p.flush()).map_err(|e| e.to_string())?;
    if close {
        *pipe = None;
    }
    Ok(())
}

pub fn stop(id: &str) -> Result<(), String> {
    let run = find(id)?;
    let mut s = lock(&run.state);
    if s.ended.is_none() && s.why.is_none() {
        s.why = Some("stopped");
    }
    Ok(())
}

/// The app ends (Quit, an update): so does what still runs here.
pub fn stop_all() {
    for run in lock(runs()).values() {
        if lock(&run.state).ended.is_none() {
            run.tree.end();
        }
    }
}

async fn off<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn laptop_start(id: String, program: String, args: Vec<String>, cwd: Option<String>, stdin: bool, limit_ms: Option<u64>) -> Result<u32, String> {
    off(move || start(id, &program, &args, cwd.as_deref(), stdin, limit_ms.map(Duration::from_millis))).await
}
#[tauri::command]
pub async fn laptop_poll(id: String, wait_ms: u64) -> Result<Piece, String> {
    off(move || poll(&id, Duration::from_millis(wait_ms.min(30_000)))).await
}
#[tauri::command]
pub async fn laptop_write(id: String, data: String, close: bool) -> Result<(), String> {
    off(move || write(&id, &B64.decode(data).map_err(|e| e.to_string())?, close)).await
}
#[tauri::command]
pub async fn laptop_stop(id: String) -> Result<(), String> {
    off(move || stop(&id)).await
}

#[cfg(windows)]
mod tree {
    use std::os::windows::{io::AsRawHandle, process::CommandExt};
    use std::process::{Child, Command};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::*;

    /// No console window; what it starts from the console shares the hidden one.
    pub fn hide(cmd: &mut Command) {
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    /// The program and all it starts: a job object, which ends them all when the app's last handle to it goes.
    pub struct Tree(HANDLE);
    unsafe impl Send for Tree {}
    unsafe impl Sync for Tree {}
    impl Tree {
        pub fn of(child: &Child) -> Tree {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                let t = Tree(job);
                t.limit(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE);
                AssignProcessToJobObject(job, child.as_raw_handle() as HANDLE);
                t
            }
        }
        fn limit(&self, flags: u32) {
            unsafe {
                let mut i: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                i.BasicLimitInformation.LimitFlags = flags;
                SetInformationJobObject(self.0, JobObjectExtendedLimitInformation, &i as *const _ as *const _, std::mem::size_of_val(&i) as u32);
            }
        }
        pub fn end(&self) {
            unsafe { TerminateJobObject(self.0, 1) };
        }
        pub fn leave(&self) {
            self.limit(0);
        }
    }
    impl Drop for Tree {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }
}

#[cfg(unix)]
mod tree {
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command};
    pub fn hide(cmd: &mut Command) {
        cmd.process_group(0);
    }
    pub struct Tree(i32);
    impl Tree {
        pub fn of(child: &Child) -> Tree {
            Tree(child.id() as i32)
        }
        pub fn end(&self) {
            unsafe { libc::kill(-self.0, libc::SIGKILL) };
        }
        pub fn leave(&self) {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    fn sh(windows: &str, _unix: &str) -> (String, Vec<String>) {
        ("cmd.exe".into(), vec!["/d".into(), "/c".into(), windows.into()])
    }
    #[cfg(unix)]
    fn sh(_windows: &str, unix: &str) -> (String, Vec<String>) {
        ("sh".into(), vec!["-c".into(), unix.into()])
    }
    fn all(id: &str) -> (String, String, Option<i32>, Option<&'static str>) {
        let (mut o, mut e) = (Vec::new(), Vec::new());
        loop {
            let p = poll(id, Duration::from_secs(5)).unwrap();
            o.extend(B64.decode(p.out).unwrap());
            e.extend(B64.decode(p.err).unwrap());
            if !p.running {
                return (String::from_utf8_lossy(&o).trim().into(), String::from_utf8_lossy(&e).trim().into(), p.code, p.why);
            }
        }
    }

    #[test]
    fn output_and_exit_code() {
        let (p, a) = sh("echo out& echo err 1>&2& exit 3", "echo out; echo err >&2; exit 3");
        start("t1".into(), &p, &a, None, false, None).unwrap();
        assert_eq!(all("t1"), ("out".into(), "err".into(), Some(3), None));
        assert!(poll("t1", Duration::ZERO).is_err());
    }
    #[test]
    fn a_long_output_arrives_whole() {
        let (p, a) = sh("for /l %i in (1,1,60000) do @echo 0123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789", "head -c 6000000 /dev/zero | tr '\\0' x");
        start("t2".into(), &p, &a, None, false, None).unwrap();
        assert!(all("t2").0.len() >= 6_000_000 - 2);
    }
    #[test]
    fn input_reaches_it_and_closing_ends_it() {
        let (p, a) = sh("findstr x", "cat");
        start("t3".into(), &p, &a, None, true, None).unwrap();
        write("t3", b"x one\n", false).unwrap();
        write("t3", b"x two\n", true).unwrap();
        assert!(write("t3", b"x", false).is_err());
        assert_eq!(all("t3").0.lines().map(|l| l.trim()).collect::<Vec<_>>(), ["x one", "x two"]);
    }
    #[test]
    fn a_limit_and_a_stop_end_it_with_what_it_started() {
        let (p, a) = sh("ping -n 60 127.0.0.1 >nul", "sleep 60 | sleep 60");
        let t = Instant::now();
        start("t4".into(), &p, &a, None, false, Some(Duration::from_millis(300))).unwrap();
        assert_eq!(all("t4").3, Some("time"));
        start("t5".into(), &p, &a, None, false, None).unwrap();
        stop("t5").unwrap();
        assert_eq!(all("t5").3, Some("stopped"));
        assert!(t.elapsed() < Duration::from_secs(10));
    }
    #[test]
    fn what_it_left_running_does_not_hold_it_up() {
        let (p, a) = sh("start /b ping -n 8 127.0.0.1 & echo done", "sleep 8 & echo done");
        let t = Instant::now();
        start("t6".into(), &p, &a, None, false, None).unwrap();
        let r = all("t6");
        assert!(r.0.contains("done") && r.2 == Some(0) && r.3.is_none(), "{r:?}");
        assert!(t.elapsed() < Duration::from_secs(5));
    }
    #[test]
    fn names_between_percents_are_read() {
        std::env::set_var("VC_RUN_T", "yes");
        assert_eq!(expand("a%VC_RUN_T%b 50% %NOPE_X%"), "ayesb 50% %NOPE_X%");
        assert!(start("t7".into(), "no-such-program-x", &[], None, false, None).is_err());
    }
}
