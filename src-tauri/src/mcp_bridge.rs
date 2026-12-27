//! A ponte local do pokeidle-mcp (github.com/darlanhms/pokeidle-mcp).
//!
//! Desligada a menos que exista `mcp-bridge.json` (`{ "port": <u16>, "token": "<segredo>" }`) na pasta de dados do deck;
//! não há opção na interface. Ligada, escuta só em 127.0.0.1 e responde GETs de leitura que tragam o token.
//! Portada do darlanhms/pokeidleDeck v0.6.1 (MIT). O único pedido ao jogo que sai daqui é o `market.listar` de pokémon.
//!
//! Pedidos de páginas web (com `Origin`) ou com `Host` de fora são recusados: um site aberto no navegador não a alcança.
//! A consulta ao Mercado evita a consultora e as compradoras do Sniper, e também a conta que está com o Mercado do jogo
//! aberto: o jogo guarda e pinta qualquer resposta de `market.listar`, e a consulta trocaria o que a pessoa está vendo.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const CONFIG_FILE: &str = "mcp-bridge.json";
const SERVER_DATA_JS: &str = include_str!("../scripts/server-data.js");
const MARKET_JS: &str = include_str!("../scripts/market.js");
const MAX_HEAD_BYTES: usize = 8 * 1024;
const MIN_MARKET_INTERVAL: Duration = Duration::from_secs(5);
/// Uma consulta ao Mercado por vez, somando todas as contas.
static MARKET_GATE: tokio::sync::Mutex<Option<Instant>> = tokio::sync::Mutex::const_new(None);
/// Só depois que a porta abriu: sem ponte, as páginas não recebem os scripts.
static ENABLED: AtomicBool = AtomicBool::new(false);

#[derive(Deserialize)]
struct BridgeConfig {
    port: u16,
    token: String,
}

fn config_path(app: &AppHandle) -> PathBuf {
    crate::deck::data_dir(app).join(CONFIG_FILE)
}

fn read_config(app: &AppHandle) -> Option<BridgeConfig> {
    let text = std::fs::read_to_string(config_path(app)).ok()?;
    match serde_json::from_str::<BridgeConfig>(&text) {
        Ok(config) if config.token.len() >= 16 => Some(config),
        Ok(_) => {
            eprintln!("[mcp-bridge] o token em {CONFIG_FILE} tem menos de 16 caracteres; a ponte fica desligada");
            None
        }
        Err(e) => {
            eprintln!("[mcp-bridge] {CONFIG_FILE} inválido: {e}; a ponte fica desligada");
            None
        }
    }
}

/// Os scripts das páginas das contas: só quando a ponte está ligada.
pub fn scripts(_app: &AppHandle) -> Vec<String> {
    if ENABLED.load(Ordering::Relaxed) {
        vec![SERVER_DATA_JS.to_owned(), MARKET_JS.to_owned()]
    } else {
        Vec::new()
    }
}

/// Abre a porta já aqui (antes das contas serem criadas), para `scripts` saber se a ponte ficou ligada.
pub fn start(app: &AppHandle) {
    let Some(config) = read_config(app) else { return };
    let listener = match std::net::TcpListener::bind(("127.0.0.1", config.port)).and_then(|l| {
        l.set_nonblocking(true)?;
        Ok(l)
    }) {
        Ok(listener) => listener,
        Err(e) => {
            eprintln!("[mcp-bridge] não deu para escutar em 127.0.0.1:{}: {e}", config.port);
            return;
        }
    };
    ENABLED.store(true, Ordering::Relaxed);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let listener = match TcpListener::from_std(listener) {
            Ok(listener) => listener,
            Err(e) => {
                eprintln!("[mcp-bridge] não deu para usar a porta {}: {e}", config.port);
                return;
            }
        };
        loop {
            let stream = match listener.accept().await {
                Ok((stream, _)) => stream,
                Err(e) => {
                    // Um erro que se repete (sem descritores livres, por exemplo) não pode girar a CPU.
                    eprintln!("[mcp-bridge] accept: {e}");
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                }
            };
            let app = app.clone();
            let token = config.token.clone();
            let port = config.port;
            tauri::async_runtime::spawn(async move {
                let _ = serve(stream, &app, &token, port).await;
            });
        }
    });
}

struct Request {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

async fn serve(mut stream: TcpStream, app: &AppHandle, token: &str, port: u16) -> std::io::Result<()> {
    let (status, body) = match tokio::time::timeout(Duration::from_secs(5), read_head(&mut stream)).await {
        Ok(Some(request)) => route(app, &request, token, port).await,
        _ => (400, error("bad request")),
    };
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Service Unavailable",
    };
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.shutdown().await
}

