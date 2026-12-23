//! O que o deck faz dentro das páginas do jogo: ULTRA, menos animações, eco de cliques, recompra e auto hunt (o auto
//! prey fica em `autoprey.rs`).

use crate::{
    accounts,
    config::{AutoHuntConfig, RestockConfig},
    deck::{self, Deck},
    webkit,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::Write as _,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, Webview, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use uuid::Uuid;

pub const MOTION_JS: &str = include_str!("../scripts/motion.js");
pub const ECHO_JS: &str = include_str!("../scripts/echo.js");
const EVAL_TIMEOUT: Duration = Duration::from_secs(10);

// Modo ULTRA Economia do jogo ("ULTRA Battery Saver"): a escolha fica no localStorage ("cfg-ultra") e o
// jogo acende a classe "modo-ultra" no <html> quando entra com ela ligada. Liga pelo mesmo caminho do
// jogador (Configurações → interruptor do ULTRA) e desliga pelo "Voltar ao jogo" da caixa. Fora do jogo,
// ou com a conta ainda sem equipe, só fica a escolha: o próprio jogo liga ao entrar.
const SET_ULTRA_JS: &str = "const on = ON;\n\
    const ultra = () => document.documentElement.classList.contains('modo-ultra');\n\
    if (!on) { document.querySelector('#ultra-sair')?.click(); localStorage.setItem('cfg-ultra', '0'); return !ultra(); }\n\
    if (ultra()) return true;\n\
    const app = document.querySelector('#app');\n\
    if (!app || app.classList.contains('hidden') || localStorage.getItem('cfg-ultra') === '1') { localStorage.setItem('cfg-ultra', '1'); return true; }\n\
    document.querySelector('#btn-config')?.click(); document.querySelector('#cfg-ultra')?.click();\n\
    return ultra();";

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
/// "ligado" (na tela), "escolhido" (liga ao entrar no jogo), "normal" ou "fora" (fora do jogo).
pub const ULTRA_STATE_JS: &str = "return document.documentElement.classList.contains('modo-ultra') ? 'ligado'\n\
    : localStorage.getItem('cfg-ultra') === '1' ? 'escolhido'\n\
    : document.querySelector('#app:not(.hidden)') ? 'normal' : 'fora';";

/// Estado que não vai para o deck.json: o eco começa desligado a cada abertura, como no original.
#[derive(Default)]
pub struct Automation {
    echo: AtomicBool,
    /// A última linha do log do auto hunt já impressa, por conta.
    hunt_log: Mutex<HashMap<Uuid, String>>,
}

impl Automation {
    pub fn echo(&self) -> bool {
        self.echo.load(Ordering::Relaxed)
    }
}

fn game_webviews(app: &AppHandle) -> Vec<(Uuid, String, Webview)> {
    app.state::<Deck>()
        .accounts()
        .into_iter()
        .filter(|a| !a.off)
        .filter_map(|a| app.get_webview(&accounts::label(&a.id)).map(|w| (a.id, a.name, w)))
        .collect()
}

fn on_game(webview: &Webview) -> bool {
    webview.url().is_ok_and(|u| u.host_str() == Some("pokeidle.io"))
}

/// A página do jogo terminou de carregar (inclusive quando o próprio jogo recarrega numa versão nova):
/// ela começa sem nada do deck, então tudo volta.
pub fn on_game_loaded(app: &AppHandle, id: Uuid) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(webview) = app.get_webview(&accounts::label(&id)) else { return };
        let (ultra, in_ultra, reduce_motion, fps_limit) =
            app.state::<Deck>().read(|c| (c.ultra, c.in_ultra(id), c.reduce_motion, c.fps_limit));
        let _ = webkit::call_async(&webview, &motion_script(reduce_motion), EVAL_TIMEOUT).await;
        let _ = webkit::call_async(&webview, &fps_script(fps_limit), EVAL_TIMEOUT).await;
        // Com o ULTRA ligado no deck, a conta de fora também é conferida: o jogo guarda a escolha e entraria sozinho.
        if ultra {
            let script = SET_ULTRA_JS.replace("ON", if in_ultra { "true" } else { "false" });
            let _ = webkit::call_async(&webview, &script, EVAL_TIMEOUT).await;
        }
        push_restock(&app, id).await;
        push_auto_hunt(&app, id).await;
        crate::autoprey::push(&app, id).await;
        crate::sniper::push_one(&app, id).await;
    });
}

