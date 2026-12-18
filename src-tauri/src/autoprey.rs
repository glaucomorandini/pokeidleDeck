//! O auto prey de cada conta: o `autoprey.js` faz o Prey do dia (regiões, roletada grátis, a escolha que a /hunt aprova
//! e as roladas dentro dos limites do painel). Aqui ficam a configuração que vai para a página, o painel e o log.

use crate::{
    accounts,
    config::AutoPreyConfig,
    deck::{self, Deck},
    webkit,
};
use serde::Serialize;
use std::{collections::HashMap, io::Write as _, sync::Mutex, time::Duration};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use uuid::Uuid;

pub const AUTOPREY_JS: &str = include_str!("../scripts/autoprey.js");
const EVAL_TIMEOUT: Duration = Duration::from_secs(10);

/// A última linha do log já impressa, por conta.
#[derive(Default)]
pub struct AutoPrey {
    log: Mutex<HashMap<Uuid, String>>,
}

/// Para o autoteste `autopreylive`: espera a /hunt ler a conta e devolve a decisão do auto prey (as cartelas, o ranking
/// das regiões e o próximo pedido), sem mandar nada ao jogo.
#[allow(dead_code)]
pub const AUTOPREY_PROBE_JS: &str = r#"const D = window.__deckAutoPrey, P = window.__pokeidleHunt || {};
if (!D) return { erro: 'a página não tem o __deckAutoPrey' };
if (!P.calculo) return { erro: 'a extensão /hunt não está na página (ligue "Onde caçar")' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60 && !P.calculo.pronto(); i++) await wait(1000);
let decision;
try { decision = await D.evaluate(); } catch (e) { decision = { erro: String((e && e.message) || e) }; }
const eu = P.calculo.eu ? P.calculo.eu() : null;
return { decision, level: (eu && eu.level) || null, prey: (eu && eu.automation && eu.automation.prey) || null, summary: D.summary(), huntErros: window.__huntErros || null };"#;

fn label(id: Uuid) -> String {
    format!("autoprey-{}", id.simple())
}

pub fn id_from_label(label: &str) -> Option<Uuid> {
    label.strip_prefix("autoprey-").and_then(|s| Uuid::parse_str(s).ok())
}

fn config_of(app: &AppHandle, id: Uuid) -> Option<AutoPreyConfig> {
    app.state::<Deck>().read(|c| c.accounts.iter().find(|a| a.id == id).map(|a| a.auto_prey.clone()))
}

/// Manda a configuração para a página (o script já está lá desde o carregamento).
pub async fn push(app: &AppHandle, id: Uuid) {
    let Some(webview) = app.get_webview(&accounts::label(&id)) else { return };
    if !webview.url().is_ok_and(|u| u.host_str() == Some("pokeidle.io")) {
        return;
    }
    let Some(config) = config_of(app, id).map(AutoPreyConfig::normalized) else { return };
    let json = serde_json::to_string(&config).unwrap_or_default();
    let script = format!("return window.__deckAutoPrey ? window.__deckAutoPrey.configure({json}) : false;");
    let _ = webkit::call_async(&webview, &script, EVAL_TIMEOUT).await;
}

async fn push_detail(app: &AppHandle, id: Uuid, on: bool) {
    let Some(webview) = app.get_webview(&accounts::label(&id)) else { return };
    let script = format!("return window.__deckAutoPrey ? window.__deckAutoPrey.detail({on}) : false;");
    let _ = webkit::call_async(&webview, &script, EVAL_TIMEOUT).await;
}

/// O relatório da página: a configuração perdida (página nova) volta, o log vai para o terminal e o painel aberto vê as
/// cartelas.
pub fn on_report(app: &AppHandle, id: Uuid, report: &serde_json::Value) {
    let prey = &report["autoPrey"];
    if prey["configured"] == false {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { push(&app, id).await });
    }
    print_log(app, id, prey);
    let label = label(id);
    let open = app.get_webview_window(&label).is_some();
    // As cartelas inteiras e as regiões só vêm com o painel aberto.
    if prey.is_object() && prey["detail"].as_bool() != Some(open) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { push_detail(&app, id, open).await });
    }
    if open {
        let _ = app.emit_to(label.as_str(), "autoprey-status", prey);
    }
}

