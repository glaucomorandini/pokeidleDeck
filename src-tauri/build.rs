fn main() {
    let commands = tauri_build::AppManifest::new().commands(&[
        "deck_state",
        "deck_action",
        "deck_menu",
        "zoom_menu",
        "account_menu",
        "page_key",
        "ultra_menu",
        "account_click",
        "restock_get",
        "restock_set",
        "autohunt_get",
        "autohunt_set",
        "autoprey_get",
        "autoprey_set",
        "sniper_order",
        "sniper_event",
        "sniper_catalog",
        "sniper_get",
        "sniper_set",
        "account_eval",
        "account_report",
        "hunt_wishlist",
        "prompt_info",
        "prompt_fit",
        "prompt_submit",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("failed to run tauri-build");
}