fn motion_script(reduce: bool) -> String {
    format!("return window.__deckMotion ? window.__deckMotion.set({reduce}) : null;")
}

pub fn set_reduce_motion(app: &AppHandle, reduce: bool) {
    app.state::<Deck>().update(|c| c.reduce_motion = reduce);
    deck::refresh(app);
    for (_, _, webview) in game_webviews(app) {
        tauri::async_runtime::spawn(async move {
            let _ = webkit::call_async(&webview, &motion_script(reduce), EVAL_TIMEOUT).await;
        });
    }
}

fn fps_script(fps: u32) -> String {
    format!("return window.__deckFps ? window.__deckFps.set({fps}) : null;")
}

/// O limite de quadros vale na hora em todas as contas (e nas que abrirem depois, pelo script da criação).
pub fn set_fps_limit(app: &AppHandle, fps: u32) {
    if !crate::config::FPS_LIMITS.contains(&fps) {
        return;
    }
    app.state::<Deck>().update(|c| c.fps_limit = fps);
    deck::refresh(app);
    for (_, _, webview) in game_webviews(app) {
        tauri::async_runtime::spawn(async move {
            let _ = webkit::call_async(&webview, &fps_script(fps), EVAL_TIMEOUT).await;
        });
    }
}

/// O ULTRA em todas as contas (as exceções saem).
pub fn set_ultra(app: &AppHandle, on: bool) {
    app.state::<Deck>().update(|c| c.set_ultra(on));
    deck::refresh(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        apply_ultra(&app, game_webviews(&app), on).await;
    });
}

/// Tira só esta conta do ULTRA (para mexer no jogo dela), ou põe de volta; as outras continuam como estão.
pub fn toggle_account_ultra(app: &AppHandle, id: Uuid) {
    let Some(on) = app.state::<Deck>().update(|c| c.toggle_account_ultra(id)) else { return };
    deck::refresh(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let pages = game_webviews(&app).into_iter().filter(|(account, _, _)| *account == id).collect();
        apply_ultra(&app, pages, on).await;
    });
}

async fn apply_ultra(app: &AppHandle, pages: Vec<(Uuid, String, Webview)>, on: bool) {
    let script = SET_ULTRA_JS.replace("ON", if on { "true" } else { "false" });
    let mut failed = Vec::new();
    for (_, name, webview) in pages {
        if !on_game(&webview) {
            continue;
        }
        let ok = webkit::call_async(&webview, &script, EVAL_TIMEOUT).await.as_deref() == Ok("true");
        if !ok {
            failed.push(name);
        }
    }
    if !failed.is_empty() {
        app.dialog()
            .message(format!(
                "Não consegui {} o ULTRA em: {}.\n\nO deck usa o interruptor do próprio jogo (Configurações → \
                 Desempenho → Modo ULTRA Economia): recarregue a conta e tente de novo, ou ligue por lá.",
                if on { "ligar" } else { "desligar" },
                failed.join(", ")
            ))
            .title("ULTRA")
            .kind(MessageDialogKind::Warning)
            .show(|_| {});
    }
}

pub fn set_echo(app: &AppHandle, on: bool) {
    app.state::<Automation>().echo.store(on, Ordering::Relaxed);
    deck::refresh(app);
}

/// Um aviso rápido no cabeçalho da conta (some sozinho).
pub fn note(app: &AppHandle, id: Uuid, text: String) {
    let _ = app.emit_to("deck", "note", serde_json::json!({ "id": id, "text": text }));
}

/// Um clique de verdade numa página; os campos são relidos um a um (a página não escolhe o script).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Click {
    pub path: String,
    pub tag: String,
    pub text: String,
    pub fx: f64,
    pub fy: f64,
    /// Numa caixa de marcar, o estado em que ela ficou: as outras contas vão para ele, sem inverter.
    #[serde(default)]
    pub checked: Option<bool>,
}

