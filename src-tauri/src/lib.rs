#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
compile_error!("O PokeIdle Deck roda no macOS, Windows e Linux.");

mod accounts;
mod automation;
mod autoprey;
mod config;
mod deck;
mod export;
mod layout;
#[cfg(not(target_os = "linux"))]
mod memory;
mod hunt;
mod sniper;
mod mcp_bridge;
mod page;
mod menus;
mod prompt;
#[cfg(target_os = "macos")]
mod selftest;
#[cfg(all(target_os = "linux", debug_assertions))]
mod linux_selftest;
#[cfg(all(target_os = "linux", debug_assertions))]
use linux_selftest as selftest;
#[cfg(not(any(target_os = "macos", all(target_os = "linux", debug_assertions))))]
#[path = "selftest_stub.rs"]
mod selftest;
#[cfg(target_os = "macos")]
mod webkit;
#[cfg(windows)]
#[path = "webview2.rs"]
mod webkit;

#[cfg(target_os = "linux")]
#[path = "webkitgtk.rs"]
mod webkit;

use tauri::Manager;

pub fn run() {
    let mut builder = tauri::Builder::default();
    // Um deck só: dois abertos usariam as mesmas contas e o mesmo deck.json. Com outra pasta de dados
    // (autotestes) pode rodar junto.
    if std::env::var_os("DECK_DATA_DIR").is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = deck::main_window(app) {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    }
    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(menus::AppMenuState::default())
        .manage(prompt::PromptState::default())
        .manage(automation::Automation::default())
        .manage(autoprey::AutoPrey::default())
        .manage(hunt::Hunt::default())
        .manage(sniper::Sniper::default())
        .invoke_handler(tauri::generate_handler![
            menus::deck_state,
            menus::deck_action,
            menus::deck_menu,
            menus::zoom_menu,
            menus::account_menu,
            menus::page_key,
            menus::ultra_menu,
            automation::account_click,
            hunt::hunt_wishlist,
            automation::restock_get,
            automation::restock_set,
            automation::autohunt_get,
            automation::autohunt_set,
            autoprey::autoprey_get,
            autoprey::autoprey_set,
            sniper::sniper_order,
            sniper::sniper_event,
            sniper::sniper_catalog,
            sniper::sniper_get,
            sniper::sniper_set,
            accounts::account_eval,
            accounts::account_report,
            prompt::prompt_info,
            prompt::prompt_fit,
            prompt::prompt_submit,
            export::market_export_info,
            export::market_export_start,
            export::market_export_status,
            export::market_export_cancel,
        ])
        .on_menu_event(menus::on_menu_event)
        .setup(|app| {
            let handle = app.handle();
            #[cfg(windows)]
            log_to_file(handle);
            hunt::load(handle);
            // Antes das contas: elas só recebem os scripts da ponte se a porta abriu.
            mcp_bridge::start(handle);
            deck::setup(handle)?;
            hunt::update_later(handle);
            automation::start_auto_hunt_timer(handle);
            #[cfg(not(target_os = "linux"))]
            memory::start(handle);
            if let Ok(phase) = std::env::var("DECK_SELFTEST") {
                selftest::start(handle.clone(), phase);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    app.run(|app, event| {
        if let tauri::RunEvent::ExitRequested { .. } = event {
            if app.try_state::<deck::Deck>().is_some() {
                deck::save_window(app);
            }
        }
    });
}

/// No Windows o app não tem console: os avisos (`eprintln!`) vão para `deck.log`, na pasta de dados.
#[cfg(windows)]
fn log_to_file(app: &tauri::AppHandle) {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        System::Console::{SetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE},
    };
    let dir = deck::data_dir(app);
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("deck.log");
    // Começa de novo a cada abertura, guardando a anterior.
    let _ = std::fs::rename(&path, dir.join("deck.anterior.log"));
    let Ok(file) = std::fs::File::create(&path) else { return };
    let handle = HANDLE(file.as_raw_handle());
    unsafe {
        let _ = SetStdHandle(STD_ERROR_HANDLE, handle);
        let _ = SetStdHandle(STD_OUTPUT_HANDLE, handle);
    }
    std::mem::forget(file);
    std::panic::set_hook(Box::new(|info| eprintln!("[pânico] {info}")));
}
