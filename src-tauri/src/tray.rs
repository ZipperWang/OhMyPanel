use crate::{agent, DbPool};
use tauri::{
    menu::MenuBuilder,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, RunEvent, WindowEvent,
};

const TRAY_ID: &str = "ohmypanel-main";

pub fn handle_event(app: &AppHandle, event: RunEvent) {
    match event {
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } if label == "main" => {
            let Some(window) = app.get_webview_window("main") else {
                return;
            };
            let language = {
                let db = app.state::<DbPool>();
                let Ok(db) = db.lock() else { return };
                match agent::global(&db) {
                    Ok(settings) if agent::ENABLED_MODES.contains(&settings.mode.as_str()) => (),
                    Ok(_) => return,
                    Err(error) => {
                        log::warn!("Cannot read MCP settings: {error}");
                        return;
                    }
                }
                db.query_row(
                    "SELECT value FROM settings WHERE key='language'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap_or_else(|_| "zh-CN".into())
            };
            api.prevent_close();
            if app.tray_by_id(TRAY_ID).is_none() {
                let (show, quit) = match language.as_str() {
                    "zh-CN" => ("显示主窗口", "退出 OhMyPanel"),
                    "zh-TW" => ("顯示主視窗", "結束 OhMyPanel"),
                    "ja" => ("メインウィンドウを表示", "OhMyPanel を終了"),
                    "ko" => ("메인 창 표시", "OhMyPanel 종료"),
                    "fr" => ("Afficher la fenêtre principale", "Quitter OhMyPanel"),
                    "de" => ("Hauptfenster anzeigen", "OhMyPanel beenden"),
                    "ru" => ("Показать главное окно", "Выйти из OhMyPanel"),
                    "pt" => ("Mostrar janela principal", "Sair do OhMyPanel"),
                    "ar" => ("إظهار النافذة الرئيسية", "إنهاء OhMyPanel"),
                    _ => ("Show main window", "Quit OhMyPanel"),
                };
                let Some(icon) = app.default_window_icon() else {
                    log::warn!("No application icon for the system tray");
                    let _ = window.minimize();
                    return;
                };
                let tray = MenuBuilder::new(app)
                    .text("tray-show", show)
                    .separator()
                    .text("tray-quit", quit)
                    .build()
                    .and_then(|menu| {
                        TrayIconBuilder::with_id(TRAY_ID)
                            .icon(icon.clone())
                            .tooltip("OhMyPanel · MCP")
                            .menu(&menu)
                            .show_menu_on_left_click(false)
                            .build(app)
                    });
                if let Err(error) = tray {
                    log::warn!("Cannot create system tray icon: {error}");
                    let _ = window.minimize();
                    return;
                }
            }
            if let Err(error) = window.hide() {
                log::warn!("Cannot hide main window: {error}");
                app.remove_tray_by_id(TRAY_ID);
                let _ = window.minimize();
            }
            return;
        }
        RunEvent::MenuEvent(event) if event.id() == "tray-quit" => {
            app.exit(0);
            return;
        }
        RunEvent::MenuEvent(event) if event.id() == "tray-show" => (),
        RunEvent::TrayIconEvent(TrayIconEvent::Click {
            id,
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        }) if id == TRAY_ID => (),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => (),
        _ => return,
    }
    if let Some(window) = app.get_webview_window("main") {
        if let Err(error) = window.show() {
            log::warn!("Cannot show main window: {error}");
            return;
        }
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.set_focus();
        app.remove_tray_by_id(TRAY_ID);
    }
}
