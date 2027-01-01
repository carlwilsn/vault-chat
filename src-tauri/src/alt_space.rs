//! Alt+Space turns hold to talk on or off (src/dictation/keys.ts). On Windows the key never reaches the page: WebView2
//! hands it to the window, whose own menu opens (seen in the real app, 2026-12-31). So while one of the app's windows is
//! the one in use, the app claims the key as a hotkey, which comes before that menu, and tells that window's page; in
//! any other program it does what it does there. In use: Windows' own foreground window, so a web page or another view
//! laid over the app's window counts as the app.
//!
//! To the page: "alt-space", pressed, with the label of the window in use; "alt-space-key", "ready", why it could not be
//! claimed (another program has it), or "waiting" when it was not claimed yet. The page asks for that with
//! "alt-space-ask"; an app without this file never answers.
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Listener, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcut, Modifiers, Shortcut, ShortcutState};
use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId, IsIconic};

/// How the last claim went.
static KEY: Mutex<Option<String>> = Mutex::new(None);

fn key() -> Shortcut {
    Shortcut::new(Some(Modifiers::ALT), Code::Space)
}

/// The app's window in use now (one with the whole interface), by its label.
fn in_use(app: &AppHandle) -> Option<String> {
    let front = unsafe { GetForegroundWindow() };
    if front.is_null() || unsafe { IsIconic(front) } != 0 {
        return None;
    }
    app.webview_windows()
        .into_iter()
        .find(|(label, w)| (label == "main" || crate::app_windows::is_new_window(label)) && w.hwnd().is_ok_and(|h| h.0 as HWND == front))
        .map(|(label, _)| label)
}

/// Claim the key, or give it back, as the window in use says. On the main thread.
pub fn look(app: &AppHandle) {
    let Some(keys) = app.try_state::<GlobalShortcut<tauri::Wry>>() else { return };
    let now = in_use(app).is_some();
    if keys.is_registered(key()) == now {
        return;
    }
    if !now {
        if let Err(e) = keys.unregister(key()) {
            eprintln!("[alt-space] not given back: {e}");
        }
        return;
    }
    let claimed = keys.on_shortcut(key(), |app, _, event| {
        if matches!(event.state(), ShortcutState::Pressed) {
            if let Some(label) = in_use(app) {
                let _ = app.emit("alt-space", label);
            }
        }
    });
    let went = claimed.map_or_else(|e| e.to_string(), |_| "ready".to_string());
    let mut last = KEY.lock().unwrap_or_else(|p| p.into_inner());
    if last.as_ref() != Some(&went) {
        if went != "ready" {
            eprintln!("[alt-space] not free: {went}");
        }
        let _ = app.emit("alt-space-key", &went);
        *last = Some(went);
    }
}

/// How often the window in front is looked at. Events alone are not enough: started while another window was in front (an
/// update's restart), the page has its focus before the app's window comes to the front, and nothing is told when it
/// does, so the key stayed unclaimed (v0.10.24, seen on the laptop and again on a test machine, 2027-01-01).
const EVERY: Duration = Duration::from_millis(500);

fn watch(app: AppHandle) {
    let mut last = (0usize, false);
    loop {
        std::thread::sleep(EVERY);
        let front = unsafe { GetForegroundWindow() };
        let now = (front as usize, unsafe { IsIconic(front) } != 0);
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(front, &mut pid) };
        let ours = pid == std::process::id() && !now.1;
        let claimed = app.try_state::<GlobalShortcut<tauri::Wry>>().is_some_and(|k| k.is_registered(key()));
        if now != last || ours != claimed {
            let to = app.clone();
            let _ = app.run_on_main_thread(move || look(&to));
        }
        last = now;
    }
}

/// From the app's setup, once, after the hotkey plugin (safety.rs).
pub fn start(app: &AppHandle) {
    let to = app.clone();
    app.listen_any("alt-space-ask", move |_| {
        let app = to.clone();
        let _ = to.run_on_main_thread(move || {
            look(&app);
            let last = KEY.lock().unwrap_or_else(|p| p.into_inner()).clone();
            let _ = app.emit("alt-space-key", last.unwrap_or_else(|| "waiting".to_string()));
        });
    });
    let to = app.clone();
    std::thread::spawn(move || watch(to));
    look(app);
}