/// As linhas novas do log vão para o terminal, como as do auto hunt.
fn print_log(app: &AppHandle, id: Uuid, prey: &serde_json::Value) {
    let Some(lines) = prey["log"].as_array() else { return };
    let Some(newest) = lines.last().and_then(|l| l.as_str()) else { return };
    let state = app.state::<AutoPrey>();
    let mut seen = state.log.lock().unwrap();
    if seen.get(&id).map(String::as_str) == Some(newest) {
        return;
    }
    let start = seen
        .get(&id)
        .and_then(|last| lines.iter().rposition(|l| l.as_str() == Some(last.as_str())))
        .map_or(0, |i| i + 1);
    let name = app.state::<Deck>().read(|c| c.accounts.iter().find(|a| a.id == id).map(|a| a.name.clone()));
    // Sem `eprintln!`: ele entra em pânico se o terminal fechou, e o release aborta no pânico.
    let mut err = std::io::stderr().lock();
    for line in lines[start..].iter().filter_map(|l| l.as_str()) {
        let _ = writeln!(err, "[autoprey] {}: {line}", name.as_deref().unwrap_or("?"));
    }
    seen.insert(id, newest.to_owned());
}

/// Grava a configuração e manda para a página; ligar com a /hunt desligada liga a /hunt (as contas reabrem e recebem a
/// configuração ao carregar).
pub async fn set(app: &AppHandle, id: Uuid, config: AutoPreyConfig) {
    let config = config.normalized();
    let on = config.on;
    app.state::<Deck>().update(|c| {
        if let Some(account) = c.account_mut(id) {
            account.auto_prey = config;
        }
    });
    deck::refresh_later(app);
    if on && !app.state::<Deck>().read(|c| c.hunt) {
        crate::hunt::set(app, true);
        return;
    }
    push(app, id).await;
}

/// Liga ou desliga pelo menu da conta; o painel aberto passa a mostrar a configuração nova.
pub fn toggle(app: &AppHandle, id: Uuid) {
    let Some(mut config) = config_of(app, id) else { return };
    config.on = !config.on;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        set(&app, id, config).await;
        if let Some(config) = config_of(&app, id) {
            let _ = app.emit_to(label(id).as_str(), "autoprey-config", &config);
        }
    });
}

/// O chip "Auto prey" do cabeçalho: abre o painel da conta (aberto de novo, só vem para a frente).
pub fn open(app: &AppHandle, id: Uuid) {
    let label = label(id);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.set_focus();
        return;
    }
    let Some(name) = app.state::<Deck>().accounts().into_iter().find(|a| a.id == id).map(|a| a.name) else {
        return;
    };
    let handle = app.clone();
    tauri::async_runtime::spawn(async move { push_detail(&handle, id, true).await });
    deck::off_main(app, move |app| {
        let result = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("autoprey.html".into()))
            .title(format!("Auto prey · {name}"))
            .inner_size(640.0, 860.0)
            .min_inner_size(540.0, 420.0)
            .minimizable(false)
            .center()
            .build();
        if let Err(err) = result {
            eprintln!("[deck] não abriu o auto prey de {name}: {err}");
        }
    });
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoPreyInfo {
    name: String,
    config: AutoPreyConfig,
    status: serde_json::Value,
    /// A /hunt (Onde caçar) ligada: sem ela, o auto prey não sabe que opção vale.
    hunt_on: bool,
}

/// O painel pergunta pela própria conta (o rótulo dele diz qual).
#[tauri::command]
pub fn autoprey_get(app: AppHandle, window: tauri::WebviewWindow) -> Option<AutoPreyInfo> {
    let id = id_from_label(window.label())?;
    let account = app.state::<Deck>().accounts().into_iter().find(|a| a.id == id)?;
    let status = app.state::<Deck>().last_report(id).map(|r| r["autoPrey"].clone()).unwrap_or_default();
    let hunt_on = app.state::<Deck>().read(|c| c.hunt);
    Some(AutoPreyInfo { name: account.name, config: account.auto_prey, status, hunt_on })
}

/// Vale na hora, sem botão de salvar: grava, manda para a página e o chip do cabeçalho muda.
#[tauri::command]
pub async fn autoprey_set(app: AppHandle, window: tauri::WebviewWindow, config: AutoPreyConfig) -> Result<(), String> {
    let id = id_from_label(window.label()).ok_or("janela sem conta")?;
    set(&app, id, config).await;
    Ok(())
}