// O mesmo do original: acha o botão pelo caminho e pelo texto (ou o único com esse texto) e clica nele
// com a sequência de eventos de um mouse. Devolve false se a conta está numa tela sem esse botão.
// Caixa de marcar: acha só pelo caminho (o texto do rótulo muda com o idioma da conta) e só clica se
// ela está no estado contrário.
const REPLAY_JS: &str = "const m = CLICK;\n\
    const textOf = el => String(el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.value || '').trim().replace(/\\s+/g, ' ').slice(0, 80);\n\
    let el = null;\n\
    try { el = document.querySelector(m.path); } catch (e) { }\n\
    if (typeof m.checked === 'boolean') {\n\
      if (!(el instanceof HTMLInputElement) || (el.type !== 'checkbox' && el.type !== 'radio')) return false;\n\
      if (el.checked === m.checked) return true;\n\
    } else {\n\
      if (el && textOf(el) !== m.text) el = null;\n\
      if (!el && m.text) {\n\
        let same = [];\n\
        try { same = [...document.querySelectorAll(m.tag)].filter(c => textOf(c) === m.text); } catch (e) { }\n\
        if (same.length === 1) el = same[0];\n\
      }\n\
    }\n\
    if (!el) return false;\n\
    const r = el.getBoundingClientRect();\n\
    const base = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, clientX: r.left + r.width * m.fx, clientY: r.top + r.height * m.fy };\n\
    const pointer = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };\n\
    el.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));\n\
    el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));\n\
    el.dispatchEvent(new PointerEvent('pointerup', pointer));\n\
    el.dispatchEvent(new MouseEvent('mouseup', base));\n\
    el.click();\n\
    return true;";

/// Repete nas outras contas o clique feito numa; avisa no cabeçalho de quem não tem esse botão. Os
/// cliques repetidos não são "de verdade" (isTrusted falso), então não voltam em eco.
#[tauri::command]
pub async fn account_click(app: AppHandle, webview: Webview, click: Click) {
    if let Some(source) = accounts::id_from_label(webview.label()) {
        echo_from(&app, source, click).await;
    }
}

pub async fn echo_from(app: &AppHandle, source: Uuid, click: Click) {
    if !app.state::<Automation>().echo() {
        return;
    }
    let click = Click {
        path: click.path.chars().take(2000).collect(),
        tag: click.tag.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(40).collect(),
        text: click.text.chars().take(80).collect(),
        fx: click.fx.clamp(0.0, 1.0),
        fy: click.fy.clamp(0.0, 1.0),
        checked: click.checked,
    };
    let script = REPLAY_JS.replace("CLICK", &serde_json::to_string(&click).unwrap_or_default());
    let label = if click.text.is_empty() { "esse botão".to_owned() } else { format!("\"{}\"", click.text) };
    for (id, _, target) in game_webviews(app).into_iter().filter(|(id, _, _)| *id != source) {
        let app = app.clone();
        let script = script.clone();
        let label = label.clone();
        tauri::async_runtime::spawn(async move {
            if webkit::call_async(&target, &script, EVAL_TIMEOUT).await.as_deref() != Ok("true") {
                note(&app, id, format!("eco: {label} não está nesta tela"));
            }
        });
    }
}

// ---------- Recompra ----------

fn restock_label(id: Uuid) -> String {
    format!("restock-{}", id.simple())
}

pub fn restock_id_from_label(label: &str) -> Option<Uuid> {
    label.strip_prefix("restock-").and_then(|s| Uuid::parse_str(s).ok())
}

/// Manda a configuração da recompra para a página (o script dela já está lá desde o carregamento).
pub async fn push_restock(app: &AppHandle, id: Uuid) {
    let Some(webview) = app.get_webview(&accounts::label(&id)) else { return };
    if !on_game(&webview) {
        return;
    }
    let Some(config) = app
        .state::<Deck>()
        .read(|c| c.accounts.iter().find(|a| a.id == id).map(|a| a.restock.clone()))
    else {
        return;
    };
    let json = serde_json::to_string(&config).unwrap_or_default();
    let script = format!("return window.__deckRecompra ? window.__deckRecompra.configure({json}) : false;");
    let _ = webkit::call_async(&webview, &script, EVAL_TIMEOUT).await;
}

async fn push_restock_detail(app: &AppHandle, id: Uuid, on: bool) {
    let Some(webview) = app.get_webview(&accounts::label(&id)) else { return };
    let script = format!("return window.__deckRecompra ? window.__deckRecompra.detail({on}) : false;");
    let _ = webkit::call_async(&webview, &script, EVAL_TIMEOUT).await;
}

