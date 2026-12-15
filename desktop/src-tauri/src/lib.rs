use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, State,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopConfig {
    pub daemon_url: String,
    pub authorized_dirs: Vec<String>,
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            daemon_url: "http://127.0.0.1:3000".to_string(),
            authorized_dirs: Vec::new(),
        }
    }
}

struct AppState {
    config: Mutex<DesktopConfig>,
    config_path: PathBuf,
}

fn persist_config(path: &PathBuf, cfg: &DesktopConfig) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(cfg) {
        let _ = fs::write(path, json);
    }
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let visible = win.is_visible().unwrap_or(false);
        if visible {
            let _ = win.hide();
        } else {
            let _ = win.show();
            let _ = win.set_focus();
        }
    }
}

#[tauri::command]
fn get_desktop_config(state: State<'_, AppState>) -> DesktopConfig {
    state.config.lock().map(|g| g.clone()).unwrap_or_default()
}

#[tauri::command]
fn save_daemon_url(url: String, state: State<'_, AppState>) -> DesktopConfig {
    let clean = url.trim().trim_end_matches('/').to_string();
    let mut cfg = state.config.lock().unwrap();
    if clean.starts_with("http://") || clean.starts_with("https://") {
        cfg.daemon_url = clean;
        persist_config(&state.config_path, &cfg);
    }
    cfg.clone()
}

#[tauri::command]
fn authorize_directory(app: AppHandle, state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let picked = app.dialog().file().blocking_pick_folder();
    let mut cfg = state.config.lock().map_err(|_| "配置锁异常".to_string())?;
    if let Some(folder) = picked {
        let dir_str = folder.to_string();
        if !dir_str.is_empty() && !cfg.authorized_dirs.contains(&dir_str) {
            cfg.authorized_dirs.push(dir_str);
            persist_config(&state.config_path, &cfg);
        }
    }
    Ok(cfg.authorized_dirs.clone())
}

#[tauri::command]
fn revoke_authorized_dir(path: String, state: State<'_, AppState>) -> Vec<String> {
    let mut cfg = state.config.lock().unwrap();
    cfg.authorized_dirs.retain(|d| d != &path);
    persist_config(&state.config_path, &cfg);
    cfg.authorized_dirs.clone()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            let cfg_dir = app.path().app_config_dir().unwrap_or_else(|_| PathBuf::from("."));
            let cfg_path = cfg_dir.join("ghosyn-desktop.json");
            let loaded: DesktopConfig = fs::read_to_string(&cfg_path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default();

            app.manage(AppState {
                config: Mutex::new(loaded),
                config_path: cfg_path,
            });

            // 1. 注册系统托盘菜单
            let item_open = MenuItem::with_id(app, "open", "打开 Ghosyn 工作台", true, None::<&str>)?;
            let item_quit = MenuItem::with_id(app, "quit", "退出托盘伴侣", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&item_open, &item_quit])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Ghosyn 随身智能体工作台 (Alt+Shift+Space)")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => toggle_main_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder.build(app)?;

            // 2. 注册全局快捷键 Alt+Shift+Space 一键呼出/隐藏主窗
            let shortcut = Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::Space);
            let handle = app.handle().clone();
            let _ = app.global_shortcut().on_shortcut(shortcut, move |_app, _sc, ev| {
                if ev.state() == ShortcutState::Pressed {
                    toggle_main_window(&handle);
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_desktop_config,
            save_daemon_url,
            authorize_directory,
            revoke_authorized_dir
        ])
        .run(tauri::generate_context!())
        .expect("启动 Ghosyn Tauri 桌面壳失败");
}
