//! A touchpad pinch reaches the page (as wheels with ctrlKey), which zooms what is under it: a picture, a PDF. wry turns
//! WebView2's pinch off together with its zoom keys (`zoom_hotkeys_enabled`, off), so only the pinch is turned back on
//! here. That the webview never zooms the whole app with it is the page's part: index.html and src/pageSnap.ts.
use tauri::{plugin::TauriPlugin, Runtime};
use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2Controller, ICoreWebView2Settings5};
use windows::core::{Interface, Result, BOOL};

fn on(c: &ICoreWebView2Controller) -> Result<(bool, bool)> {
    unsafe {
        let settings = c.CoreWebView2()?.Settings()?;
        settings.SetIsZoomControlEnabled(false)?;
        let five = settings.cast::<ICoreWebView2Settings5>()?;
        five.SetIsPinchZoomEnabled(true)?;
        let (mut pinch, mut keys) = (BOOL(0), BOOL(0));
        five.IsPinchZoomEnabled(&mut pinch)?;
        settings.IsZoomControlEnabled(&mut keys)?;
        Ok((pinch.as_bool(), keys.as_bool()))
    }
}

/// For every window the app makes.
pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("pinch")
        .on_webview_ready(|webview| {
            let label = webview.label().to_string();
            let _ = webview.with_webview(move |w| match on(&w.controller()) {
                Ok((pinch, keys)) => eprintln!("[pinch] {label}: pinch {pinch}, zoom keys {keys}"),
                Err(e) => eprintln!("[pinch] {label}: not turned on: {e}"),
            });
        })
        .build()
}
