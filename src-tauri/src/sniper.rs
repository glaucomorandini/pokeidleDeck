//! O sniper do Mercado da Comunidade. O deck guarda as regras (no deck.json), escolhe a conta que consulta o Mercado
//! (uma só para todas), confere cada ordem que ela manda contra a regra (teto, moeda e alvo: a página não compra nada
//! fora das regras) e passa a ordem à conta compradora da regra. Em simulação, só registra o que compraria.
//!
//! A página de cada conta roda o `scripts/sniper.js`: a consultora pergunta ao Mercado e casa os anúncios; a compradora
//! confere o saldo e manda um único pedido dentro da janela do sorteio do jogo.

use crate::{
    accounts,
    config::{SniperConfig, SniperRule},
    deck::{self, Deck},
    webkit,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, Webview, WebviewUrl, WebviewWindowBuilder};
use uuid::Uuid;

pub const SNIPER_JS: &str = include_str!("../scripts/sniper.js");
const WINDOW: &str = "sniper";
const LOG_MAX: usize = 200;
const LOG_FILE_MAX: u64 = 2 * 1024 * 1024;
const EVAL_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Default)]
pub struct Sniper {
    log: Mutex<VecDeque<Value>>,
    /// Anúncio → (regra, quantidade): o que já foi passado a uma compradora e ainda não deu resultado.
    reserved: Mutex<HashMap<String, (Uuid, u32)>>,
    catalog: Mutex<Option<Value>>,
    /// A consultora da última vez que a configuração foi mandada às páginas.
    scanner: Mutex<Option<Uuid>>,
    /// Uma linha por vez no `sniper-log.jsonl` (as páginas mandam eventos ao mesmo tempo).
    file: Mutex<()>,
}

fn connected(app: &AppHandle, id: Uuid) -> bool {
    app.state::<Deck>().last_report(id).is_some_and(|r| r["connected"] == true)
}

/// A conta que consulta: a escolhida, se estiver ligada e no jogo; senão a 1ª conta ligada e no jogo.
pub fn scanner(app: &AppHandle) -> Option<Uuid> {
    let (chosen, accounts) = app.state::<Deck>().read(|c| (c.sniper.scanner, c.accounts.clone()));
    let on: Vec<_> = accounts.iter().filter(|a| !a.off).collect();
    if let Some(id) = chosen {
        if on.iter().any(|a| a.id == id) && connected(app, id) {
            return Some(id);
        }
    }
    on.iter().find(|a| connected(app, a.id)).or(on.first()).map(|a| a.id)
}

fn account_name(app: &AppHandle, id: Uuid) -> String {
    app.state::<Deck>()
        .read(|c| c.accounts.iter().find(|a| a.id == id).map(|a| a.name.clone()))
        .unwrap_or_else(|| "?".into())
}

/// Os nicks das contas do deck: anúncio de uma delas nunca vira ordem.
fn own_nicks(app: &AppHandle) -> Vec<String> {
    let deck = app.state::<Deck>();
    deck.accounts()
        .iter()
        .filter_map(|a| deck.last_report(a.id).and_then(|r| r["nick"].as_str().map(String::from)))
        .collect()
}

fn page_config(app: &AppHandle, id: Uuid, scanner: Option<Uuid>) -> Value {
    let config = app.state::<Deck>().read(|c| c.sniper.clone());
    let is_scanner = scanner == Some(id);
    // Só a consultora recebe as regras, e só as que ainda compram.
    let rules: Vec<&SniperRule> = if is_scanner {
        config.rules.iter().filter(|r| r.on && !r.done() && r.account.is_some()).collect()
    } else {
        Vec::new()
    };
    json!({
        "on": config.on,
        "scanner": is_scanner,
        "intervalSecs": config.interval_secs,
        "floorGold": config.floor_gold,
        "floorGems": config.floor_gems,
        "ownNicks": own_nicks(app),
        "rules": rules,
    })
}

async fn push_to(app: &AppHandle, id: Uuid, scanner: Option<Uuid>) {
    let Some(view) = app.get_webview(&accounts::label(&id)) else { return };
    if !view.url().is_ok_and(|u| u.host_str() == Some("pokeidle.io")) {
        return;
    }
    let json = page_config(app, id, scanner);
    let script = format!("return window.__deckSniper ? window.__deckSniper.configure({json}) : false;");
    let _ = webkit::call_async(&view, &script, EVAL_TIMEOUT).await;
}

