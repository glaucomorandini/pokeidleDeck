//! Copiar para o ChatGPT: times, anúncios do Mercado e vendas da Tabela de preços em Markdown,
//! para a área de transferência.
//!
//! A página da conta (`scripts/export.js`) consulta a equipe PvP quando solicitada e monta o texto. O deck grava na área
//! de transferência e avisa na própria página. Não passa pela ponte do MCP: sem porta, sem token, sem nada fora da máquina.
//! A área de transferência é gravada aqui, e não na página, porque o clique no menu nativo não conta como gesto na página.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Webview, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_clipboard_manager::ClipboardExt;
use uuid::Uuid;

use crate::deck::{self, Deck};
use crate::webkit;

pub const EXPORT_JS: &str = include_str!("../scripts/export.js");
const WINDOW_PREFIX: &str = "market-export-";
const EVAL_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_PAGES: u32 = 20;
/// O maior inteiro que o JS guarda sem perder precisão.
const MAX_PRICE: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Market {
    Listings,
    Sales,
}

impl Market {
    fn window_label(self, id: Uuid) -> String {
        let prefix = if self == Self::Sales { "sales-" } else { "" };
        format!("{WINDOW_PREFIX}{prefix}{}", id.simple())
    }

    fn from_window(label: &str) -> Option<(Uuid, Self)> {
        let suffix = label.strip_prefix(WINDOW_PREFIX)?;
        let (id, source) = match suffix.strip_prefix("sales-") {
            Some(id) => (id, Self::Sales),
            None => (suffix, Self::Listings),
        };
        Some((Uuid::parse_str(id).ok()?, source))
    }
}

fn account_page(app: &AppHandle, id: Uuid) -> Result<Webview, String> {
    app.get_webview(&crate::accounts::label(&id)).ok_or_else(|| "a conta está desligada".to_owned())
}

/// Roda `script` na página da conta e devolve o valor. Sem o export.js (página aberta antes desta versão), pede recarregar.
async fn call(webview: &Webview, script: &str) -> Result<serde_json::Value, String> {
    let body = format!("if (!window.__deckExport) return {{ error: 'recarregue a página da conta' }};\n{script}");
    let json = webkit::call_async(webview, &body, EVAL_TIMEOUT).await?;
    serde_json::from_str(&json).map_err(|e| e.to_string())
}

/// O aviso do deck na página da conta.
async fn toast(webview: &Webview, message: &str) {
    let script = format!("window.__deckExport.toast({}); return true;", serde_json::Value::from(message));
    let _ = call(webview, &script).await;
}

fn write_clipboard(app: &AppHandle, text: &str) -> Result<(), String> {
    app.clipboard().write_text(text.to_owned()).map_err(|e| e.to_string())
}

pub enum Team {
    Active,
    Pvp,
}

/// Menu da conta: copia o time escolhido, sem janela.
pub fn copy_team(app: &AppHandle, id: Uuid, team: Team) {
    let (label, script) = match team {
        Team::Active => ("Time ativo", "return await window.__deckExport.team('active');"),
        Team::Pvp => ("Time PvP", "return await window.__deckExport.team('pvp');"),
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Ok(webview) = account_page(&app, id) else { return };
        let message = match call(&webview, script).await {
            Ok(value) => match (value["text"].as_str(), value["error"].as_str()) {
                (Some(text), None) if !text.is_empty() => match write_clipboard(&app, text) {
                    Ok(()) => format!("{label} copiado para o ChatGPT. {} Pokémon.", value["count"]),
                    Err(e) => format!("{label} não copiado. {e}"),
                },
                (_, Some(error)) => format!("{label} não copiado. {error}"),
                _ => format!("{label} não copiado. O jogo respondeu algo inesperado."),
            },
            Err(e) => format!("{label} não copiado. {e}"),
        };
        toast(&webview, &message).await;
    });
}

/// Menu da conta: a janela com os modos da cópia do Mercado.
pub fn open_market(app: &AppHandle, id: Uuid, source: Market) {
    let label = source.window_label(id);
    let title = if source == Market::Sales { "Tabela de preços" } else { "Mercado" };
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.set_focus();
        return;
    }
    let Some(name) = app.state::<Deck>().accounts().into_iter().find(|a| a.id == id).map(|a| a.name) else {
        return;
    };
    deck::off_main(app, move |app| {
        let result = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("market-export.html".into()))
            .title(format!("Copiar {title} · {name}"))
            .inner_size(460.0, 440.0)
            .min_inner_size(400.0, 320.0)
            .minimizable(false)
            .center()
            .build();
        if let Err(err) = result {
            eprintln!("[deck] não abriu a janela de cópia ({title}, {name}): {err}");
        }
    });
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketExportOptions {
    mode: String,
    pages: Option<u32>,
    max_price: Option<u64>,
}