async fn read_head(stream: &mut TcpStream) -> Option<Request> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 1024];
    while !buffer.windows(4).any(|w| w == b"\r\n\r\n") {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 || buffer.len() + read > MAX_HEAD_BYTES {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
    parse_head(&String::from_utf8(buffer).ok()?)
}

fn parse_head(text: &str) -> Option<Request> {
    let mut lines = text.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let method = first.next()?.to_owned();
    let path = first.next()?.to_owned();
    let headers = lines
        .take_while(|line| !line.is_empty())
        .filter_map(|line| line.split_once(':'))
        .map(|(k, v)| (k.trim().to_owned(), v.trim().to_owned()))
        .collect();
    Some(Request { method, path, headers })
}

/// Compara sem parar no primeiro byte diferente, para o tempo da resposta não dizer quanto do token acertou.
fn same_secret(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Tudo o que um pedido precisa passar antes de qualquer leitura da página do jogo.
fn refusal(request: &Request, token: &str, port: u16) -> Option<(u16, String)> {
    // O navegador sempre manda Origin nesses pedidos; o MCP nunca manda.
    if request.header("origin").is_some() {
        return Some((403, error("requests from web pages are not allowed")));
    }
    let host = request.header("host").unwrap_or_default();
    if host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}") {
        return Some((403, error("unexpected Host header")));
    }
    let authorized = request
        .header("authorization")
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|sent| same_secret(sent, token));
    if !authorized {
        return Some((401, error("missing or wrong token")));
    }
    if request.method != "GET" {
        return Some((405, error("only GET is allowed")));
    }
    None
}

async fn route(app: &AppHandle, request: &Request, token: &str, port: u16) -> (u16, String) {
    if let Some(refused) = refusal(request, token, port) {
        return refused;
    }
    let (path, query) = request.path.split_once('?').unwrap_or((request.path.as_str(), ""));
    match path {
        "/server-data" => server_data(app).await,
        "/market" => match market_filter(query) {
            Ok(filter) => market(app, &filter).await,
            Err(message) => (400, error(&message)),
        },
        _ => (404, error("not found")),
    }
}

/// O filtro do Mercado, montado só com valores conhecidos: nada da query chega à página sem conferência.
/// Só pokémon: para itens o jogo usa outros pedidos (`market.itens` e `market.item`), não o `market.listar`.
fn market_filter(query: &str) -> Result<serde_json::Value, String> {
    // As ordens do Mercado do jogo (ORDENS_MERCADO no cliente).
    const ORDERS: [&str; 3] = ["baratos", "caros", "recentes"];
    // Nome na query, campo do jogo e se aceita decimais.
    const RANGES: [(&str, &str, bool); 10] = [
        ("minLevel", "nivelMin", false),
        ("maxLevel", "nivelMax", false),
        ("minPotential", "potenciaMin", false),
        ("maxPotential", "potenciaMax", false),
        ("minGrade", "notaMin", true),
        ("maxGrade", "notaMax", true),
        ("minBst", "bstMin", false),
        ("maxBst", "bstMax", false),
        ("minPrice", "precoMin", false),
        ("maxPrice", "precoMax", false),
    ];
    const CURRENCIES: [&str; 3] = ["", "gold", "orb"];
    const TYPES: [&str; 18] = [
        "NORMAL", "FIRE", "WATER", "GRASS", "ELECTRIC", "ICE", "FIGHTING", "POISON", "GROUND", "FLYING", "PSYCHIC",
        "BUG", "ROCK", "GHOST", "DRAGON", "DARK", "STEEL", "FAIRY",
    ];
    let mut filter = serde_json::json!({ "tipo": "pokemon", "ordem": "baratos", "moeda": "", "busca": "", "elementos": [], "pagina": 0, "soShiny": false });
    for (key, value) in tauri::Url::parse(&format!("http://bridge/?{query}")).map_err(|e| e.to_string())?.query_pairs() {
        let value = value.into_owned();
        let range = RANGES.iter().find(|(name, _, _)| *name == key.as_ref());
        match key.as_ref() {
            "order" if ORDERS.contains(&value.as_str()) => filter["ordem"] = value.into(),
            "currency" if CURRENCIES.contains(&value.as_str()) => filter["moeda"] = value.into(),
            "type" if TYPES.contains(&value.as_str()) => filter["elementos"] = serde_json::json!([value]),
            "search" if value.chars().count() <= 40 && value.chars().all(|c| c.is_alphanumeric() || " -.'".contains(c)) => {
                filter["busca"] = value.into()
            }
            "page" => match value.parse::<u32>() {
                // Quem chama conta as páginas a partir de 1; o jogo, a partir de 0.
                Ok(page) if (1..=50).contains(&page) => filter["pagina"] = (page - 1).into(),
                _ => return Err(format!("invalid page: {value}")),
            },
            "shiny" if value == "true" || value == "false" => filter["soShiny"] = (value == "true").into(),
            name if range.is_some() => {
                let (_, field, decimal) = range.unwrap();
                let valid = !value.is_empty()
                    && value.len() <= 15
                    && value.chars().all(|c| c.is_ascii_digit() || (*decimal && c == '.'))
                    && value.parse::<f64>().is_ok();
                if !valid {
                    return Err(format!("invalid {name}: {value}"));
                }
                filter[*field] = value.into();
            }
            _ => return Err(format!("invalid parameter: {key}={value}")),
        }
    }
    Ok(filter)
}

