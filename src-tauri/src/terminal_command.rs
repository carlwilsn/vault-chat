//! The `vault-chat` terminal command on Windows (server/deploy/vault-chat-terminal.mjs): the way to the agents when this
//! app, or its server, is broken. Each start of the app (first run, every update) puts it in place, from the shell's own
//! setup, before and whatever the frontend does:
//!   <app data>/terminal/node.exe, vault-chat-terminal.mjs   copies: a terminal left open must not lock the installer's
//!                                                           own node.exe, and they outlive a broken install
//!   %LOCALAPPDATA%\Microsoft\WindowsApps\vault-chat.cmd     Windows has this folder on every user's PATH, so PATH
//!                                                           itself is never edited
//! It works the same for both installers (NSIS and MSI), which is why it is not an installer hook.

use std::path::{Path, PathBuf};

const SCRIPT: &str = "vault-chat-terminal.mjs";

/// `src` at `dst`, when it is not there already (same size, not older). A copy in use is left for the next start.
fn place(src: &Path, dst: &Path) -> std::io::Result<()> {
    let from = std::fs::metadata(src).map_err(|e| std::io::Error::new(e.kind(), format!("{}: {e}", src.display())))?;
    if let Ok(have) = std::fs::metadata(dst) {
        if have.len() == from.len() && have.modified()? >= from.modified()? {
            return Ok(());
        }
    }
    let new = dst.with_extension("new");
    std::fs::copy(src, &new)?;
    std::fs::rename(&new, dst)
}

/// The shim. `%~dp0`-relative paths would name the PATH folder, so it goes by LOCALAPPDATA (no user name in the file:
/// cmd reads it in the console's code page). Every argument passes through.
fn shim(id: &str) -> String {
    format!("@echo off\r\n\"%LOCALAPPDATA%\\{id}\\terminal\\node.exe\" \"%LOCALAPPDATA%\\{id}\\terminal\\{SCRIPT}\" %*\r\n")
}

/// Put the command in `bin` (a folder on PATH), its files in `<state>/terminal`. `id`: the app's data folder's name.
fn install(resources: &Path, state: &Path, bin: &Path, id: &str) -> std::io::Result<PathBuf> {
    let dir = state.join("terminal");
    std::fs::create_dir_all(&dir)?;
    place(&resources.join("binaries").join(SCRIPT), &dir.join(SCRIPT))?;
    let node = dir.join("node.exe");
    if let Err(e) = place(&resources.join("binaries").join("node.exe"), &node) {
        if !node.exists() {
            return Err(e);
        }
    }
    let cmd = bin.join("vault-chat.cmd");
    let text = shim(id);
    if std::fs::read_to_string(&cmd).ok().as_deref() != Some(text.as_str()) {
        std::fs::write(&cmd, text)?;
    }
    Ok(dir)
}

/// From the app's setup, on a thread of its own (copying Node takes a moment, once per Node version).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn start(resources: PathBuf, state: PathBuf) {
    std::thread::spawn(move || {
        let Some(id) = state.file_name().map(|n| n.to_string_lossy().to_string()) else { return };
        let Some(bin) = std::env::var_os("LOCALAPPDATA").map(|l| PathBuf::from(l).join("Microsoft").join("WindowsApps")).filter(|b| b.is_dir()) else {
            println!("[terminal] no WindowsApps folder: the vault-chat command is not installed");
            return;
        };
        match install(&resources, &state, &bin, &id) {
            Ok(dir) => {
                // While the box answers, it keeps the user name SSH needs when the server does not.
                let mut cmd = std::process::Command::new(dir.join("node.exe"));
                cmd.arg(dir.join(SCRIPT)).arg("--learn").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
                crate::local_server::no_window(&mut cmd);
                let _ = cmd.status();
            }
            Err(e) => println!("[terminal] could not install the vault-chat command: {e}"),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_lands_beside_the_app_data_and_an_update_replaces_it() {
        let root = std::env::temp_dir().join(format!("vc-terminal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (res, state, bin) = (root.join("res"), root.join("com.vault-chat.app"), root.join("bin"));
        std::fs::create_dir_all(res.join("binaries")).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(res.join("binaries").join(SCRIPT), "one").unwrap();
        assert!(install(&res, &state, &bin, "com.vault-chat.app").is_err(), "no Node anywhere: said, not half done");
        assert!(!bin.join("vault-chat.cmd").exists());
        std::fs::write(res.join("binaries").join("node.exe"), "node").unwrap();
        let dir = install(&res, &state, &bin, "com.vault-chat.app").unwrap();
        assert_eq!(std::fs::read_to_string(dir.join(SCRIPT)).unwrap(), "one");
        let cmd = std::fs::read_to_string(bin.join("vault-chat.cmd")).unwrap();
        assert!(cmd.contains("%LOCALAPPDATA%\\com.vault-chat.app\\terminal\\node.exe") && cmd.ends_with("%*\r\n"), "{cmd}");
        std::fs::write(res.join("binaries").join(SCRIPT), "second").unwrap();
        install(&res, &state, &bin, "com.vault-chat.app").unwrap();
        assert_eq!(std::fs::read_to_string(dir.join(SCRIPT)).unwrap(), "second");
        // An install that lost its Node keeps the copy it made.
        std::fs::remove_file(res.join("binaries").join("node.exe")).unwrap();
        install(&res, &state, &bin, "com.vault-chat.app").unwrap();
        std::fs::remove_dir_all(&root).ok();
    }
}