/// O relatório da página chegou: a recompra que perdeu a configuração (página nova sem o aviso de pronta)
/// recebe de novo, e a janela da recompra aberta vê o estoque.
pub fn on_report(app: &AppHandle, id: Uuid, report: &serde_json::Value) {
    if report["restock"]["configured"] == false {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { push_restock(&app, id).await });
    }
    if report["autoHunt"]["configured"] == false {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { push_auto_hunt(&app, id).await });
    }
    print_auto_hunt_log(app, id, report);
    crate::autoprey::on_report(app, id, report);
    crate::sniper::on_report(app, id, report);
    let label = restock_label(id);
    let open = app.get_webview_window(&label).is_some();
    // As listas de preços e estoque só vêm com a janela da recompra aberta: a página volta ao resumo leve quando
    // ela fecha (e recebe o aviso de novo se recarregar com a janela aberta).
    if report["restock"].is_object() && report["restock"]["detail"].as_bool() != Some(open) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { push_restock_detail(&app, id, open).await });
    }
    if open {
        let _ = app.emit_to(label.as_str(), "restock-status", &report["restock"]);
    }
    // O mesmo para o painel do auto hunt: o ranking e as tabelas só vêm com ele aberto.
    let label = auto_hunt_label(id);
    let open = app.get_webview_window(&label).is_some();
    if report["autoHunt"].is_object() && report["autoHunt"]["detail"].as_bool() != Some(open) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { push_auto_hunt_detail(&app, id, open).await });
    }
    if open {
        let _ = app.emit_to(label.as_str(), "autohunt-status", &report["autoHunt"]);
    }
}

/// O carrinho do cabeçalho: abre a recompra da conta (aberta de novo, só vem para a frente).
pub fn open_restock(app: &AppHandle, id: Uuid) {
    let label = restock_label(id);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.set_focus();
        return;
    }
    let Some(name) = app.state::<Deck>().accounts().into_iter().find(|a| a.id == id).map(|a| a.name) else {
        return;
    };
    // A página passa a mandar as listas de preços e estoque já, sem esperar o próximo relatório.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move { push_restock_detail(&handle, id, true).await });
    deck::off_main(app, move |app| {
        let result = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("restock.html".into()))
            .title(format!("Recompra · {name}"))
            .inner_size(600.0, 780.0)
            .min_inner_size(520.0, 400.0)
            .minimizable(false)
            .center()
            .build();
        if let Err(err) = result {
            eprintln!("[deck] não abriu a recompra de {name}: {err}");
        }
    });
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestockInfo {
    name: String,
    config: RestockConfig,
    status: serde_json::Value,
}

/// A janela pergunta pela própria conta (o rótulo dela diz qual).
#[tauri::command]
pub fn restock_get(app: AppHandle, window: tauri::WebviewWindow) -> Option<RestockInfo> {
    let id = restock_id_from_label(window.label())?;
    let account = app.state::<Deck>().accounts().into_iter().find(|a| a.id == id)?;
    let status = app.state::<Deck>().last_report(id).map(|r| r["restock"].clone()).unwrap_or_default();
    Some(RestockInfo { name: account.name, config: account.restock, status })
}

/// Vale na hora, sem botão de salvar: grava, manda para a página e o carrinho do cabeçalho muda.
#[tauri::command]
pub async fn restock_set(app: AppHandle, window: tauri::WebviewWindow, config: RestockConfig) -> Result<(), String> {
    let id = restock_id_from_label(window.label()).ok_or("janela sem conta")?;
    set_restock(&app, id, config).await;
    Ok(())
}

pub async fn set_restock(app: &AppHandle, id: Uuid, config: RestockConfig) {
    let config = config.normalized();
    app.state::<Deck>().update(|c| {
        if let Some(account) = c.account_mut(id) {
            account.restock = config;
        }
    });
    deck::refresh_later(app);
    push_restock(app, id).await;
}

// ---------- Auto hunt ----------

