//! Teste de integração do backend GTK com uma página local. Executado por tests/linux-grid.py.
use crate::{
    accounts,
    deck::{self, Deck},
    webkit,
};
use std::time::Duration;
use tauri::{AppHandle, Manager, Url};
use uuid::Uuid;

pub fn fixture_url() -> Option<Url> {
    std::env::var_os("DECK_DATA_DIR")?;
    if std::env::var("DECK_SELFTEST").ok()? == "live" {
        return None;
    }
    let port = std::env::var("DECK_TEST_PORT").ok()?.parse::<u16>().ok()?;
    format!("http://127.0.0.1:{port}/").parse().ok()
}

pub fn start(app: AppHandle, phase: String) {
    tauri::async_runtime::spawn(async move {
        match run(&app, &phase).await {
            Ok(()) => app.exit(0),
            Err(err) => {
                eprintln!("[selftest] {phase}: {err}");
                app.exit(1);
            }
        }
    });
}

async fn main_thread<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&AppHandle) -> T + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(f(&handle));
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())
}

async fn eval(app: &AppHandle, id: Uuid, script: &str) -> Result<serde_json::Value, String> {
    let view = app
        .get_webview(&accounts::label(&id))
        .ok_or("missing pane")?;
    let value = webkit::call_async(&view, script, Duration::from_secs(5)).await?;
    serde_json::from_str(&value).map_err(|e| e.to_string())
}

