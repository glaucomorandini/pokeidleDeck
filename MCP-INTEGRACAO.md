# Integração PokeIdle MCP para o Deck personalizado

Base: glaucomorandini/pokeidleDeck, commit de773778ab3887c0fda286d623da587d07d169a7 (v0.7.1).
Porta da implementação MIT de darlanhms/pokeidleDeck v0.6.1, commit a2de1b709877a54e38a7c4868716ac3b70225cba.
A licença original está mantida em LICENSE.

A ponte local é opt-in pelo arquivo mcp-bridge.json criado pelo pacote PokeIdle MCP.
Ela escuta apenas 127.0.0.1, autentica o token, recusa Origem de páginas web, Host externo e qualquer verbo além de GET.
Não cria compras, vendas, anúncios ou cancelamentos. Os dados devolvidos ao MCP são filtrados.
O MCP consulta no máximo uma vez a cada cinco segundos; evita as contas que consultam ou compram pelo Sniper,
e o Sniper ignora respostas reconhecidas como consultas MCP se a conta virar consultora durante uma consulta.
Se todas as contas estiverem ocupadas pelo Sniper, a consulta retorna indisponível; não desativa as automações.
As demais funções do Deck permanecem no código original.

## Compilar e verificar no Windows
Em uma cópia separada da instalação em uso, com Node.js, Rust (stable MSVC), Microsoft Visual Studio Build Tools C++ e Windows SDK:
1. npm ci
2. npm test
3. cd src-tauri; cargo test; cd ..
4. npm run tauri build -- --no-bundle
O binário será gerado em src-tauri/target/release/pokeidle-deck.exe.

Não execute duas instâncias com as mesmas contas simultaneamente. Para teste de instalação isolada, escolha outra pasta de dados
(DECK_DATA_DIR) e use apenas conta autorizada sem outra sessão ativa. Não copie credenciais nem sobrescreva a instalação.
Antes de substituir uma versão existente, feche o Deck, faça backup local da pasta de dados e do executável original.
O arquivo da ponte MCP já criado na pasta de dados deve permanecer privado.
