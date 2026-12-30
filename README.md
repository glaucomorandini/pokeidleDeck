<div align="center">

<img src="docs/logo.png" alt="Ícone do PokeIdle Deck" width="160" height="160">

# PokeIdle Deck

**Até 4 contas do [PokeIdle](https://pokeidle.io) numa janela só, com recompra, hunt e prey no automático.**

Disponível para macOS, Windows e Arch Linux.

[![Baixar](https://img.shields.io/github/v/release/glaucomorandini/pokeidleDeck?label=baixar&color=f0a63a)](https://github.com/glaucomorandini/pokeidleDeck/releases/latest)
![macOS 14+](https://img.shields.io/badge/macOS-14%2B-2a2e37?logo=apple)
![Windows 10/11](https://img.shields.io/badge/Windows-10%20%7C%2011-2a2e37?logo=windows)
[![Licença MIT](https://img.shields.io/badge/licen%C3%A7a-MIT-2a2e37)](LICENSE)

[macOS](#instalar-no-macos) · [Windows](#instalar-no-windows) · [Arch Linux](#instalar-no-arch-linux) · [O que faz](#o-que-ele-faz) · [Primeiros passos](#primeiros-passos)

</div>

---

Um app multiplataforma que joga o [PokeIdle](https://pokeidle.io) em até 4 contas ao mesmo tempo,
numa janela só, e cuida sozinho do que é repetitivo: comprar itens, escolher onde caçar e fazer o Prey do dia.

No macOS e no Windows, cada um usa o navegador embutido do próprio sistema (WebKit no
macOS, WebView2/Edge no Windows). Nasceu como a versão para Mac do
[PokeIdleMulti](https://github.com/artbruno35/PokeIdleMulti), que é só para Windows.

## O que ele faz

### Contas

- De 1 a 4 contas na mesma janela. Cada uma tem o próprio login e os próprios dados, sem misturar com as outras.
- O layout se ajusta ao número de contas: lado a lado, empilhadas ou em grade. Dá para ampliar uma conta e
  alternar entre elas por abas.
- Adicionar, renomear, reordenar (arrastando o cabeçalho de uma conta sobre o de outra), silenciar e desligar
  contas. Uma conta removida pode ser restaurada.
- No cabeçalho de cada conta: o ouro, o tempo jogando e o estado da recompra, do auto hunt e do auto prey.

### Automações

- **Recompra:** compra pokébolas, poções e revives no Market quando o estoque fica abaixo do mínimo que você
  escolher, sem gastar abaixo de um piso de ouro. Pode pôr a poção escolhida em 1º na fila do "Usar Poções".
- **Eco:** o que você faz numa conta se repete nas outras.
- **ULTRA** e **menos animações:** deixam o jogo mais leve com várias contas abertas. Com o ULTRA ligado, o raio no
  cabeçalho de uma conta (ou **ULTRA nesta conta**, no menu dela) tira só ela do ULTRA, para mexer no jogo, e põe de
  volta. A pílula mostra quantas estão no ULTRA, e **Pôr todas as contas no ULTRA** (na setinha) desfaz as exceções.
- **Limite de quadros** (na setinha do ULTRA): o mapa do jogo pinta até 30 quadros por segundo em cada conta, de
  fábrica, em vez do ritmo do monitor. Em máquina fraca ou sem placa de vídeo (uma VDI, por exemplo), 15 ou 10
  aliviam bem o processador. O jogo anda na mesma velocidade, só com menos quadros.

### Onde caçar (/hunt)

No menu **⋯**, **Onde caçar** liga a extensão [/hunt for PokeIdle](https://pokeidleguide.io/#hunt), que mostra
acima do seu pokémon em campo as melhores hunts por XP/h e ouro/h. O deck baixa a versão publicada da extensão
na primeira vez e a mantém atualizada; o código dela não vem com o deck.

### Auto hunt

O chip **Auto hunt** do cabeçalho (ou **Auto hunt…** no menu de cada conta) abre o painel da conta. Lá você liga o
auto hunt, escolhe o objetivo e vê as melhores hunts agora. Ligado, ele leva a conta sozinha para a melhor hunt do
objetivo, pelos números da /hunt. Ligar o auto hunt liga a /hunt junto.

| Objetivo | Escolhe |
|---|---|
| XP/h | a de mais XP/h do pokémon |
| Ouro/h | a de mais ouro/h pelos abates |
| Shiny/h | a de mais shiny/h, com a bola e os boosts de agora |
| Bestiário | um tipo; foco **mais rápido** (abates/h do tipo, sem contar espécies que já têm 100 mil abates) ou **XP/h** (a de mais XP entre as hunts cujo pokémon principal é do tipo) |
| Top Catch | só as espécies que faltam na semana (a lista vem do jogo); foco **espécies novas/h** ou **XP/h** entre as hunts com espécie nova |

- Desligado, o painel tem um **timer**: escolha as horas e os minutos e ele liga sozinho na hora marcada, mesmo com o
  painel fechado. Se o deck estiver fechado na hora, liga quando ele abrir. Ligar na mão cancela o timer.
- A cada 5 minutos (ou 1, 10, 15, no painel) ele refaz o ranking. Só entram as hunts liberadas em que o pokémon
  mata. Trocar de objetivo refaz o ranking na hora.
- Troca sempre que a melhor rende mais que a atual (trocar não custa XP), ou quando a hunt atual não serve para o
  objetivo. Num empate, fica.
- A troca é a mesma do Mapa do jogo, direto de uma hunt para a outra: sem passar pelo Centro e sem desistir (que
  custa XP). Ela só sai quando o próprio jogo deixa: 3 s sem tomar nem dar dano e passada a espera depois de
  entrar numa área. Se o jogo recusar, ele espera o que o jogo pedir e tenta de novo.
- Só age com a conta caçando numa hunt comum. Centro, Safari, Torre, arena de boss, Místico e Casa ficam como
  estão; a volta depois de morrer é com o "Voltar à hunt ao morrer/reset" do jogo.
- Shiny/h e Top Catch dependem da automação de bola do jogo (Throw Nonstop ou Throw until Catch). No Top Catch,
  ele pede ao jogo a lista da semana no máximo uma vez por checagem, o mesmo pedido do painel do jogo.

Os [termos do jogo](https://pokeidle.io/terms) (seção 5, "Automação") permitem automação que siga as regras de
quem joga na mão, sem explorar falhas, burlar limites ou sobrecarregar o servidor. Mesmo assim, a decisão final
é da moderação: use por sua conta.

### Auto prey

O chip **Auto prey** do cabeçalho (ou **Auto prey…** no menu de cada conta) abre o painel da conta. Ligado, ele faz o
Prey do dia (Mochila → Prey) sozinho, pela mesma conta que a /hunt mostra na janela do Prey. Ligar o auto prey liga a
/hunt junto. Ele começa em **simulação**: calcula e registra o que faria, sem mandar nada ao jogo.

1. O dia do Prey vira às 18:00 (Brasília). Entre 30 s e 2 min depois, ele escolhe as 2 regiões em que a roletada grátis
   tem mais chance de já trazer uma opção aprovada. O painel também deixa fixar as regiões ou manter as do jogo.
2. Faz a roletada grátis e pergunta à /hunt se alguma opção dá mais que a sua melhor hunt normal. Se dá, escolhe a de
   mais XP/h.
3. Se não dá, mas a /hunt diz que daria com um bônus e estrelas que o painel aceita ("daria mais com Dano ★★"), rola o
   bônus ou as estrelas atrás disso. Se nem isso, rola a lista.
4. Uma opção cuja hunt abre poucos níveis acima do seu (100, no painel) segura a lista: ele espera o nível e escolhe
   quando ela passar.
5. Depois de escolher, corre atrás das **metas** do painel: estrelas mínimas e bônus aceitos, cada uma com o seu teto de
   ouro por cartela.

- Cada categoria (lista, bônus, estrelas) custa 1 mi e dobra a cada roletada no dia (1, 2, 4, 8 mi…). Antes da escolha
  valem o máximo de roladas por categoria, o teto do dia e a reserva de ouro.
- Rolar troca o valor: as estrelas podem cair (55% de 1★, 30% de 2★, 10% de 3★, 4,5% de 4★ e 0,5% de 5★).
- Ele nunca escolhe uma opção que a /hunt não aprova. Sem opção aprovada, a cartela fica sem escolha e é revista quando
  o nível, o pokémon em campo ou a outra cartela mudam.
- A cartela 2 só entra se já estiver liberada: o deck nunca gasta diamantes.
- Com o auto hunt ligado, a escolha do Prey refaz o ranking na hora, e a conta vai para a hunt do Prey se ela render
  mais.

### Sniper do Mercado

O botão **Sniper** da barra de cima abre a janela do sniper do Mercado da Comunidade, com as regras de todas as contas
num lugar só. Cada regra é um item, ou um pokémon (de uma espécie, ou qualquer um: o radar de shiny e de P5), com
teto em ouro e/ou em gemas, uma quantidade (ou sem limite) e a conta que compra. Não há limite de regras.

- Uma conta só olha o Mercado (a escolhida, ou a 1ª ligada), a cada 30 s (15 a 120 no painel), com 2 a 4 pedidos
  por minuto. Os anúncios de um item só são pedidos quando o mais barato dele cabe no teto de uma regra.
- Todo anúncio fica retido 2 min antes de poder ser comprado, e os pedidos dos 3 s seguintes entram num sorteio com
  chance igual para todos (termos do jogo, seção 13). A conta compradora manda um único pedido dentro dessa janela,
  nunca antes, e nunca repete o pedido.
- A primeira regra da lista que casa com um anúncio leva: arraste pela alça para mudar a ordem, ou mande a regra para o
  topo. O lápis edita a regra; o que ela já comprou continua contando, a não ser que o item ou a espécie mude.
- Duas contas suas nunca disputam o mesmo anúncio, e os anúncios das suas contas ficam de fora. O deck confere cada
  ordem de novo contra a regra antes de passar adiante.
- Antes de comprar, a conta confere o saldo e o piso ("nunca deixar o ouro/as gemas abaixo de").
- **Começa em simulação:** o registro mostra o que compraria, sem gastar. Desligue a simulação para comprar de verdade.
- Com a verificação em duas etapas pedindo código nas compras, aquela conta não compra (o sniper não contorna o
  pedido) e a janela avisa.
- Na conta que consulta, a tela do Mercado do jogo, se aberta, pode piscar com os resultados das consultas: deixe
  como consultora uma conta em que você não navega pelo Mercado.

### Copiar para o ChatGPT

No menu **⋯** de cada conta, três itens copiam para a área de transferência um texto pronto para colar no ChatGPT (ou
em outro assistente). O texto tem uma tabela, com uma linha por pokémon (nível, potência, qualidade, nota, IVs, stats,
poder e TMs), e, no fim, as regras de cálculo do jogo.

- **Copiar time para o ChatGPT** abre um submenu com duas opções.
  - **Copiar time ativo** copia os pokémon na ordem dos slots, usando os dados já recebidos.
  - **Copiar time PvP** consulta a equipe em uso naquele momento e copia os pokémon na ordem do PvP, mesmo com
    o rodízio ligado. Não precisa abrir o painel PvP. A cópia usa os atributos das fichas e não muda a formação.
    Se a equipe estiver vazia, faltar alguma ficha ou o jogo não responder em 8 segundos, o Deck avisa e mantém
    o conteúdo anterior da área de transferência.
- **Copiar Mercado para o ChatGPT…:** abre uma janelinha. Antes, abra no jogo a lista de anúncios de pokémon do
  Mercado, com o filtro que quiser. Na janelinha, escolha o que copiar:
  - **Só a página aberta no jogo:** copia o que a tela já mostra, sem pedir nada ao jogo.
  - **As primeiras N páginas** (até 20): pede as páginas do mesmo filtro, uma a cada 3 s, como quem folheia na mão,
    e no fim volta para a página em que você estava.
  - **Até o preço X:** com o filtro em ouro ou em gemas, folheia e copia só os anúncios de até X. Na ordem do mais
    barato, para na primeira página que passa de X.
- **Copiar Tabela de preços para o ChatGPT…** copia as vendas concluídas de todos os jogadores. No Mercado do jogo,
  abra **Tabela de preços**, selecione **Pokémon** e aplique os filtros desejados. Escolha a página aberta, as primeiras
  páginas (até 20) ou um valor máximo em uma moeda, como na cópia do Mercado. Cada venda ocupa uma linha com
  data e hora local, valor pago, moeda e atributos da ficha na venda. O mesmo Pokémon pode aparecer em várias vendas.
  Campos indisponíveis aparecem como `—`.

Se você mudar o filtro ou a página durante a cópia, ela para e copia só o que já leu, avisando no texto. O Deck monta o
texto no seu computador, sem usar a ponte MCP nem enviar nada ao ChatGPT. O texto não leva seu nick, seu ouro,
os nomes de compradores e vendedores nem os ids dos anúncios.

## Instalar no Arch Linux

No Arch x86_64 com `base-devel` instalado, abra um terminal na raiz deste checkout e rode:

```sh
cd packaging/arch
makepkg -si
```

Abra **PokeIdle Deck** pelo lançador de aplicativos. Entre na primeira conta,
clique em **Nova conta** mais três vezes e faça um login diferente em cada painel.
Escolha **Grade** para ver as quatro juntas. Cada conta tem um perfil persistente,
inclusive ao renomear ou trocar os painéis de lugar. A edição Linux usa WebKitGTK
e inclui os controles de jogo, Eco e recompra. O medidor de RAM está
disponível nas edições macOS e Windows.

## Instalar no macOS

Precisa do macOS 14 (Sonoma) ou mais novo. Funciona em Mac com Apple Silicon e com Intel.

1. Baixe o arquivo `PokeIdle.Deck_<versão>_universal.dmg` do último lançamento, na página de
   [Releases](https://github.com/glaucomorandini/pokeidleDeck/releases).
2. Abra o `.dmg` e arraste o **PokeIdle Deck** para a pasta **Aplicativos**.
3. Abra o **PokeIdle Deck** pela pasta Aplicativos. Na primeira vez o macOS bloqueia; siga o passo abaixo.

### Liberar na primeira vez ("Abrir Mesmo Assim")

O app não é assinado pela Apple (isso exige uma conta paga de desenvolvedor), então o macOS avisa que não
consegue verificar quem fez o app e não abre. Para liberar:

1. Abra o app uma vez e feche o aviso.
2. Abra **Ajustes do Sistema → Privacidade e Segurança**.
3. Role até a mensagem sobre o **PokeIdle Deck** e clique em **Abrir Mesmo Assim**.
4. Confirme com a senha do Mac ou o Touch ID.

Das próximas vezes ele abre direto.

Se em vez disso o macOS disser que o app **está danificado**, rode no Terminal e abra de novo:

```
xattr -cr "/Applications/PokeIdle Deck.app"
```

## Instalar no Windows

Precisa do Windows 10 ou 11 (64 bits).

### Passo a passo

1. **Baixe o instalador.** Abra a página de [Releases](https://github.com/glaucomorandini/pokeidleDeck/releases/latest)
   e, em **Assets**, baixe o arquivo `PokeIdle.Deck_<versão>_x64-setup.exe`. O `.dmg` é do macOS, e os arquivos
   "Source code" são o código: não servem para instalar.
2. **Se o navegador barrar o download**, mantenha o arquivo. Como o instalador não é assinado e é pouco baixado,
   o navegador avisa que ele "não é baixado com frequência". No Edge, passe o mouse sobre o download, clique em
   **⋯** e depois em **Manter**. Se aparecer mais um aviso, clique em **Mostrar mais** e em **Manter mesmo assim**.
   No Chrome, escolha **Manter**.
3. **Abra o instalador.** Dê dois cliques no arquivo baixado, na pasta **Downloads**.
4. **Libere o instalador no SmartScreen.** O Windows pode mostrar "o Windows protegeu o computador". Clique em
   **Mais informações** e depois em **Executar assim mesmo**. O aviso aparece porque o instalador não tem
   assinatura digital (ela é paga).
5. **Siga as telas do instalador.** Ele é em português e instala só para o seu usuário, sem pedir senha de
   administrador.
6. **Espere o WebView2, se ele faltar.** O deck usa o WebView2, o motor do Edge, que já vem no Windows 11 e na
   maioria dos Windows 10 atualizados. Se ele faltar, o instalador baixa e instala sozinho: precisa de internet.
7. **Na última tela, conclua com o app aberto.** Deixe marcada a opção de abrir o PokeIdle Deck e clique para
   concluir. Das próximas vezes, abra pelo menu Iniciar: digite "PokeIdle Deck".
8. **Siga os [Primeiros passos](#primeiros-passos)** para entrar nas contas.

### Se o Windows bloquear sem opção de abrir (Smart App Control)

Com o **Controle Inteligente de Aplicativos** (Smart App Control) ligado, o Windows pode bloquear o app sem dar
opção de abrir, porque ele não tem assinatura digital. Nesse caso não há como liberar só o deck: o controle precisa
estar desligado ou em avaliação (Segurança do Windows → Controle de aplicativos e do navegador). Desligá-lo não tem
volta sem reinstalar o Windows.

### Atualizar no Windows

1. Feche o PokeIdle Deck.
2. Baixe o `_x64-setup.exe` da versão nova, na página de
   [Releases](https://github.com/glaucomorandini/pokeidleDeck/releases/latest).
3. Rode o instalador novo por cima, como nos passos 3 a 7 acima. Não precisa desinstalar antes.

As contas, os logins e as configurações ficam: eles moram em
`%APPDATA%\com.darlanhermes.pokeidle-deck`, fora da pasta do programa.

### Desinstalar no Windows

1. Abra **Configurações → Aplicativos → Aplicativos instalados** (no Windows 10, **Configurações → Aplicativos**).
2. Encontre o **PokeIdle Deck** e clique em **Desinstalar**.
3. O desinstalador oferece apagar também os dados do app. Marque só se quiser perder as contas e os logins.
   Para reinstalar depois com as contas de antes, deixe desmarcado.

### Primeiros passos

1. Na primeira conta, entre no PokeIdle normalmente.
2. Para mais contas, clique em **Nova conta** na barra de cima.

## Para desenvolvedores

```
npm install
npm run tauri dev
```

Testes: `npm test` e `cargo test` em `src-tauri`. Os autotestes que abrem o app estão em `SPIKE.md`.

Para testar a grade no desktop Linux com perfis temporários:

```sh
npm ci
npm run build
cargo build --locked --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol
python3 tests/linux-grid.py src-tauri/target/debug/pokeidle-deck
```

O teste abre quatro páginas locais, confere o tamanho dos painéis e os dados de cada conta,
reinicia o app e verifica restauração e exclusão.

### Ponte MCP (opcional)

O [pokeidle-mcp](https://github.com/darlanhms/pokeidle-mcp) consulta o Mercado e as regras do jogo por uma ponte local
do deck. Ela fica desligada até existir um `mcp-bridge.json` na pasta de dados (ou em `DECK_DATA_DIR`):

```json
{ "port": 47615, "token": "um segredo com pelo menos 16 caracteres" }
```

Com o arquivo, o deck escuta só em `127.0.0.1` e responde `GET /server-data` (as regras do `welcome`) e
`GET /market?order=baratos&page=1&...` (uma página de pokémon do Mercado), com `Authorization: Bearer <token>`.
Pedidos de páginas web (com `Origin`), com outro `Host` ou com outro verbo são recusados. A ponte só manda
`market.listar`, no máximo um a cada 5 s, e nunca usa a consultora ou as compradoras do Sniper, nem a conta que está
com o Mercado aberto. Mudanças no arquivo valem ao reabrir o deck. Ele guarda o token: deixe-o privado.

Para lançar uma versão, suba uma tag `v*`. O GitHub Actions (`.github/workflows/release.yml`) roda os testes,
gera o `.dmg` universal do macOS e o instalador `.exe` do Windows, e publica os dois no Release:

```
git tag v0.3.0
git push origin v0.3.0
```