/// Só valores conhecidos chegam à página.
fn validated(options: &MarketExportOptions) -> Result<serde_json::Value, String> {
    match options.mode.as_str() {
        "current" => Ok(serde_json::json!({ "mode": "current" })),
        "pages" => match options.pages {
            Some(pages) if (1..=MAX_PAGES).contains(&pages) => Ok(serde_json::json!({ "mode": "pages", "pages": pages })),
            _ => Err(format!("escolha de 1 a {MAX_PAGES} páginas")),
        },
        "price" => match options.max_price {
            Some(price) if (1..=MAX_PRICE).contains(&price) => Ok(serde_json::json!({ "mode": "price", "maxPrice": price })),
            _ => Err("escolha um preço maior que zero".to_owned()),
        },
        _ => Err("modo inválido".to_owned()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketExportInfo {
    name: String,
    sales: bool,
    page: serde_json::Value,
}

/// A janela pergunta pela própria conta (o rótulo dela diz qual).
fn window_account(app: &AppHandle, window: &WebviewWindow) -> Result<(Uuid, Webview, bool), String> {
    let (id, source) = Market::from_window(window.label()).ok_or("janela sem conta")?;
    Ok((id, account_page(app, id)?, source == Market::Sales))
}

#[tauri::command]
pub async fn market_export_info(app: AppHandle, window: WebviewWindow) -> Result<MarketExportInfo, String> {
    let (id, webview, sales) = window_account(&app, &window)?;
    let name = app.state::<Deck>().accounts().into_iter().find(|a| a.id == id).map(|a| a.name).unwrap_or_default();
    let page = call(&webview, &format!("return window.__deckExport.marketInfo({sales});")).await?;
    Ok(MarketExportInfo { name, sales, page })
}

#[tauri::command]
pub async fn market_export_start(
    app: AppHandle,
    window: WebviewWindow,
    options: MarketExportOptions,
) -> Result<serde_json::Value, String> {
    let options = validated(&options)?;
    let (_, webview, sales) = window_account(&app, &window)?;
    call(&webview, &format!("return window.__deckExport.marketStart({options}, {sales});")).await
}

/// Como vai a cópia. Pronta, o texto vai para a área de transferência aqui, uma vez só, e não volta para a janela.
#[tauri::command]
pub async fn market_export_status(app: AppHandle, window: WebviewWindow) -> Result<serde_json::Value, String> {
    let (_, webview, sales) = window_account(&app, &window)?;
    let mut status = call(&webview, &format!("return window.__deckExport.marketStatus(true, {sales});")).await?;
    let Some(text) = status.get("text").and_then(|t| t.as_str()).map(str::to_owned) else {
        return Ok(status);
    };
    status["text"] = serde_json::Value::Null;
    let message = match write_clipboard(&app, &text) {
        Ok(()) => {
            status["copied"] = true.into();
            if sales {
                let unit = if status["count"] == 1 { "venda" } else { "vendas" };
                format!("Tabela de preços copiada para o ChatGPT. {} {unit}.", status["count"])
            } else {
                format!("Mercado copiado para o ChatGPT: {} pokémon. É só colar.", status["count"])
            }
        }
        Err(e) => {
            status["copyError"] = e.clone().into();
            format!("Não deu para copiar o texto: {e}")
        }
    };
    toast(&webview, &message).await;
    Ok(status)
}

#[tauri::command]
pub async fn market_export_cancel(app: AppHandle, window: WebviewWindow) -> Result<serde_json::Value, String> {
    let (_, webview, sales) = window_account(&app, &window)?;
    call(&webview, &format!("return window.__deckExport.marketCancel({sales});")).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(mode: &str, pages: Option<u32>, max_price: Option<u64>) -> MarketExportOptions {
        MarketExportOptions { mode: mode.to_owned(), pages, max_price }
    }

    #[test]
    fn only_known_options_reach_the_page() {
        assert_eq!(validated(&options("current", Some(99), None)).unwrap(), serde_json::json!({ "mode": "current" }));
        assert_eq!(validated(&options("pages", Some(3), None)).unwrap(), serde_json::json!({ "mode": "pages", "pages": 3 }));
        assert_eq!(
            validated(&options("price", None, Some(50_000_000))).unwrap(),
            serde_json::json!({ "mode": "price", "maxPrice": 50_000_000u64 })
        );
        for bad in [
            options("pages", Some(0), None),
            options("pages", Some(21), None),
            options("pages", None, None),
            options("price", None, Some(0)),
            options("price", None, Some(MAX_PRICE + 1)),
            options("price", None, None),
            options("all", Some(1), Some(1)),
        ] {
            assert!(validated(&bad).is_err(), "{bad:?} must be refused");
        }
    }

    #[test]
    fn the_window_label_names_its_account() {
        let id = Uuid::new_v4();
        for source in [Market::Listings, Market::Sales] {
            assert_eq!(Market::from_window(&source.window_label(id)), Some((id, source)));
        }
        assert_eq!(Market::from_window("restock-abc"), None);
        assert_eq!(Market::from_window("market-export-nope"), None);
    }
}