/// Para os autotestes `autohuntlive`: espera a /hunt ler a conta e devolve a decisão do auto hunt (o ranking,
/// a hunt atual e a melhor), sem mandar nada ao jogo.
#[allow(dead_code)]
pub const AUTOHUNT_PROBE_JS: &str = r#"const D = window.__deckAutoHunt, P = window.__pokeidleHunt || {};
if (!D) return { erro: 'a página não tem o __deckAutoHunt' };
if (!P.calculo) return { erro: 'a extensão /hunt não está na página (ligue "Onde caçar")' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60 && !P.calculo.pronto(); i++) await wait(1000);
let species = null;
if (P.on) P.on('welcome', (m) => {
  const count = {}, examples = [];
  for (const h of m.hunts || []) {
    const n = (h.especies || []).length;
    count[n] = (count[n] || 0) + 1;
    if (n > 1 && examples.length < 8) examples.push(h.slug + ': ' + h.especies.map((e) => (e.nome || e.pokeId) + ' (' + e.pontos + ')').join(', '));
  }
  species = { huntsPorNumeroDeEspecies: count, exemplos: examples };
});
const brief = (d) => d && { decision: d.decision, reason: d.reason, current: d.current && d.current.name, top: (d.top || []).slice(0, 3).map((h) => h.name + ' = ' + Math.round((h.value || 0) * 1000) / 1000) };
const run = async (override) => { try { return brief(await D.evaluate(override)); } catch (e) { return { erro: String((e && e.message) || e) }; } };
let decision;
try { decision = await D.evaluate(); } catch (e) { decision = { erro: String((e && e.message) || e) }; }
const goals = {
  xp: await run({ goal: 'xp' }),
  gold: await run({ goal: 'gold' }),
  shiny: await run({ goal: 'shiny' }),
  bestiaryNormalKills: await run({ goal: 'bestiary', bestiaryType: 'NORMAL', bestiaryFocus: 'kills' }),
  bestiaryNormalXp: await run({ goal: 'bestiary', bestiaryType: 'NORMAL', bestiaryFocus: 'xp' }),
  topCatchSpecies: await run({ goal: 'topCatch', topCatchFocus: 'species' }),
};
const eu = P.calculo.eu ? P.calculo.eu() : null;
return { decision, goals, species, huntSlug: (eu && eu.huntSlug) || null, noCentro: !!(eu && eu.noCentro), summary: D.summary(), huntErros: window.__huntErros || null };"#;

/// Manda a configuração do auto hunt para a página (o script dele já está lá desde o carregamento).
pub async fn push_auto_hunt(app: &AppHandle, id: Uuid) {
    let Some(webview) = app.get_webview(&accounts::label(&id)) else { return };
    if !on_game(&webview) {
        return;
    }
    let Some(config) = app
        .state::<Deck>()
        .read(|c| c.accounts.iter().find(|a| a.id == id).map(|a| a.auto_hunt.clone().normalized()))
    else {
        return;
    };
    let json = serde_json::to_string(&config).unwrap_or_default();
    let script = format!("return window.__deckAutoHunt ? window.__deckAutoHunt.configure({json}) : false;");
    let _ = webkit::call_async(&webview, &script, EVAL_TIMEOUT).await;
}

/// As linhas novas do log do auto hunt vão para o terminal (rodando o deck por ele, dá para ler a noite depois).
fn print_auto_hunt_log(app: &AppHandle, id: Uuid, report: &serde_json::Value) {
    let Some(lines) = report["autoHunt"]["log"].as_array() else { return };
    let Some(newest) = lines.last().and_then(|l| l.as_str()) else { return };
    let automation = app.state::<Automation>();
    let mut seen = automation.hunt_log.lock().unwrap();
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
        let _ = writeln!(err, "[autohunt] {}: {line}", name.as_deref().unwrap_or("?"));
    }
    seen.insert(id, newest.to_owned());
}

/// Liga ou desliga o auto hunt da conta. Ele usa o ranking da extensão /hunt: ligar com ela desligada liga
/// a /hunt junto (baixa se preciso e reabre as contas, que recebem a configuração ao carregar).
pub fn toggle_auto_hunt(app: &AppHandle, id: Uuid) {
    let Some(mut config) = app
        .state::<Deck>()
        .read(|c| c.accounts.iter().find(|a| a.id == id).map(|a| a.auto_hunt.clone()))
    else {
        return;
    };
    config.on = !config.on;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        set_auto_hunt(&app, id, config).await;
        show_auto_hunt_config(&app, id);
    });
}

/// Grava a configuração do auto hunt da conta e manda para a página; ligar com a /hunt desligada liga a /hunt.
pub async fn set_auto_hunt(app: &AppHandle, id: Uuid, config: AutoHuntConfig) {
    let config = config.normalized();
    let on = config.on;
    app.state::<Deck>().update(|c| {
        if let Some(account) = c.account_mut(id) {
            account.auto_hunt = config;
        }
    });
    deck::refresh_later(app);
    if on && !app.state::<Deck>().read(|c| c.hunt) {
        crate::hunt::set(app, true);
        return;
    }
    push_auto_hunt(app, id).await;
}