/// Manda a configuração a uma conta (a página que carregou, ou que perdeu a configuração).
pub async fn push_one(app: &AppHandle, id: Uuid) {
    let scanner = scanner(app);
    push_to(app, id, scanner).await;
}

/// Manda a configuração a todas as contas (regras mudaram, a consultora mudou, uma compra completou uma regra).
pub fn push_all(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let scanner = scanner(&app);
        *app.state::<Sniper>().scanner.lock().unwrap() = scanner;
        for account in app.state::<Deck>().accounts().into_iter().filter(|a| !a.off) {
            push_to(&app, account.id, scanner).await;
        }
    });
}

/// O relatório de uma conta chegou: a página sem configuração recebe de novo, e a troca de consultora (a escolhida
/// caiu, ou voltou) chega a todas.
pub fn on_report(app: &AppHandle, id: Uuid, report: &Value) {
    if report["sniper"]["configured"] == false {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { push_one(&app, id).await });
    }
    let now = scanner(app);
    if *app.state::<Sniper>().scanner.lock().unwrap() != now {
        push_all(app);
    }
    if id == now.unwrap_or_default() && app.get_webview_window(WINDOW).is_some() {
        let _ = app.emit_to(WINDOW, "sniper-scan", &report["sniper"]);
    }
}

/// Cada linha do registro também vai para o `sniper-log.jsonl` da pasta de dados (o painel só guarda a sessão).
/// Passado de 2 MB, o arquivo vira `sniper-log.old.jsonl` e começa de novo.
fn persist(app: &AppHandle, entry: &Value) {
    use std::io::Write;
    let line = format!("{entry}\n");
    let sniper = app.state::<Sniper>();
    let _guard = sniper.file.lock().unwrap();
    let dir = deck::data_dir(app);
    let path = dir.join("sniper-log.jsonl");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > LOG_FILE_MAX) {
        let _ = std::fs::rename(&path, dir.join("sniper-log.old.jsonl"));
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = file.write_all(line.as_bytes());
    }
}

fn log(app: &AppHandle, mut entry: Value) {
    entry["at"] = json!(deck::now_ms());
    persist(app, &entry);
    {
        let sniper = app.state::<Sniper>();
        let mut log = sniper.log.lock().unwrap();
        log.push_back(entry.clone());
        while log.len() > LOG_MAX {
            log.pop_front();
        }
    }
    let _ = app.emit_to(WINDOW, "sniper-log", &entry);
}