async fn run(app: &AppHandle, phase: &str) -> Result<(), String> {
    if phase == "autohuntlive" {
        return auto_hunt_live(app).await;
    }
    if phase == "autopreylive" {
        return auto_prey_live(app).await;
    }
    if phase == "ultralive" {
        return ultra_live(app).await;
    }
    if phase == "live" {
        if std::env::var_os("DECK_DATA_DIR").is_none() {
            return Err("use a temporary DECK_DATA_DIR".into());
        }
        main_thread(app, |app| {
            for _ in 0..3 {
                accounts::add(app);
            }
        })
        .await?;
        let deck = app.state::<Deck>();
        for _ in 0..60 {
            let count = deck
                .accounts()
                .iter()
                .filter(|a| {
                    deck.last_report(a.id).is_some_and(|r| {
                        r["url"]
                            .as_str()
                            .is_some_and(|s| s.starts_with("https://pokeidle.io/"))
                    })
                })
                .count();
            if count == 4 {
                println!("[selftest] four live game panes reporting");
                return Ok(());
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        return Err("did not receive reports from all four game pages".into());
    }
    fixture_url().ok_or("use tests/linux-grid.py with temporary profiles")?;
    if phase == "seed" {
        main_thread(app, |app| {
            for _ in 0..3 {
                accounts::add(app);
            }
        })
        .await?;
    }
    let accounts = app.state::<Deck>().accounts();
    let count = if phase == "purge" { 3 } else { 4 };
    if accounts.len() != count {
        return Err(format!("expected {count} accounts"));
    }
    for account in &accounts {
        let id = account.id;
        for _ in 0..100 {
            if eval(app, id, "return document.title").await.ok() == Some("Deck fixture".into()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if phase == "seed" {
            eval(app, id, &format!("localStorage.marker='{id}'; document.cookie='marker={id}; max-age=3600; path=/';")).await?;
        }
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let shell = app.get_webview("deck").ok_or("missing shell")?;
    let headers = webkit::call_async(
        &shell,
        "return document.querySelector('#panes').children.length",
        Duration::from_secs(5),
    )
    .await?;
    if headers != count.to_string() {
        return Err(format!("expected {count} visible headers, found {headers}"));
    }
    for account in &accounts {
        let id = account.id;
        let result = eval(
            app,
            id,
            "return [document.title, localStorage.marker, document.cookie, window.ticks > 0]",
        )
        .await?;
        if result != serde_json::json!(["Deck fixture", id, format!("marker={id}"), true]) {
            return Err(format!("profile {id}: {result}"));
        }
        let pane = deck::view(app)
            .ok_or("missing deck")?
            .panes
            .into_iter()
            .find(|p| p.id == id)
            .unwrap();
        let rect = pane.rect.ok_or("invisible pane")?;
        let size = eval(app, id, "return [innerWidth, innerHeight]").await?;
        let fits =
            |i: usize, expected: f64| size[i].as_f64().is_some_and(|n| (n - expected).abs() <= 2.);
        if !fits(0, rect.w) || !fits(1, rect.h - deck::HEADER) {
            return Err(format!("pane {id}: {size}, expected {rect:?}"));
        }
    }
    let first = accounts[0].id;
    let last = accounts.last().unwrap().id;
    match phase {
        "seed" => main_thread(app, move |app| accounts::swap(app, first, last)).await?,
        "layouts" => switch_layouts(app).await?,
        "restore" => {
            main_thread(app, move |app| {
                accounts::remove(app, first, false);
                accounts::restore(app, first);
            })
            .await?;
            for _ in 0..100 {
                if eval(app, first, "return localStorage.marker").await.ok()
                    == Some(first.to_string().into())
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            if eval(app, first, "return document.cookie").await? != format!("marker={first}") {
                return Err("restore lost cookie".into());
            }
            main_thread(app, move |app| accounts::remove(app, first, true)).await?;
        }
        "purge" => {
            if std::fs::read_dir(deck::data_dir(app).join("profiles"))
                .map_err(|e| e.to_string())?
                .count()
                != 3
            {
                return Err("deleted profile still present".into());
            }
        }
        _ => return Err("unknown phase".into()),
    }
    println!("[selftest] {phase} OK ({count} profiles)");
    Ok(())
}

/// Auto hunt against the real accounts (DECK_DATA_DIR = the app's data dir): only computes the first turned-on account's
/// decision, never switches hunts or changes anything. The result goes to `selftest-autohuntlive.txt`.
async fn auto_hunt_live(app: &AppHandle) -> Result<(), String> {
    if !app.state::<Deck>().read(|c| c.hunt) {
        return Err("turn on \"Onde caçar\" (/hunt) first".into());
    }
    let id = app.state::<Deck>().accounts().into_iter().find(|a| !a.off).ok_or("no account turned on")?.id;
    for _ in 0..90 {
        let loaded = app.state::<Deck>().last_report(id).is_some_and(|r| {
            r["url"].as_str().is_some_and(|s| s.starts_with("https://pokeidle.io/")) && r["connected"] == true
        });
        if loaded {
            break;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    let view = app.get_webview(&accounts::label(&id)).ok_or("missing pane")?;
    let probe = webkit::call_async(&view, crate::automation::AUTOHUNT_PROBE_JS, Duration::from_secs(90)).await?;
    let value: serde_json::Value = serde_json::from_str(&probe).map_err(|e| e.to_string())?;
    let text = serde_json::to_string_pretty(&value).unwrap_or_default();
    let path = deck::data_dir(app).join("selftest-autohuntlive.txt");
    let _ = std::fs::write(&path, &text);
    println!("[selftest] autohuntlive → {}\n{text}", path.display());
    if value["decision"]["decision"].is_string() {
        Ok(())
    } else {
        Err(format!("no decision: {value}"))
    }
}

/// Auto prey against the real accounts (DECK_DATA_DIR = the app's data dir): only computes the first turned-on account's
/// Prey decision (cards, region ranking, next request), never rolls or picks. The result goes to `selftest-autopreylive.txt`.
async fn auto_prey_live(app: &AppHandle) -> Result<(), String> {
    if !app.state::<Deck>().read(|c| c.hunt) {
        return Err("turn on \"Onde caçar\" (/hunt) first".into());
    }
    let id = app.state::<Deck>().accounts().into_iter().find(|a| !a.off).ok_or("no account turned on")?.id;
    for _ in 0..90 {
        let loaded = app.state::<Deck>().last_report(id).is_some_and(|r| {
            r["url"].as_str().is_some_and(|s| s.starts_with("https://pokeidle.io/")) && r["connected"] == true
        });
        if loaded {
            break;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    let view = app.get_webview(&accounts::label(&id)).ok_or("missing pane")?;
    let probe = webkit::call_async(&view, crate::autoprey::AUTOPREY_PROBE_JS, Duration::from_secs(180)).await?;
    let value: serde_json::Value = serde_json::from_str(&probe).map_err(|e| e.to_string())?;
    let text = serde_json::to_string_pretty(&value).unwrap_or_default();
    let path = deck::data_dir(app).join("selftest-autopreylive.txt");
    let _ = std::fs::write(&path, &text);
    println!("[selftest] autopreylive → {}\n{text}", path.display());
    if value["decision"]["ready"] == true {
        Ok(())
    } else {
        Err(format!("no decision: {value}"))
    }
}

/// Troca de layout como a pessoa faz (grade, colunas, uma ampliada) e confere, a cada troca, que cada página
/// visível ficou do tamanho do seu lugar: página com o tamanho do layout anterior fica por cima das outras.
async fn switch_layouts(app: &AppHandle) -> Result<(), String> {
    let sequence = [
        "deck:layout:columns",
        "deck:focus:2",
        "deck:focus:1",
        "deck:layout:grid",
        "deck:focus:3",
        "deck:layout:columns",
        "deck:focus:4",
        "deck:layout:grid",
        "deck:zoom:set:0.8",
        "deck:layout:columns",
        "deck:focus:2",
        "deck:layout:grid",
        "deck:zoom:set:1",
    ];
    let mut failures = Vec::new();
    for round in 0..3 {
        for action in sequence {
            main_thread(app, move |app| crate::menus::dispatch(app, action)).await?;
            tokio::time::sleep(Duration::from_millis(700)).await;
            let view = deck::view(app).ok_or("missing deck")?;
            for pane in view.panes.iter().filter(|p| !p.off) {
                let Some(rect) = pane.rect else { continue };
                let size = eval(app, pane.id, "return [innerWidth, innerHeight]").await?;
                let css = |i: usize| size[i].as_f64().unwrap_or(0.0) * view.zoom;
                let (w, h) = (css(0), css(1));
                if (w - rect.w).abs() > 3.0 || (h - (rect.h - deck::HEADER)).abs() > 3.0 {
                    failures.push(format!(
                        "round {round} after {action}: pane {} is {w:.0}x{h:.0}, expected {:.0}x{:.0}",
                        pane.name, rect.w, rect.h - deck::HEADER
                    ));
                }
            }
        }
    }
    if !failures.is_empty() {
        return Err(format!("{} stale sizes:\n{}", failures.len(), failures.join("\n")));
    }
    auto_hunt_panel(app).await
}

/// O painel do auto hunt abre pelo menu da conta, lê a própria conta e grava o objetivo clicado.
async fn auto_hunt_panel(app: &AppHandle) -> Result<(), String> {
    let id = app.state::<Deck>().accounts().first().ok_or("no accounts")?.id;
    main_thread(app, move |app| crate::menus::dispatch(app, &format!("acc:autohuntpanel:{id}"))).await?;
    let label = format!("autohunt-{}", id.simple());
    let mut title = String::new();
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let Some(view) = app.get_webview(&label) else { continue };
        title = webkit::call_async(&view, "return document.title", Duration::from_secs(5)).await.unwrap_or_default();
        if title.contains("Auto hunt ·") {
            break;
        }
    }
    if !title.contains("Auto hunt ·") {
        return Err(format!("auto hunt panel did not load its account (title {title:?})"));
    }
    let view = app.get_webview(&label).ok_or("auto hunt panel closed")?;
    webkit::call_async(&view, "document.querySelector('[data-goal=gold]').click(); return true", Duration::from_secs(5)).await?;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let goal = app.state::<Deck>().read(|c| c.accounts.iter().find(|a| a.id == id).map(|a| a.auto_hunt.goal.clone()));
    if goal.as_deref() != Some("gold") {
        return Err(format!("clicking Ouro/h did not save the goal ({goal:?})"));
    }
    auto_hunt_timer(app, id, &view).await?;
    let _ = view.window().close();
    println!("[selftest] auto hunt panel OK");
    auto_prey_panel(app).await
}

/// O painel do auto prey abre pelo menu da conta, lê a própria conta e grava o modo das regiões clicado.
async fn auto_prey_panel(app: &AppHandle) -> Result<(), String> {
    let id = app.state::<Deck>().accounts().first().ok_or("no accounts")?.id;
    main_thread(app, move |app| crate::menus::dispatch(app, &format!("acc:autopreypanel:{id}"))).await?;
    let label = format!("autoprey-{}", id.simple());
    let mut title = String::new();
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let Some(view) = app.get_webview(&label) else { continue };
        title = webkit::call_async(&view, "return document.title", Duration::from_secs(5)).await.unwrap_or_default();
        if title.contains("Auto prey ·") {
            break;
        }
    }
    if !title.contains("Auto prey ·") {
        return Err(format!("auto prey panel did not load its account (title {title:?})"));
    }
    let view = app.get_webview(&label).ok_or("auto prey panel closed")?;
    webkit::call_async(&view, "document.querySelector('[data-mode=keep]').click(); return true", Duration::from_secs(5)).await?;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let saved = app.state::<Deck>().read(|c| c.accounts.iter().find(|a| a.id == id).map(|a| a.auto_prey.clone()));
    match saved {
        Some(c) if c.region_mode == "keep" && c.simulate && !c.on => {}
        other => return Err(format!("clicking \"As do jogo\" did not save the region mode ({other:?})")),
    }
    let _ = view.window().close();
    println!("[selftest] auto prey panel OK");
    sniper_panel(app).await
}

/// O timer do painel: marca e cancela pelos botões e, na hora, liga o auto hunt e o painel aberto mostra ligado.
async fn auto_hunt_timer(app: &AppHandle, id: Uuid, view: &tauri::Webview) -> Result<(), String> {
    let saved = || app.state::<Deck>().read(|c| c.accounts.iter().find(|a| a.id == id).map(|a| a.auto_hunt.clone())).unwrap_or_default();
    let run = async |script: &str| {
        let result = webkit::call_async(view, script, Duration::from_secs(5)).await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        result
    };
    const START: &str = "document.querySelector('#timer-hours').value = '1'; document.querySelector('#timer-minutes').value = '30'; \
        document.querySelector('#timer-start').click(); return document.querySelector('#timer-text').textContent";
    let before = deck::now_ms();
    let text = run(START).await?;
    let wait = saved().turn_on_at.unwrap_or(0).saturating_sub(before);
    if !(90 * 60_000..90 * 60_000 + 10_000).contains(&wait) || !text.contains("faltam 1:30:00") {
        return Err(format!("the timer was not saved as clicked: {:?} ({text})", saved()));
    }
    run("document.querySelector('#timer-cancel').click(); return true").await?;
    if saved().turn_on_at.is_some() {
        return Err("Cancelar did not drop the timer".into());
    }
    run(START).await?;
    // Com a /hunt marcada como ligada, vencer o timer não baixa a extensão nem reabre as contas.
    let hunt = app.state::<Deck>().update(|c| {
        if let Some(account) = c.account_mut(id) {
            account.auto_hunt.turn_on_at = Some(deck::now_ms());
        }
        std::mem::replace(&mut c.hunt, true)
    });
    tokio::time::sleep(Duration::from_secs(3)).await;
    app.state::<Deck>().update(|c| c.hunt = hunt);
    let panel = run("return [document.querySelector('#on').getAttribute('aria-checked'), document.querySelector('#timer').hidden]").await?;
    let config = saved();
    if !config.on || config.turn_on_at.is_some() || config.goal != "gold" || panel.replace(' ', "") != r#"["true",true]"# {
        return Err(format!("the timer did not turn auto hunt on: {config:?}, panel {panel}"));
    }
    println!("[selftest] auto hunt timer OK");
    Ok(())
}

/// A janela do sniper abre pela barra, cria uma regra pela interface e liga o sniper (em simulação).
async fn sniper_panel(app: &AppHandle) -> Result<(), String> {
    main_thread(app, |app| crate::menus::dispatch(app, "deck:sniper")).await?;
    let mut ready = false;
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let Some(view) = app.get_webview("sniper") else { continue };
        let options = webkit::call_async(&view, "return document.querySelectorAll('#account option').length", Duration::from_secs(5))
            .await
            .unwrap_or_default();
        if options.parse::<usize>().unwrap_or(0) > 0 {
            ready = true;
            break;
        }
    }
    if !ready {
        return Err("sniper window did not load the accounts".into());
    }
    let view = app.get_webview("sniper").ok_or("sniper window closed")?;
    webkit::call_async(
        &view,
        "document.querySelector('#search').value = '#50'; document.querySelector('#max-gold').value = '1.000'; \
         document.querySelector('#add').click(); document.querySelector('#on').click(); return true",
        Duration::from_secs(5),
    )
    .await?;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let sniper = app.state::<Deck>().read(|c| c.sniper.clone());
    let rule = sniper.rules.first().ok_or("the rule was not saved")?;
    if !(sniper.on && sniper.simulate && rule.kind == "item" && rule.item_id == 50 && rule.max_gold == Some(1000) && rule.account.is_some()) {
        return Err(format!("sniper config not saved as clicked: {sniper:?}"));
    }
    let _ = view.window().close();
    println!("[selftest] sniper window OK");
    Ok(())
}

/// ULTRA against the real accounts: repeats on the first turned-on account what `automation::set_ultra` does (open
/// the game's settings, click the ULTRA switch) and records every step, so a broken step shows up. Leaves ULTRA on.
async fn ultra_live(app: &AppHandle) -> Result<(), String> {
    let id = app.state::<Deck>().accounts().into_iter().find(|a| !a.off).ok_or("no account turned on")?.id;
    for _ in 0..90 {
        let loaded = app.state::<Deck>().last_report(id).is_some_and(|r| r["connected"] == true);
        if loaded {
            break;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    tokio::time::sleep(Duration::from_secs(5)).await;
    let view = app.get_webview(&accounts::label(&id)).ok_or("missing pane")?;
    let probe = r#"const errors = [];
const onError = (e) => errors.push(String((e && (e.message || (e.reason && e.reason.message))) || e));
addEventListener('error', onError);
addEventListener('unhandledrejection', onError);
const r = {};
const app = document.querySelector('#app');
r.app = !!app;
r.appHidden = app ? app.classList.contains('hidden') : null;
r.before = document.documentElement.classList.contains('modo-ultra');
r.storageBefore = localStorage.getItem('cfg-ultra');
r.btnConfig = !!document.querySelector('#btn-config');
try { document.querySelector('#btn-config')?.click(); } catch (e) { errors.push('btn-config: ' + e); }
r.cfgUltraAfterOpen = !!document.querySelector('#cfg-ultra');
try { document.querySelector('#cfg-ultra')?.click(); } catch (e) { errors.push('cfg-ultra: ' + e); }
await new Promise((res) => setTimeout(res, 1500));
r.after = document.documentElement.classList.contains('modo-ultra');
r.storageAfter = localStorage.getItem('cfg-ultra');
r.ultraBox = !!document.querySelector('#ultra-sair');
r.openModal = [...document.querySelectorAll('[id^=modal], .modal')].filter((m) => !m.classList.contains('hidden')).map((m) => m.id || m.className).slice(0, 5);
r.errors = errors;
r.huntErros = window.__huntErros || null;
return r;"#;
    let value = webkit::call_async(&view, probe, Duration::from_secs(30)).await?;
    let path = deck::data_dir(app).join("selftest-ultralive.txt");
    let _ = std::fs::write(&path, &value);
    println!("[selftest] ultralive → {}\n{value}", path.display());
    Ok(())
}