/// O timer do painel: liga o auto hunt das contas cuja hora chegou, com o painel aberto ou não. Olha o relógio a cada
/// segundo em vez de dormir até a hora marcada, que assim vale mesmo com o computador suspenso ou o deck fechado no
/// meio (liga ao voltar).
pub fn start_auto_hunt_timer(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let now = deck::now_ms();
            // O `update` grava o deck.json: só com algum timer vencido.
            if !app.state::<Deck>().read(|c| c.auto_hunt_due(now)) {
                continue;
            }
            let due = app.state::<Deck>().update(|c| c.turn_on_due_auto_hunts(now));
            deck::refresh_later(&app);
            // Ligar a /hunt reabre as contas, que recebem a configuração ao carregar: uma vez só para todas.
            let hunt_on = app.state::<Deck>().read(|c| c.hunt);
            if !hunt_on {
                crate::hunt::set(&app, true);
            }
            for id in due {
                show_auto_hunt_config(&app, id);
                if hunt_on {
                    push_auto_hunt(&app, id).await;
                }
            }
        }
    });
}

// ---------- Painel do auto hunt ----------

fn auto_hunt_label(id: Uuid) -> String {
    format!("autohunt-{}", id.simple())
}

pub fn auto_hunt_id_from_label(label: &str) -> Option<Uuid> {
    label.strip_prefix("autohunt-").and_then(|s| Uuid::parse_str(s).ok())
}

/// A configuração mudou por fora do painel (o timer, o menu da conta): o painel aberto passa a mostrar a nova, em vez
/// de gravar a antiga por cima na próxima mudança.
fn show_auto_hunt_config(app: &AppHandle, id: Uuid) {
    let Some(config) = app
        .state::<Deck>()
        .read(|c| c.accounts.iter().find(|a| a.id == id).map(|a| a.auto_hunt.clone()))
    else {
        return;
    };
    let _ = app.emit_to(auto_hunt_label(id).as_str(), "autohunt-config", &config);
}

async fn push_auto_hunt_detail(app: &AppHandle, id: Uuid, on: bool) {
    let Some(webview) = app.get_webview(&accounts::label(&id)) else { return };
    let script = format!("return window.__deckAutoHunt ? window.__deckAutoHunt.detail({on}) : false;");
    let _ = webkit::call_async(&webview, &script, EVAL_TIMEOUT).await;
}

/// O chip "Auto hunt" do cabeçalho: abre o painel da conta (aberto de novo, só vem para a frente).
pub fn open_auto_hunt(app: &AppHandle, id: Uuid) {
    let label = auto_hunt_label(id);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.set_focus();
        return;
    }
    let Some(name) = app.state::<Deck>().accounts().into_iter().find(|a| a.id == id).map(|a| a.name) else {
        return;
    };
    // A página passa a mandar o ranking e as tabelas já, sem esperar o próximo relatório.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move { push_auto_hunt_detail(&handle, id, true).await });
    deck::off_main(app, move |app| {
        let result = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("autohunt.html".into()))
            .title(format!("Auto hunt · {name}"))
            .inner_size(600.0, 820.0)
            .min_inner_size(520.0, 420.0)
            .minimizable(false)
            .center()
            .build();
        if let Err(err) = result {
            eprintln!("[deck] não abriu o auto hunt de {name}: {err}");
        }
    });
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoHuntInfo {
    name: String,
    config: AutoHuntConfig,
    status: serde_json::Value,
    /// A /hunt (Onde caçar) ligada: sem ela, o auto hunt não tem ranking.
    hunt_on: bool,
}

/// O painel pergunta pela própria conta (o rótulo dele diz qual).
#[tauri::command]
pub fn autohunt_get(app: AppHandle, window: tauri::WebviewWindow) -> Option<AutoHuntInfo> {
    let id = auto_hunt_id_from_label(window.label())?;
    let account = app.state::<Deck>().accounts().into_iter().find(|a| a.id == id)?;
    let status = app.state::<Deck>().last_report(id).map(|r| r["autoHunt"].clone()).unwrap_or_default();
    let hunt_on = app.state::<Deck>().read(|c| c.hunt);
    Some(AutoHuntInfo { name: account.name, config: account.auto_hunt, status, hunt_on })
}

/// Vale na hora, sem botão de salvar: grava, manda para a página e o chip do cabeçalho muda.
#[tauri::command]
pub async fn autohunt_set(app: AppHandle, window: tauri::WebviewWindow, config: AutoHuntConfig) -> Result<(), String> {
    let id = auto_hunt_id_from_label(window.label()).ok_or("janela sem conta")?;
    set_auto_hunt(&app, id, config).await;
    Ok(())
}
