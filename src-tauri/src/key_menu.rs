//! No key opens a window's own menu (Restore, Move, Size, Close). Alt tapped alone, Alt+Space, and the Alt that is let go
//! after Alt+Space was claimed as a hotkey (alt_space.rs) each ask Windows for it (WM_SYSCOMMAND, SC_KEYMENU), and these
//! windows draw no menu bar for it to go to: the menu opened at the top left, over the page, and took the keys. Asked for
//! by the mouse (the title bar's right click) it comes as another message and still opens; so do Alt+F4 and the rest.
use tauri::{plugin::TauriPlugin, Runtime};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::{SC_KEYMENU, WM_NCDESTROY, WM_SYSCOMMAND};

const ID: usize = 0x7663_6b6d;

unsafe extern "system" fn guard(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, _: usize, _: usize) -> LRESULT {
    // (The low four bits are Windows' own.)
    if msg == WM_SYSCOMMAND && (wparam & 0xfff0) as u32 == SC_KEYMENU {
        return 0;
    }
    if msg == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(guard), ID);
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

/// For every window the app makes.
pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("key-menu")
        .on_window_ready(|window| {
            let w = window.clone();
            // A window's messages are only taken on its own thread.
            let _ = window.run_on_main_thread(move || {
                let Ok(h) = w.hwnd() else { return };
                if unsafe { SetWindowSubclass(h.0 as HWND, Some(guard), ID, 0) } == 0 {
                    eprintln!("[key-menu] not kept from {}", w.label());
                }
            });
        })
        .build()
}