fn release(app: &AppHandle, offer: &str) {
    app.state::<Sniper>().reserved.lock().unwrap().remove(offer);
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Order {
    offer_id: String,
    rule_id: Uuid,
    #[serde(default)]
    name: String,
    #[serde(default)]
    item_id: Option<i64>,
    #[serde(default)]
    species_id: Option<i64>,
    #[serde(default)]
    shiny: bool,
    #[serde(default)]
    potencia: Option<i64>,
    #[serde(default)]
    level: Option<i64>,
    qty: u32,
    price: f64,
    currency: String,
    #[serde(default)]
    seller: String,
    #[serde(default)]
    buyable_at: f64,
}

/// A ordem casa mesmo com a regra? A página já conferiu; o deck confere de novo antes de passar dinheiro adiante.
fn order_fits(rule: &SniperRule, order: &Order) -> bool {
    let cap = match order.currency.as_str() {
        "gold" => rule.max_gold,
        "orb" => rule.max_gems,
        _ => None,
    };
    let price_ok = cap.is_some_and(|c| order.price > 0.0 && order.price <= c as f64);
    let target_ok = if rule.kind == "item" {
        order.item_id == Some(rule.item_id)
    } else {
        rule.species_id.is_none_or(|s| order.species_id == Some(s))
            && (!rule.shiny || order.shiny)
            && (!rule.p5 || order.potencia == Some(5))
            && order.level.unwrap_or(0) >= i64::from(rule.min_level)
    };
    rule.on && !rule.done() && price_ok && target_ok
}

/// Uma ordem da consultora: confere, reserva a quantidade e passa à conta compradora da regra.
#[tauri::command]
pub async fn sniper_order(app: AppHandle, webview: Webview, order: Order) {
    let Some(source) = accounts::id_from_label(webview.label()) else { return };
    if scanner(&app) != Some(source) {
        return;
    }
    let config = app.state::<Deck>().read(|c| c.sniper.clone());
    if !config.on {
        return;
    }
    let Some(rule) = config.rules.iter().find(|r| r.id == order.rule_id).cloned() else { return };
    let base = json!({
        "offerId": order.offer_id, "ruleId": rule.id, "name": order.name, "qty": order.qty, "price": order.price,
        "currency": order.currency, "seller": order.seller, "buyableAt": order.buyable_at,
    });
    if !order_fits(&rule, &order) {
        log(&app, json!({ "kind": "ignored", "detail": "a ordem não confere com a regra", "order": base }));
        return;
    }
    let buyer = rule.account.filter(|id| app.state::<Deck>().accounts().iter().any(|a| a.id == *id && !a.off));
    let Some(buyer) = buyer else {
        log(&app, json!({ "kind": "refused", "detail": "a conta da regra está desligada ou não existe", "order": base }));
        return;
    };
    let reserved: u32 = app
        .state::<Sniper>()
        .reserved
        .lock()
        .unwrap()
        .values()
        .filter(|(r, _)| *r == rule.id)
        .map(|(_, q)| *q)
        .sum();
    let remaining = if rule.qty == 0 { u32::MAX } else { rule.qty.saturating_sub(rule.bought).saturating_sub(reserved) };
    if remaining == 0 {
        return;
    }
    let qty = order.qty.clamp(1, remaining);
    let mut entry = base.clone();
    entry["qty"] = json!(qty);
    let name = account_name(&app, buyer);
    if config.simulate {
        log(&app, json!({ "kind": "simulated", "account": buyer, "accountName": name, "order": entry }));
        return;
    }
    app.state::<Sniper>().reserved.lock().unwrap().insert(order.offer_id.clone(), (rule.id, qty));
    log(&app, json!({ "kind": "ordered", "account": buyer, "accountName": name, "order": entry }));
    let Some(view) = app.get_webview(&accounts::label(&buyer)) else {
        release(&app, &order.offer_id);
        return;
    };
    let script = format!("return window.__deckSniper ? window.__deckSniper.buy({entry}) : 'missing';");
    let result = webkit::call_async(&view, &script, EVAL_TIMEOUT).await;
    // A recusa por saldo ou pela verificação em duas etapas chega também como evento; as outras ficam só aqui.
    match result.as_deref() {
        Ok("\"scheduled\"") | Ok("\"balance\"") | Ok("\"tfa\"") => {}
        other => {
            release(&app, &order.offer_id);
            log(&app, json!({ "kind": "refused", "account": buyer, "accountName": name, "detail": format!("a conta compradora não aceitou a ordem ({other:?})"), "order": entry }));
        }
    }
}

/// Um resultado da compradora: agendada, comprada, recusada ou sem resposta.
#[tauri::command]
pub fn sniper_event(app: AppHandle, webview: Webview, event: Value) {
    let Some(source) = accounts::id_from_label(webview.label()) else { return };
    let kind = event["kind"].as_str().unwrap_or_default().to_owned();
    let offer = event["offerId"].as_str().unwrap_or_default().to_owned();
    let name = account_name(&app, source);
    // O que o jogo respondeu logo depois de uma compra, cru: só no arquivo, para conferir o protocolo.
    if kind == "trace" {
        persist(&app, &json!({ "at": deck::now_ms(), "kind": kind, "account": source, "accountName": name, "event": event }));
        return;
    }
    log(&app, json!({ "kind": kind, "account": source, "accountName": name, "detail": event["detail"], "order": event }));
    match kind.as_str() {
        "bought" => {
            let qty = event["qty"].as_u64().unwrap_or(1) as u32;
            let rule_id = event["ruleId"].as_str().and_then(|s| Uuid::parse_str(s).ok());
            let counted = app.state::<Deck>().update(|c| {
                c.sniper.rules.iter_mut().find(|r| Some(r.id) == rule_id).map(|rule| rule.bought = rule.bought.saturating_add(qty)).is_some()
            });
            if !counted {
                log(&app, json!({ "kind": "ignored", "account": source, "accountName": name, "detail": "comprou, mas a regra da ordem não existe mais: não contou", "order": event }));
            }
            release(&app, &offer);
            push_all(&app);
            emit_state(&app);
            deck::refresh_later(&app);
        }
        "refused" | "noanswer" => release(&app, &offer),
        _ => {}
    }
}

/// Os nomes dos itens e das espécies do jogo, que a consultora manda uma vez, para a busca do painel.
#[tauri::command]
pub fn sniper_catalog(app: AppHandle, catalog: Value) {
    *app.state::<Sniper>().catalog.lock().unwrap() = Some(catalog.clone());
    let _ = app.emit_to(WINDOW, "sniper-catalog", &catalog);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SniperInfo {
    config: SniperConfig,
    accounts: Vec<Value>,
    scanner: Option<Uuid>,
    scan: Value,
    catalog: Option<Value>,
    log: Vec<Value>,
}

fn info(app: &AppHandle) -> SniperInfo {
    let deck = app.state::<Deck>();
    let scanner = scanner(app);
    let accounts = deck
        .accounts()
        .iter()
        .map(|a| {
            let report = deck.last_report(a.id);
            json!({
                "id": a.id, "name": a.name, "off": a.off, "connected": connected(app, a.id),
                "nick": report.as_ref().and_then(|r| r["nick"].as_str().map(String::from)),
                "gold": report.as_ref().and_then(|r| r["gold"].as_f64()),
            })
        })
        .collect();
    let sniper = app.state::<Sniper>();
    SniperInfo {
        config: deck.read(|c| c.sniper.clone()),
        accounts,
        scanner,
        scan: scanner.and_then(|id| deck.last_report(id)).map(|r| r["sniper"].clone()).unwrap_or_default(),
        catalog: sniper.catalog.lock().unwrap().clone(),
        log: sniper.log.lock().unwrap().iter().cloned().collect(),
    }
}

fn emit_state(app: &AppHandle) {
    let _ = app.emit_to(WINDOW, "sniper-state", info(app));
}

#[tauri::command]
pub fn sniper_get(app: AppHandle) -> SniperInfo {
    info(&app)
}

/// Vale na hora: grava, manda às páginas e o botão da barra muda. O "comprados" de cada regra fica o do deck (as
/// compras que chegaram enquanto a janela mexia não se perdem).
#[tauri::command]
pub fn sniper_set(app: AppHandle, config: SniperConfig) {
    let mut config = config.normalized();
    app.state::<Deck>().update(|c| {
        for rule in &mut config.rules {
            rule.bought = c.sniper.rules.iter().find(|r| r.id == rule.id).map_or(0, |r| r.bought);
        }
        c.sniper = config;
    });
    push_all(&app);
    emit_state(&app);
    deck::refresh_later(&app);
}

/// O botão "Sniper" da barra: abre a janela (aberta de novo, só vem para a frente).
pub fn open(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        let _ = window.set_focus();
        return;
    }
    deck::off_main(app, |app| {
        let result = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("sniper.html".into()))
            .title("Sniper do Mercado")
            .inner_size(1100.0, 820.0)
            .min_inner_size(760.0, 520.0)
            .center()
            .build();
        if let Err(err) = result {
            eprintln!("[deck] não abriu o sniper: {err}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn order(extra: Value) -> Order {
        let mut base = json!({ "offerId": "7", "ruleId": Uuid::nil(), "qty": 1, "price": 900.0, "currency": "gold" });
        for (k, v) in extra.as_object().unwrap() {
            base[k] = v.clone();
        }
        serde_json::from_value(base).unwrap()
    }

    #[test]
    fn orders_are_checked_against_the_rule_again() {
        let item = SniperRule { kind: "item".into(), item_id: 50, max_gold: Some(1000), ..SniperRule::default() };
        assert!(order_fits(&item, &order(json!({ "itemId": 50 }))));
        assert!(!order_fits(&item, &order(json!({ "itemId": 51 }))), "outro item");
        assert!(!order_fits(&item, &order(json!({ "itemId": 50, "price": 1001.0 }))), "acima do teto");
        assert!(!order_fits(&item, &order(json!({ "itemId": 50, "currency": "orb" }))), "sem teto em gemas");
        let shiny = SniperRule { kind: "pokemon".into(), shiny: true, p5: true, min_level: 10, max_gems: Some(5), ..SniperRule::default() };
        let ok = json!({ "currency": "orb", "price": 5.0, "shiny": true, "potencia": 5, "level": 10 });
        assert!(order_fits(&shiny, &order(ok.clone())));
        let mut not_shiny = ok.clone();
        not_shiny["shiny"] = json!(false);
        assert!(!order_fits(&shiny, &order(not_shiny)));
        let mut p4 = ok.clone();
        p4["potencia"] = json!(4);
        assert!(!order_fits(&shiny, &order(p4)));
        let done = SniperRule { qty: 1, bought: 1, ..item.clone() };
        assert!(!order_fits(&done, &order(json!({ "itemId": 50 }))), "regra completa");
        let off = SniperRule { on: false, ..item };
        assert!(!order_fits(&off, &order(json!({ "itemId": 50 }))), "regra desligada");
    }
}
