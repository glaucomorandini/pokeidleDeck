/// Como uma página de conta é criada: o motor (WebKit no macOS, WebView2 no Windows) traduz isso.
#[derive(Clone, Copy, Default)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct Page {
    /// Página escondida continua rodando no mesmo ritmo (jogo em segundo plano, conta escondida no modo ampliada).
    pub keep_running_hidden: bool,
}

/// O JS que `call_async` roda: o corpo vira uma função async e o valor volta em texto JSON.
pub fn async_body(script: &str) -> String {
    format!(
        "const __deckValue = await (async () => {{\n{script}\n}})();\n\
         return JSON.stringify(__deckValue === undefined ? null : __deckValue);"
    )
}
