# Fase 1: spike de viabilidade (macOS 26.7, Tauri 2.11.6, wry 0.55.1)

## Como rodar

```
npm install
npm run tauri dev
```

Autoteste das contas (usa uma pasta de dados separada; rode a fase 2 depois da 1, com a mesma pasta):

```
cd src-tauri
DECK_SELFTEST=1 DECK_DATA_DIR=/tmp/deck-teste cargo run
DECK_SELFTEST=2 DECK_DATA_DIR=/tmp/deck-teste cargo run
```

Fase 2 (layouts, ampliar, zoom, desligar, nome, reordenar, remover/restaurar): `DECK_SELFTEST=shell`.
Fase 3 (menos animações, eco, ULTRA, recompra): `DECK_SELFTEST=auto`.
Extensão /hunt (baixa da loja do Firefox e injeta nas contas): `DECK_SELFTEST=hunt`. Com as contas de verdade, só
olhando a 1ª conta (botão, estado do socket, visibilidade): `DECK_SELFTEST=huntlive DECK_DATA_DIR="$HOME/Library/Application Support/com.darlanhermes.pokeidle-deck"`.
Auto hunt com as contas de verdade, só a decisão da 1ª conta ligada (o ranking, a hunt atual e a melhor; não troca nada):
`DECK_SELFTEST=autohuntlive DECK_DATA_DIR="$HOME/Library/Application Support/com.darlanhermes.pokeidle-deck"` (no
Linux, `DECK_DATA_DIR="$HOME/.local/share/com.darlanhermes.pokeidle-deck"`, num build de debug).
Auto prey do mesmo jeito, só a decisão da 1ª conta ligada (as cartelas, o ranking das regiões e o próximo pedido; não
rola nem escolhe): `DECK_SELFTEST=autopreylive`, com o mesmo `DECK_DATA_DIR`. Feche o deck antes: as contas são as
mesmas.

O resultado fica em `$DECK_DATA_DIR/selftest-<fase>.txt`.

## Resultados

| Item | Resultado | Como |
|---|---|---|
| 1. Contas isoladas por UUID | OK (autoteste: 27 checagens) | `with_webview_configuration` + `WKWebsiteDataStore(forIdentifier:)` |
| 1. Login sobrevive a reabrir | OK | cookie + localStorage voltam na fase 2 |
| 1. Remover não afeta as outras | OK | as outras seguem com a própria marca |
| 1. Layout 1/2/3/4 sem buraco | OK | `layout::grid` + testes unitários |
| 2. Script no documento + IPC | OK | `initialization_script` (recompra.js original + report.js) e capability `remote` só com `allow-account-report` |
| 3. JS com Promise | OK | `callAsyncJavaScript` via objc2 |
| 5. Menu nativo sobre as webviews | OK | `popup_menu_at` (NSMenu) |

## Achados que mudam a Fase 2

- **O wry nunca libera a WKWebView que fecha** (`Drop` faz `retain()` de propósito). Consequências: o WebKit
  recusa apagar o data store ("Data store is in use") até o app fechar, e a página removida continuaria
  rodando. Contorno: `_close` (privada) na página ao remover, limpar o conteúdo do data store na hora e apagar a
  pasta no início seguinte (`pendingDelete` no deck.json).
- **A janela do Tauri tem conteúdo de tamanho cheio**: a barra de título fica por cima, e o WKWebView embaixo
  dela se desloca sozinho. O layout usa `contentLayoutRect` para começar abaixo da barra.
- APIs privadas usadas: `_close`, `_setPageMuted:`, `_setWindowOcclusionDetectionEnabled:`,
  `_pageVisibilityBasedProcessSuppressionEnabled`, `_hiddenPageDOMTimerThrottling*`. Tudo checado com
  `respondsToSelector:` antes. Impede App Store, não impede distribuição direta.