/// O que a página devolveu para a consulta: os anúncios, ou o motivo de não ter consultado.
fn market_answer(json: &str) -> (u16, String) {
    match serde_json::from_str::<serde_json::Value>(json) {
        Ok(serde_json::Value::Null) => (503, error("the Market account became unavailable or busy; try again later")),
        Ok(value) => match value.get("error").and_then(|e| e.as_str()) {
            Some(message) => (503, error(message)),
            None => (200, json.to_owned()),
        },
        Err(_) => (503, error("the game answered something unexpected; try again later")),
    }
}

/// Uma página do Mercado, por uma conta conectada que não seja do Sniper.
/// A consultora do Sniper lê as respostas do Mercado e pode virá-las em ordens de compra: a consulta do MCP nunca passa
/// por ela, nem pelas contas compradoras de regras ativas.
async fn market(app: &AppHandle, filter: &serde_json::Value) -> (u16, String) {
    let Ok(mut gate) = MARKET_GATE.try_lock() else {
        return (503, error("another MCP Market query is in progress"));
    };
    if let Some(previous) = *gate
        && previous.elapsed() < MIN_MARKET_INTERVAL
    {
        return (503, error("wait five seconds between MCP Market queries"));
    }

    let deck = app.state::<crate::deck::Deck>();
    let (sniper, accounts) = deck.read(|c| (c.sniper.clone(), c.accounts.clone()));
    let scanner = if sniper.on { crate::sniper::scanner(app) } else { None };
    let script = format!(
        "if (!window.__deckMarket || !window.__deckMarket.ready()) return null;\n\
         try {{ return await window.__deckMarket.list({filter}); }} catch (e) {{ return {{ error: String(e && e.message || e) }}; }}"
    );
    for account in accounts.iter().filter(|a| !a.off) {
        let buyer = sniper.on
            && !sniper.simulate
            && sniper.rules.iter().any(|rule| rule.on && !rule.done() && rule.account == Some(account.id));
        if scanner == Some(account.id) || buyer {
            continue;
        }
        let Some(webview) = app.get_webview(&crate::accounts::label(&account.id)) else { continue };
        if !webview.url().is_ok_and(|url| url.scheme() == "https" && url.host_str() == Some("pokeidle.io")) {
            continue;
        }
        // A prontidão é só local; um pedido ao servidor por chamada.
        let ready = "return !!(window.__deckMarket && window.__deckMarket.ready());";
        if !matches!(crate::webkit::call_async(&webview, ready, Duration::from_secs(3)).await, Ok(json) if json == "true") {
            continue;
        }
        *gate = Some(Instant::now());
        let result = match crate::webkit::call_async(&webview, &script, Duration::from_secs(20)).await {
            Ok(json) => market_answer(&json),
            Err(_) => (503, error("the game did not answer the Market request; try again later")),
        };
        *gate = Some(Instant::now());
        return result;
    }
    (503, error("no connected account available outside active Sniper scanning/purchase rules and an open Market screen"))
}

/// As regras do jogo, da primeira conta aberta que já as recebeu.
async fn server_data(app: &AppHandle) -> (u16, String) {
    for (label, webview) in app.webviews() {
        if crate::accounts::id_from_label(&label).is_none() || !webview.url().is_ok_and(|url| url.scheme() == "https" && url.host_str() == Some("pokeidle.io")) {
            continue;
        }
        let script = "return window.__deckServerData ? window.__deckServerData.snapshot() : null;";
        if let Ok(json) = crate::webkit::call_async(&webview, script, Duration::from_secs(5)).await
            && json != "null"
        {
            return (200, json);
        }
    }
    (503, error("no open account has received the game rules yet; log in to the game in the deck"))
}

