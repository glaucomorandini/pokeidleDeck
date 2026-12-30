// Copia para o ChatGPT (ou outro assistente) os times, os anúncios do Mercado e as vendas da Tabela de preços,
// em Markdown: uma tabela com uma linha por pokémon e, no fim, as regras de cálculo do jogo.
//
// As fichas vêm do estado que o servidor manda (`welcome` e os `estado` em delta). O time ativo usa os slots.
// Para o PvP, o mesmo `pvp.info` do painel traz os IDs da equipe em uso, já na ordem certa.
//
// O Mercado sai das respostas que o próprio jogo pediu: este script guarda o último `market.listar` que a tela do Mercado
// mandou e a resposta dele. "Página atual" não manda nada ao servidor. "Primeiras N páginas" e "até o preço X" reenviam
// esse mesmo pedido, só com outra `pagina`, um por vez e com uma pausa entre eles (o mesmo que folhear na mão), e no fim
// pedem de novo a página em que a pessoa estava, para a tela voltar a ela. Mexer no Mercado no meio da cópia para tudo.
//
// A Tabela de preços usa market.historicoGlobal. A próxima página depende de temMais, sem total de vendas.
// Nada da conta (nick, ouro, itens), comprador, vendedor ou ids entra no texto. O deck lê `window.__deckExport` e grava o
// texto na área de transferência; este script nunca compra, vende nem cancela nada.
(() => {
  if (window.top !== window || window.__deckExport) return;

  const PAGE_GAP_MS = 3000; // entre dois pedidos de página
  const PAGE_TIMEOUT_MS = 8000; // sem resposta nesse tempo, a cópia para com o que já leu
  const PVP_TIMEOUT_MS = 8000; // menor que o limite de 10 s da chamada do deck
  const ERROR_WINDOW_MS = 3000; // um `erro` logo depois de um pedido nosso é a recusa dele
  const SENT_MAX_AGE_MS = 15000;
  const MAX_PAGES = 20;
  const TOAST_MS = 4000;
  // As abas de resposta do Mercado que não são a vitrine de anúncios (receberMercado, no cliente do jogo).
  const NOT_A_LISTING = new Set([
    'cotacaoLote', 'leilaoLote', 'especiesFav', 'medias', 'altoFalante', 'criado', 'meus', 'cancelado',
    'item', 'itens', 'especies', 'favoritos', 'leilao', 'vendedor', 'vendedorBusca', 'mutes', 'mutesBusca', 'anuncio',
  ]);
  const STATS = ['hp', 'atk', 'def', 'spAtk', 'spDef', 'speed'];
  const STATS_LABEL = 'HP/ATK/DEF/SpA/SpD/Spe';
  const ORDERS = { baratos: 'mais baratos primeiro', caros: 'mais caros primeiro', recentes: 'mais recentes primeiro' };
  const CURRENCIES = { '': 'ouro e gemas', gold: 'ouro', orb: 'gemas' };
  const RANGE_NAMES = { nivel: 'nível', potencia: 'potência', qualidade: 'qualidade', nota: 'nota', bst: 'BST', preco: 'preço' };
  const FLAGS = {
    soShiny: 'só shiny', soP5: 'só P5', soMega: 'só mega', soLendario: 'só lendários', soTmElemental: 'só com TM elemental',
    soTmAoe: 'só com TM AoE', semOutland: 'sem Outland',
  };

  let socket = null;
  // O espelho do estado da conta: só os pokémon (o resto do estado não entra no texto).
  let pokemons = null;
  let pendingPvp = null;
  const rules = {};
  // Os `market.listar` que saíram e ainda esperam resposta: de onde vieram (`game`, `export`, `restore` ou `other`).
  let sent = [];
  // O último pedido da tela do Mercado e a resposta dele.
  let current = null;
  let salesFilter = null;
  let own = null; // a origem do pedido que este script está mandando agora
  let lastOwnAt = 0;
  let job = null;
  // As duas janelas compartilham a paginação, mas cada uma recolhe apenas o seu resultado.
  const jobs = new Map();

  const n = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.round(Number(v)).toLocaleString('en-US') : '—');
  const d = (v, places) =>
    Number.isFinite(Number(v)) && v !== null && v !== '' ? String(Number(Number(v).toFixed(places))) : '—';
  const cel = (v) => String(v ?? '—').replace(/\|/g, '/').replace(/\s*\n+\s*/g, ' ').trim() || '—';
  const row = (cells) => `| ${cells.map(cel).join(' | ')} |`;
  const marketOpen = () => !!window.document?.getElementById?.('cm-lista');
  const salesTable = () => window.document?.getElementById?.('cm-hist-corpo');
  const sourceOpen = (sales) => sales ? !!salesTable()?.classList?.contains('cm-hist-global') : marketOpen();
  const sourceFilter = (sales) => sales ? salesFilter : current;

  // ---------- o espelho do time ----------

  // O mesmo que o `criarMescladorDeEstado` do jogo faz com os pokémon.
  function mergeState(partial) {
    if (!partial || typeof partial !== 'object') return;
    const { cheio, pokemons: list, pkMud, pkParcial, pkFora } = partial;
    if (cheio || !pokemons) {
      pokemons = new Map((Array.isArray(list) ? list : []).map((k) => [k.id, k]));
      return;
    }
    if (Array.isArray(list)) pokemons = new Map(list.map((k) => [k.id, k]));
    for (const k of pkMud ?? []) if (k) pokemons.set(k.id, k);
    for (const r of pkParcial ?? []) {
      const before = pokemons.get(r?.id);
      if (before) pokemons.set(r.id, { ...before, ...r });
    }
    for (const id of pkFora ?? []) pokemons.delete(id);
  }

  const teamList = () =>
    [...(pokemons?.values() ?? [])].filter((p) => p && p.slot != null).sort((a, b) => Number(a.slot) - Number(b.slot));

  function finishPvp(result) {
    if (!pendingPvp) return;
    clearTimeout(pendingPvp.timer);
    pendingPvp.resolve(result);
    pendingPvp = null;
  }

  function requestPvp() {
    if (pendingPvp) return { error: 'Já há uma consulta PvP em andamento.' };
    if (socket?.readyState !== 1) return { error: 'Espere a conta reconectar.' };
    return new Promise((resolve) => {
      const timer = setTimeout(() => finishPvp({ error: 'O jogo demorou a responder. Tente novamente.' }), PVP_TIMEOUT_MS);
      pendingPvp = { resolve, timer };
      try {
        socket.send(JSON.stringify({ t: 'pvp.info' }));
      } catch {
        finishPvp({ error: 'Não foi possível consultar o time PvP. Tente novamente.' });
      }
    });
  }

  function onPvp(ids) {
    // Há atualizações só de fila ou ranking. As formações salvas também não indicam quem está em campo.
    if (!pendingPvp || ids === undefined) return;
    if (ids === null || (Array.isArray(ids) && !ids.length)) {
      return finishPvp({ error: 'Nenhum Pokémon configurado no time PvP.' });
    }
    const team = Array.isArray(ids) ? ids.map((id) => pokemons.get(id)) : null;
    if (!team || team.some((p) => !p) || new Set(ids).size !== team.length) {
      return finishPvp({ error: 'Não foi possível identificar toda a equipe PvP. Tente novamente.' });
    }
    finishPvp({ team });
  }

  // ---------- o texto ----------

  const ivTotal = (p) => {
    if (p.ivs && typeof p.ivs === 'object') return STATS.reduce((s, k) => s + (Number(p.ivs[k]) || 0), 0);
    return p.ivTotal ?? p.iv ?? null;
  };
  const perStat = (obj) =>
    obj && typeof obj === 'object' ? STATS.map((k) => (Number.isFinite(Number(obj[k])) ? Math.round(Number(obj[k])) : '—')).join('/') : '—';
  const refine = (p) => {
    const total = p.refino && typeof p.refino === 'object' ? STATS.reduce((s, k) => s + (Number(p.refino[k]) || 0), 0) : 0;
    return total > 0 ? `+${n(total)}` : '—';
  };
  const tms = (p) => {
    const parts = [];
    const elemental = p.tmElemental ?? p.tm_elemental;
    if (elemental) parts.push(`Z-Move ${String(elemental).toUpperCase()} ${p.tmFisico === true ? '(físico)' : '(especial)'}`);
    if ([true, 'true', 1].includes(p.tmAoe ?? p.tm_aoe)) parts.push('AoE');
    return parts.join(' + ') || '—';
  };
  const types = (p) => (Array.isArray(p.tipos) ? p.tipos.filter(Boolean).join('/') : '') || '—';
  const name = (p) => {
    const species = p.nome ?? (p.speciesId ? `espécie ${p.speciesId}` : '—');
    const nick = typeof p.apelido === 'string' && p.apelido.trim() && p.apelido.trim() !== species ? p.apelido.trim() : '';
    return nick ? `${nick} (${species})` : species;
  };
  const potency = (p) => (Number(p.potencia) > 0 ? `P${Math.round(Number(p.potencia))}` : '—');

  // As colunas que o time e o Mercado têm em comum.
  const POKEMON_HEAD = ['Pokémon', 'Tipos', 'Shiny', 'Nível', 'Potência', 'Qualidade', 'Nota', 'IV soma',
    `IV (${STATS_LABEL})`, `Stats (${STATS_LABEL})`, 'Refino', 'Poder', 'TMs'];
  const pokemonCells = (p, sales = false) => [
    name(p), types(p), sales && p.shiny == null ? '—' : p.shiny ? 'sim' : 'não',
    n(p.level), potency(p), d(p.quality ?? p.qualidade, 3), d(p.nota, sales ? 3 : 2),
    n(ivTotal(p)), perStat(p.ivs), perStat(p.stats), refine(p), n(p.poder), tms(p),
  ];

  const currencyName = (c) => (c === 'orb' ? 'gemas' : c === 'gold' ? 'ouro' : c || '—');
  const when = (ms, withYear = false) => {
    const t = typeof ms === 'string' && !Number.isFinite(Number(ms)) ? Date.parse(ms) : Number(ms);
    if (!Number.isFinite(t) || t <= 0) return '—';
    return new Date(t).toLocaleString('pt-BR', {
      day: '2-digit', month: '2-digit', year: withYear ? 'numeric' : undefined, hour: '2-digit', minute: '2-digit',
    });
  };
  const now = () => new Date().toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

  // As regras de cálculo, uma vez só. As constantes vêm do módulo do jogo quando ele carrega; sem ele, ficam só as que
  // o servidor mandou no `welcome`.
  async function rulesFooter() {
    let m = null;
    try {
      m = await import(new URL('/shared/nota-pokemon.mjs', location.href).href);
    } catch { }
    const shiny = rules.multShinyStats ?? m?.MULT_SHINY_STATS;
    const lines = ['Stat = (base + refino + 2 × IV) × (nível ÷ 100) × qualidade^expoente × potência × shiny × lendário'];
    if (m?.EXPO_QUALIDADE) lines.push(`Expoente da qualidade: ${d(m.EXPO_QUALIDADE.hp, 2)} no HP e no Spe; ${d(m.EXPO_QUALIDADE.atk, 2)} no ATK, DEF, SpA e SpD`);
    if (Array.isArray(m?.BONUS_POTENCIA)) lines.push(`Potência: ${m.BONUS_POTENCIA.map((b, i) => `P${i + 1} ×${d(1 + b, 2)}`).join(' · ')}`);
    if (shiny != null) lines.push(`Shiny: ×${d(shiny, 2)} em todos os stats`);
    if (m?.MULT_LENDARIO_STATS != null) lines.push(`Lendário ou Mítico: ×${d(m.MULT_LENDARIO_STATS, 2)} em todos os stats (vale pela espécie)`);
    if (m?.IV_POR_STAT) {
      const quality = m.QUALIDADE_MIN != null && m.QUALIDADE_MAX != null ? ` · Qualidade: de ${d(m.QUALIDADE_MIN, 2)} a ${d(m.QUALIDADE_MAX, 2)}` : '';
      lines.push(`IV: de ${m.IV_POR_STAT.min} a ${m.IV_POR_STAT.max} em cada stat (${m.IV_MIN} a ${m.IV_MAX} somados)${quality}`);
    }
    lines.push('O refino é o "+N" comprado com pedras: soma na base, antes do IV e de todo multiplicador.');
    lines.push('A Nota vai de 0 a 10 DENTRO da espécie: 0 é o pior nascimento possível dela, 10 é P5 + shiny + IV máximo. '
      + 'Evoluir nunca baixa a nota. Lendário não tem nota.');
    lines.push('O Poder (⚔) é o número de força que o jogo mostra na ficha.');
    return ['## Como o jogo calcula', '', ...lines.map((l) => `- ${l}`)].join('\n');
  }

  const INTRO = 'PokeIdle é um MMO idle de pokémon com regras próprias: use as regras do fim deste texto, e não as dos jogos '
    + `oficiais. IV e Stats estão na ordem ${STATS_LABEL}. "—" é dado que o jogo não mandou.`;

  async function teamText(mode = 'active') {
    if (!pokemons) return { error: 'Espere o jogo carregar os dados da conta.' };
    if (mode !== 'active' && mode !== 'pvp') return { error: 'Tipo de time desconhecido.' };
    const pvp = mode === 'pvp';
    const { team, error } = pvp ? await requestPvp() : { team: teamList() };
    if (error) return { error };
    if (!team.length) return { error: 'Nenhum Pokémon no time ativo.' };
    const head = ['Slot', ...POKEMON_HEAD, 'HP de combate'];
    const lines = [
      `# Meu time ${pvp ? 'PvP' : 'ativo'} no PokeIdle (${team.length} pokémon)`, '', INTRO, `Copiado em ${now()} pelo PokeIdle Deck.`, '',
      row(head), `|${head.map(() => '---').join('|')}|`,
      ...team.map((p, i) => row([(pvp ? i : Number(p.slot)) + 1, ...pokemonCells(p), n(p.maxHp)])),
      '', await rulesFooter(),
    ];
    return { text: lines.join('\n'), count: team.length };
  }

  function describeFilter(req) {
    if (req.t === 'market.historicoGlobal') {
      const order = req.ordem || 'recentes';
      const parts = [ORDERS[order] ?? order, CURRENCIES[req.moeda || '']];
      if (req.busca) parts.push(req.busca.startsWith('#') ? 'busca por código' : `busca: "${cel(req.busca)}"`);
      if (req.elemento) parts.push(req.elemento);
      if (req.soShiny) parts.push(FLAGS.soShiny);
      if (req.soP5) parts.push(FLAGS.soP5);
      return parts.join(' · ');
    }
    const parts = [`ordem: ${ORDERS[req.ordem] ?? req.ordem ?? '—'}`, `moeda: ${CURRENCIES[req.moeda ?? ''] ?? req.moeda}`];
    if (req.busca) parts.push(`busca: "${String(req.busca)}"`);
    const elements = Array.isArray(req.elementos) ? req.elementos.filter(Boolean) : [];
    if (elements.length) parts.push(`tipos: ${elements.join(', ')}${elements.length > 1 && req.tiposUnidos ? ' (Tipagens Unidas)' : ''}`);
    for (const key of Object.keys(req)) {
      if (!key.endsWith('Min')) continue;
      const base = key.slice(0, -3);
      const min = req[key];
      const max = req[`${base}Max`];
      const has = (v) => v !== undefined && v !== null && v !== '';
      if (!has(min) && !has(max)) continue;
      const label = RANGE_NAMES[base] ?? base;
      parts.push(has(min) && has(max) ? `${label} ${min}–${max}` : has(min) ? `${label} ≥ ${min}` : `${label} ≤ ${max}`);
    }
    for (const [key, label] of Object.entries(FLAGS)) if (req[key] === true) parts.push(label);
    if (Array.isArray(req.criterios) && req.criterios.length) parts.push(`critérios: ${JSON.stringify(req.criterios)}`);
    if (Number(req.especieId) > 0) parts.push(`só a espécie ${req.especieId}`);
    return parts.join(' · ');
  }

  const isPokemonListing = (a) => a && typeof a === 'object' && (a.tipo === 'pokemon' || !!a.ficha?.speciesId) && a.ficha;

  async function marketText(state) {
    const sales = state.sales;
    const pageNumbers = [...state.pages.keys()].sort((a, b) => a - b);
    const read = pageNumbers.flatMap((p) => state.pages.get(p)).filter(isPokemonListing);
    const kept = state.mode === 'price'
      ? read.filter((a) => a.moeda === state.request.moeda && a.preco != null && Number(a.preco) <= state.maxPrice)
      : read;
    const perPage = state.perPage || 24;
    const totalPages = Math.max(1, Math.ceil((state.total || 0) / perPage));
    const pagesText = pageNumbers.length
      ? pageNumbers.length === 1 ? `página ${pageNumbers[0] + 1}` : `páginas ${pageNumbers.map((p) => p + 1).join(', ')}`
      : 'nenhuma página';
    const head = ['#', ...POKEMON_HEAD, sales ? 'Valor pago' : 'Preço', 'Moeda', sales ? 'Data e hora da venda' : 'Expira em'];
    const lines = [
      sales ? `# Tabela de preços do PokeIdle (${kept.length} ${kept.length === 1 ? 'venda' : 'vendas'} de Pokémon)`
        : `# Mercado da Comunidade do PokeIdle (${kept.length} pokémon)`,
      '', INTRO, `Copiado em ${now()} pelo PokeIdle Deck.`, '',
      `- Filtro do jogo: ${describeFilter(state.request)}`,
      sales ? `- Vendas concluídas no servidor, uma por linha. Origem: ${pagesText}`
        : `- Anúncios no filtro: ${n(state.total)} (${n(totalPages)} páginas de ${n(perPage)}); lidas: ${pagesText}`,
    ];
    if (state.mode === 'price') {
      const limit = `${n(state.maxPrice)} ${currencyName(state.request.moeda)}`;
      lines.push(sales ? `- Valor máximo: ${limit}. Vendas no limite: ${kept.length} de ${read.length}.`
        : `- Só os de até ${limit}: ${kept.length} de ${read.length} anúncios lidos`);
    }
    if (state.note) lines.push(`- Atenção: ${state.note}`);
    lines.push('', row(head), `|${head.map(() => '---').join('|')}|`);
    kept.forEach((a, i) => lines.push(row([
      i + 1, ...pokemonCells(a.ficha, sales), n(a.preco), currencyName(a.moeda), sales ? when(a.em, true) : when(a.expiraEm),
    ])));
    if (!kept.length) lines.push('', sales ? '(nenhuma venda de Pokémon)' : '(nenhum pokémon)');
    lines.push('', await rulesFooter());
    return { text: lines.join('\n'), count: kept.length };
  }

  // ---------- a captura do Mercado ----------

  const isListing = (m) => {
    const tab = String(m?.aba ?? '');
    return !NOT_A_LISTING.has(tab) && !tab.startsWith('historico') && [m.anuncios, m.linhas, m.itens].some(Array.isArray);
  };
  const answers = (m, s) =>
    m.ordem === s.ordem && Number(m.pagina ?? 0) === s.pagina && (!s.moeda || !m.moeda || m.moeda === s.moeda);
  const listingsOf = (m) => {
    const lists = [m.anuncios, m.linhas, m.itens].filter(Array.isArray);
    return lists.find((l) => l.length) ?? lists[0] ?? [];
  };
  // A tela do Mercado manda `market.listar` com `especieId` e `tiposUnidos`; o Sniper não manda esses campos. A ponte do
  // MCP manda (é uma cópia do pedido do jogo), mas só consulta com o Mercado fechado.
  const fromTheGame = (msg) =>
    ((msg.t === 'market.listar' && 'especieId' in msg) || msg.t === 'market.especies') && 'tiposUnidos' in msg
    && (marketOpen() || !window.__deckMarket);

  function onSend(data) {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    const at = Date.now();
    sent = sent.filter((s) => at - s.at < SENT_MAX_AGE_MS);
    // O "atualizar" do Mercado manda as mesmas leituras dentro de `pedidos`.
    const requests = msg.t === 'market.atualizar' && Array.isArray(msg.pedidos) ? msg.pedidos : [msg];
    for (const request of requests) {
      if (!request || typeof request !== 'object') continue;
      if (request.t === 'market.historicoGlobal') {
        if (!own) {
          salesFilter = { request, response: null, host: salesTable() };
          if (job?.sales) stop('a Tabela de preços mudou de filtro ou página', false);
        }
        continue;
      }
      const origin = own ?? (fromTheGame(request) ? 'game' : 'other');
      if (request.t === 'market.listar') {
        sent.push({ origin, ordem: request.ordem, pagina: Number(request.pagina ?? 0), moeda: request.moeda ?? '', at, payload: request });
      }
      if (origin !== 'game') continue;
      // A tela pediu outra coisa: a resposta que vale passa a ser a deste pedido.
      current = request.t === 'market.listar' ? { request, response: null } : null;
      if (job && !job.sales) stop('a cópia parou porque o Mercado mudou na tela (filtro ou página)', false);
    }
  }

  function onMarket(m) {
    if (!isListing(m)) return;
    const i = sent.findIndex((s) => answers(m, s));
    if (i < 0) return;
    const [s] = sent.splice(i, 1);
    const page = {
      total: Number(m.total) || 0,
      pagina: Number(m.pagina ?? 0),
      porPagina: Number(m.porPagina) || 0,
      linhas: listingsOf(m),
    };
    if (s.origin === 'game' && current?.request === s.payload) current.response = page;
    else if (s.origin === 'export' && !job?.sales) received(s.pagina, page);
  }

  // O jogo calcula a nota na tela quando a ficha não a traz. Leia o selo da mesma linha depois de o jogo pintar a página.
  function onSales(m) {
    const filter = salesFilter;
    if (!filter || filter.request.tipo !== 'pokemon' || !Array.isArray(m.linhas)) return;
    if (m.seq != null && m.seq !== filter.request.seq) return;
    const pagina = Number(m.pagina ?? 0);
    const active = job?.sales && job.request === filter.request && job.waiting === pagina ? job : null;
    if (!active && pagina !== Number(filter.request.pagina ?? 0)) return;
    setTimeout(() => {
      if (filter !== salesFilter || filter.host !== salesTable() || !sourceOpen(true)) return;
      const linhas = [];
      m.linhas.forEach((sale, index) => {
        if (sale?.tipo !== 'pokemon') return;
        const ficha = { ...sale.ficha };
        ficha.nome ??= sale.descricao;
        if (ficha.nota == null) {
          const badge = filter.host.querySelector?.(`.cm-hist-item-poke[data-idx="${index}"] .pk-selo-n`);
          const score = badge?.textContent?.match(/\d+(?:[.,]\d+)?/);
          if (score) ficha.nota = Number(score[0].replace(',', '.'));
        }
        linhas.push({ tipo: 'pokemon', ficha, preco: sale.bruto, moeda: sale.moeda, em: sale.em });
      });
      const page = { pagina, linhas, more: !!m.temMais };
      if (!active) filter.response = page;
      else if (active === job) received(pagina, page);
    }, 0);
  }

  function receive(ws, data) {
    if (typeof data !== 'string') return;
    if (data.startsWith('{"t":"welcome"')) socket = ws;
    if (ws !== socket) return;
    const head = /^\{"t":"([^"]*)"/.exec(data);
    if (!head || !['welcome', 'estado', 'pvp', 'market', 'erro'].includes(head[1])) return;
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (m.t === 'welcome') {
      if (job?.sales) stop('a conta reconectou', false);
      salesFilter = null;
      finishPvp({ error: 'A conta reconectou. Tente novamente.' });
      pokemons = null;
      for (const key of ['maxEquipe', 'potencias', 'multShinyStats']) if (m[key] !== undefined) rules[key] = m[key];
      mergeState(m.estado);
    } else if (m.t === 'estado') {
      mergeState(m.estado);
    } else if (m.t === 'pvp') {
      onPvp(m.time);
    } else if (m.t === 'erro' && pendingPvp && m.chave?.startsWith('pvp.')) {
      finishPvp({ error: 'O jogo recusou a consulta PvP. Tente novamente.' });
    } else if (m.t === 'market' && m.aba === 'historicoGlobal') {
      onSales(m);
    } else if (m.t === 'market') {
      onMarket(m);
    } else if (m.t === 'erro' && job?.state === 'running' && job.waiting != null && Date.now() - job.sentAt < ERROR_WINDOW_MS
      && /^(market|cm)\./.test(String(m.chave ?? ''))) {
      // Com o Sniper comprando, o `erro` pode ser dele.
      const sniper = (() => { try { return window.__deckSniper?.summary(); } catch { return null; } })();
      if (!sniper?.pending) stop(`o jogo recusou a página ${job.waiting + 1} (${m.chave})`, true);
    }
  }

  function sendOwn(origin, payload) {
    own = origin;
    try {
      socket.send(JSON.stringify(payload));
      lastOwnAt = Date.now();
      return true;
    } catch {
      return false;
    } finally {
      own = null;
    }
  }

  // ---------- a cópia ----------

  function marketInfo(sales = false) {
    const source = sourceFilter(sales);
    const r = source?.response;
    const open = sourceOpen(sales);
    const valid = sales ? source?.host === salesTable() && source?.request.tipo === 'pokemon' : source?.request.t === 'market.listar';
    return {
      open,
      ready: !!(open && valid && r),
      filter: source ? describeFilter(source.request) : null,
      total: r?.total ?? null,
      perPage: r?.porPagina || null,
      page: r ? r.pagina + 1 : null,
      pages: r && !sales ? Math.max(1, Math.ceil(r.total / (r.porPagina || 24))) : null,
      currency: source?.request.moeda ?? null,
      order: source?.request.ordem ?? null,
      state: jobs.get(sales)?.state ?? 'idle',
    };
  }

  function marketStart(options, sales = false) {
    if (['running', 'building'].includes(job?.state)) return { error: 'já há uma cópia em andamento nesta conta' };
    if (!socket || socket.readyState !== 1) return { error: 'a conta não está conectada ao jogo' };
    const source = sourceFilter(sales);
    if (sales) {
      if (!marketInfo(true).ready) return { error: 'abra a Tabela de preços, selecione Pokémon e espere carregar' };
    } else {
      if (!marketOpen()) return { error: 'abra o Mercado de pokémon nesta conta' };
      if (!source || source.request.t !== 'market.listar') return { error: 'abra a lista de anúncios de pokémon no Mercado' };
      if (!source.response) return { error: 'espere o Mercado mostrar os anúncios do filtro' };
    }
    const mode = ['current', 'pages', 'price'].includes(options?.mode) ? options.mode : null;
    if (!mode) return { error: 'modo inválido' };
    const pages = Math.round(Number(options.pages));
    if (mode === 'pages' && !(pages >= 1 && pages <= MAX_PAGES)) return { error: `de 1 a ${MAX_PAGES} páginas` };
    const maxPrice = Math.floor(Number(options.maxPrice));
    if (mode === 'price' && !(maxPrice > 0)) return { error: 'preço inválido' };
    const { request, response: r } = source;
    if (mode === 'price' && !request.moeda) return { error: 'para "até o preço", escolha ouro ou gemas no filtro do jogo' };
    const perPage = r.porPagina || r.linhas.length || 24;
    const totalPages = sales ? (r.more ? MAX_PAGES : r.pagina + 1) : Math.max(1, Math.ceil(r.total / perPage));
    job = {
      state: 'running', sales, mode, maxPrice, request, total: r.total, perPage,
      originalPage: Number(request.pagina ?? 0),
      of: mode === 'current' ? 1 : Math.min(mode === 'pages' ? pages : MAX_PAGES, totalPages),
      pages: new Map(), lastPage: Number(request.pagina ?? 0), waiting: null, sentAt: 0, timer: null,
      note: null, result: null,
    };
    jobs.set(sales, job);
    if (mode === 'current') {
      job.pages.set(r.pagina, r.linhas);
      finish(false);
      return { ok: true };
    }
    // A página que a tela já mostra não é pedida de novo. Até o preço, só a primeira: as outras vêm em ordem.
    if (r.pagina < job.of && (mode === 'pages' || r.pagina === 0)) job.pages.set(r.pagina, r.linhas);
    if (r.pagina === 0 && overPrice(r.linhas)) finish(true);
    else next();
    return { ok: true };
  }

  // Na ordem do mais barato, uma página com anúncio acima do teto é a última que interessa.
  const overPrice = (listings) =>
    job.mode === 'price' && job.request.ordem === 'baratos'
    && listings.some((a) => a?.moeda === job.request.moeda && Number(a.preco) > job.maxPrice);

  function next() {
    if (job?.state !== 'running') return;
    let p = 0;
    while (p < job.of && job.pages.has(p)) p++;
    if (p >= job.of) return finish(true);
    const wait = Math.max(0, lastOwnAt + PAGE_GAP_MS - Date.now());
    job.timer = setTimeout(() => ask(p), wait);
  }

  function ask(p) {
    if (job?.state !== 'running') return;
    if (!sourceOpen(job.sales)) return stop(job.sales ? 'a Tabela de preços foi fechada' : 'o Mercado foi fechado', false);
    if (!socket || socket.readyState !== 1) return stop('a conta desconectou do jogo', false);
    job.waiting = p;
    job.sentAt = Date.now();
    job.lastPage = p;
    if (!sendOwn('export', { ...job.request, pagina: p })) return stop('não deu para pedir a página ao jogo', false);
    job.timer = setTimeout(() => stop(`o jogo não respondeu à página ${p + 1}`, true), PAGE_TIMEOUT_MS);
  }

  function received(p, page) {
    if (job?.state !== 'running' || job.waiting !== p) return;
    clearTimeout(job.timer);
    job.waiting = null;
    job.pages.set(p, page.linhas);
    if (page.total) job.total = page.total;
    if (!page.linhas.length || overPrice(page.linhas) || (job.sales && !page.more)) return finish(true);
    next();
  }

  function stop(note, restore) {
    if (job?.state !== 'running') return;
    job.note = `${note}; o texto tem só o que foi lido até ali`;
    finish(restore);
  }

  // Volta a tela para a página em que a pessoa estava, se a cópia folheou e ela não mexeu no Mercado.
  function restorePage(state) {
    if (state.lastPage === state.originalPage || !sourceOpen(state.sales) || socket?.readyState !== 1) return;
    setTimeout(() => {
      if (sourceOpen(state.sales) && sourceFilter(state.sales)?.request === state.request
        && jobs.get(state.sales)?.state !== 'running') sendOwn('restore', state.request);
    }, Math.max(0, lastOwnAt + PAGE_GAP_MS - Date.now()));
  }

  function finish(restore) {
    clearTimeout(job.timer);
    job.waiting = null;
    job.state = 'building';
    const state = job;
    if (restore) restorePage(state);
    marketText(state).then(
      (result) => {
        if (job !== state) return;
        state.result = result;
        state.state = 'done';
      },
      (e) => {
        if (job !== state) return;
        state.note = String(e?.message ?? e);
        state.state = 'error';
      },
    );
  }

  // `take`: o deck vai gravar o texto agora; depois disso a cópia fica como entregue.
  function marketStatus(take, sales = false) {
    const job = jobs.get(sales);
    if (!job) return { state: 'idle' };
    const status = {
      state: job.state,
      page: job.pages.size,
      of: job.of,
      count: job.result?.count ?? null,
      note: job.note,
    };
    if (job.state === 'done' && take) {
      status.text = job.result.text;
      job.state = 'copied';
    }
    return status;
  }

  function marketCancel(sales = false) {
    if (job?.state !== 'running' || job.sales !== sales) return { ok: false };
    clearTimeout(job.timer);
    job.state = 'cancelled';
    job.waiting = null;
    restorePage(job);
    return { ok: true };
  }

  function toast(text) {
    const doc = window.document;
    if (!doc?.createElement || !doc.body) return;
    doc.getElementById('deck-export-toast')?.remove();
    const el = doc.createElement('div');
    el.id = 'deck-export-toast';
    el.textContent = String(text ?? '');
    el.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;'
      + 'max-width:80vw;padding:10px 16px;border-radius:10px;background:rgba(24,26,32,.94);color:#f4f4f5;'
      + 'font:600 14px/1.35 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35);pointer-events:none';
    doc.body.appendChild(el);
    setTimeout(() => el.remove(), TOAST_MS);
  }

  Object.defineProperty(window, '__deckExport', {
    value: Object.freeze({ team: teamText, marketInfo, marketStart, marketStatus, marketCancel, toast }),
  });

  const Native = window.WebSocket;
  if (typeof Native !== 'function') return;
  window.WebSocket = new Proxy(Native, {
    construct(target, args, newTarget) {
      const ws = Reflect.construct(target, args, newTarget);
      try {
        if (new URL(String(args[0]), location.href).host === location.host) {
          // Só anota os pedidos ao Mercado; nunca muda nem segura os pedidos da página.
          const originalSend = ws.send;
          ws.send = function (data) {
            if (ws === socket && typeof data === 'string' && /^\s*\{\s*"t"\s*:\s*"market\./.test(data)) onSend(data);
            return Reflect.apply(originalSend, this, arguments);
          };
          ws.addEventListener('message', (event) => receive(ws, event.data));
          ws.addEventListener('close', () => {
            if (ws === socket) finishPvp({ error: 'A conta desconectou. Tente novamente.' });
          });
        }
      } catch { }
      return ws;
    },
  });
})();
