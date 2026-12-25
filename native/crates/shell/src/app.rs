//! app.rs - the gpui application and its window.
use gpui::{App, Bounds, Entity, Render, Window, WindowBounds, WindowOptions, px, size};
use std::borrow::Cow;

/// AppWindow - what the window is called and what it needs before its first view.
pub struct AppWindow {
    /// the Wayland app_id and X11 class
    pub app_id: &'static str,
    pub title: String,
    /// faces for gpui's text system (margin-doc fonts::ui_fonts())
    pub fonts: Vec<Cow<'static, [u8]>>,
}

/// run() - start gpui on this platform and open one window whose root view @build makes.
///
/// The platform may be Wayland or X11, never headless: GPUI_HEADLESS is margin-shots' alone
/// (native-plan M1). Without a display server to reach, run() says so and returns an error
/// before gpui starts, instead of gpui's panic. A window that cannot open (no GPU
/// presentation: Vulkan on an X server without DRI3, a broken driver) must not leave a
/// process without a window: it says why and the process exits with status 1, so that
/// scripts and launchers see it.
pub fn run<V: 'static + Render>(w: AppWindow, build: impl FnOnce(&mut Window, &mut App) -> Entity<V> + 'static) -> Result<(), String> {
    crate::display::find()?;
    let failed = std::rc::Rc::new(std::cell::Cell::new(false));
    let failed2 = failed.clone();
    gpui_platform::linux(gpui::WindowingModes::WAYLAND | gpui::WindowingModes::X11).run(move |cx: &mut App| {
        let _ = cx.text_system().add_fonts(w.fonts);
        let bounds = Bounds::centered(None, size(px(1280.0), px(1000.0)), cx);
        let opened = cx.open_window(
            WindowOptions { window_bounds: Some(WindowBounds::Windowed(bounds)), app_id: Some(w.app_id.into()), titlebar: Some(gpui::TitlebarOptions { title: Some(w.title.into()), ..Default::default() }), ..Default::default() },
            build,
        );
        let failed = failed2.clone();
        cx.spawn(async move |cx| {
            if let Err(e) = opened.await {
                eprintln!("margin-native: cannot open a window: {e:#}");
                eprintln!("margin-native: MARGIN_NATIVE_GL=1 lets wgpu try OpenGL as well");
                failed.set(true);
                cx.update(|cx| cx.quit());
            }
        })
        .detach();
        cx.activate(true);
    });
    if failed.get() {
        std::process::exit(1);
    }
    Ok(())
}