fn error(message: &str) -> String {
    serde_json::json!({ "error": message }).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "abcdefghijklmnop1234";

    fn request(raw: &str) -> Request {
        parse_head(raw).expect("valid request head")
    }

    fn status(raw: &str) -> Option<u16> {
        refusal(&request(raw), TOKEN, 47615).map(|(status, _)| status)
    }

    #[test]
    fn accepts_a_get_from_the_local_mcp() {
        assert_eq!(status(&format!("GET /server-data HTTP/1.1\r\nHost: 127.0.0.1:47615\r\nAuthorization: Bearer {TOKEN}\r\n\r\n")), None);
    }

    #[test]
    fn refuses_web_pages_foreign_hosts_wrong_tokens_and_writes() {
        let ok = format!("Host: 127.0.0.1:47615\r\nAuthorization: Bearer {TOKEN}");
        assert_eq!(status(&format!("GET / HTTP/1.1\r\n{ok}\r\nOrigin: https://evil.test\r\n\r\n")), Some(403));
        assert_eq!(status(&format!("GET / HTTP/1.1\r\nHost: evil.test\r\nAuthorization: Bearer {TOKEN}\r\n\r\n")), Some(403));
        assert_eq!(status("GET / HTTP/1.1\r\nHost: 127.0.0.1:47615\r\nAuthorization: Bearer wrong\r\n\r\n"), Some(401));
        assert_eq!(status(&format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:47615\r\nAuthorization: Bearer {TOKEN}x\r\n\r\n")), Some(401));
        assert_eq!(status(&format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:47615\r\nAuthorization: {TOKEN}\r\n\r\n")), Some(401));
        assert_eq!(status("GET / HTTP/1.1\r\nHost: 127.0.0.1:47615\r\n\r\n"), Some(401));
        assert_eq!(status(&format!("POST /server-data HTTP/1.1\r\n{ok}\r\n\r\n")), Some(405));
    }

    #[test]
    fn compares_the_token_byte_by_byte() {
        assert!(same_secret(TOKEN, TOKEN));
        assert!(!same_secret(TOKEN, "abcdefghijklmnop1235"));
        assert!(!same_secret(TOKEN, "abcdefghijklmnop123"));
        assert!(!same_secret(TOKEN, ""));
    }

    #[test]
    fn market_filter_only_takes_known_values() {
        let filter = market_filter("order=baratos&currency=gold&type=DRAGON&search=Mega Dragonite&page=2&shiny=true&minGrade=3.5&maxPrice=50000000").unwrap();
        assert_eq!(filter["tipo"], "pokemon");
        assert_eq!(filter["notaMin"], "3.5");
        assert_eq!(filter["precoMax"], "50000000");
        assert_eq!(filter["elementos"], serde_json::json!(["DRAGON"]));
        assert_eq!(filter["busca"], "Mega Dragonite");
        assert_eq!(filter["pagina"], 1);
        assert_eq!(market_filter("").unwrap()["pagina"], 0);
        for bad in ["kind=item", "kind=pokemon", "order=menor_preco", "currency=usd", "type=LAVA", "search=a\"b", "page=0", "page=99", "shiny=1", "t=market.comprar", "minLevel=1.5", "maxPrice=-1", "minGrade=1e9", "minGrade="] {
            assert!(market_filter(bad).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn market_answer_passes_the_page_reason_on() {
        assert_eq!(market_answer(r#"{"total":1,"listings":[]}"#), (200, r#"{"total":1,"listings":[]}"#.to_owned()));
        let (status, body) = market_answer(r#"{"error":"other Market activity interrupted the MCP query"}"#);
        assert_eq!(status, 503);
        assert!(body.contains("interrupted"));
        assert_eq!(market_answer("null").0, 503);
        assert_eq!(market_answer("nope").0, 503);
    }

    #[test]
    fn market_script_only_sends_the_listing_request() {
        let sent: Vec<&str> = MARKET_JS
            .match_indices("t: '")
            .map(|(i, _)| MARKET_JS[i + 4..].split('\'').next().unwrap_or_default())
            .collect();
        assert_eq!(sent, ["market.listar"]);
        for write in ["market.comprar", "market.criar", "market.cancelar", "shop.buy"] {
            assert!(!MARKET_JS.contains(write), "{write} must not appear");
        }
    }

    #[test]
    fn page_script_keeps_only_rule_fields() {
        for account_field in ["nick", "ouro", "gold", "itens", "equipe", "chat", "email", "token", "estado"] {
            assert!(!SERVER_DATA_JS.contains(&format!("'{account_field}'")), "{account_field} must not be kept");
        }
        assert!(SERVER_DATA_JS.contains("'tabelaTipos'"));
    }
}
