// Lista o Mercado para a ponte local do pokeidle-mcp: o mesmo `market.listar` de pokémon que a tela do Mercado manda,
// pelo socket do próprio jogo. Só manda esse pedido de leitura (nunca compra, venda ou cancelamento), espera entre os
// pedidos pelo menos o mesmo tempo que o jogo espera e tira quem vendeu, comprou ou capturou cada pokémon.
(() => {
  if (window.top !== window || window.__deckMarket) return;

  // A mesma pausa que o jogo impõe entre as atualizações do Mercado (shared/atualizar-mercado.mjs).
  const MIN_INTERVAL_MS = 5000;
  const TIMEOUT_MS = 8000;
  // As abas de resposta do Mercado que não são a vitrine de anúncios (receberMercado, no cliente do jogo).
  const NOT_A_LISTING = new Set([
    'cotacaoLote', 'leilaoLote', 'especiesFav', 'medias', 'altoFalante', 'criado', 'meus', 'cancelado',
    'item', 'itens', 'especies', 'favoritos', 'leilao', 'vendedor', 'vendedorBusca', 'mutes', 'mutesBusca', 'anuncio',
  ]);
  // Só os campos que a ferramenta de leitura do MCP usa: nada do vendedor, da conta ou outros metadados da página.
  const LIST_FIELDS = ['id', 'preco', 'moeda', 'expiraEm'];
  const SHEET_FIELDS = ['nome', 'speciesId', 'nota', 'potencia', 'level', 'shiny', 'ivs', 'ivTotal', 'quality', 'poder', 'stats', 'tipos'];
  const RANGE_FIELDS = ['nivelMin', 'nivelMax', 'potenciaMin', 'potenciaMax', 'notaMin', 'notaMax', 'bstMin', 'bstMax', 'precoMin', 'precoMax'];

  let socket = null;
  let lastSentAt = 0;
  let waiting = null;
  let queue = Promise.resolve();
  let sendingOwn = false;
  let lastOwnRequest = null;

  const pick = (obj, keys) => Object.fromEntries(keys.filter((key) => obj[key] !== undefined).map((key) => [key, obj[key]]));
  const numericMap = (obj) =>
    obj && typeof obj === 'object' ? Object.fromEntries(Object.entries(obj).filter(([, value]) => typeof value === 'number')) : undefined;
  const strip = (listing) => {
    if (!listing || typeof listing !== 'object') return null;
    const copy = pick(listing, LIST_FIELDS);
    if (listing.ficha && typeof listing.ficha === 'object') {
      const ficha = pick(listing.ficha, SHEET_FIELDS);
      ficha.ivs = numericMap(ficha.ivs);
      ficha.stats = numericMap(ficha.stats);
      copy.ficha = ficha;
    }
    return copy;
  };

  // Com o Mercado aberto, o jogo pintaria a nossa resposta no lugar do que a pessoa está vendo.
  const marketOpen = () => !!window.document?.getElementById?.('cm-lista');

  const ready = () => {
    if (!socket || socket.readyState !== 1 || window.location.host !== 'pokeidle.io') return false;
    if (marketOpen()) return false;
    // Não consome as respostas da consultora nem consulta com uma compra do Sniper pendente.
    const sniper = window.__deckSniper?.summary();
    return !!sniper?.configured && !sniper.pending && !(sniper.on && sniper.scanner);
  };

  const abortWaiting = (message) => {
    if (!waiting) return;
    const { reject, timer } = waiting;
    waiting = null;
    clearTimeout(timer);
    reject(new Error(message));
  };

  const isListing = (message) => {
    const tab = String(message?.aba ?? '');
    return !NOT_A_LISTING.has(tab) && !tab.startsWith('historico') && [message.anuncios, message.linhas, message.itens].some(Array.isArray);
  };

  const answers = (message, request) =>
    message.ordem === request.order &&
    Number(message.pagina ?? 0) === request.page &&
    (!request.currency || !message.moeda || message.moeda === request.currency);

  // O listener do Sniper roda antes do nosso nestes sockets. Se a conta virar consultora durante uma consulta, ele não
  // pode tomar a nossa resposta pela dele. O pedido fica guardado um pouco além do timeout, para respostas atrasadas.
  const isBridgeResponse = (message) => {
    const request = lastOwnRequest;
    if (!request || Date.now() - request.at > TIMEOUT_MS + 5000 || message?.t !== 'market') return false;
    return isListing(message) && answers(message, request);
  };

  const receive = (ws, data) => {
    if (typeof data !== 'string') return;
    // O socket do jogo é o que recebe o welcome; a página pode abrir outros sockets para o mesmo site.
    if (data.startsWith('{"t":"welcome"')) socket = ws;
    if (ws !== socket || !waiting || !data.startsWith('{"t":"market"')) return;
    if (!ready()) {
      abortWaiting('the account became busy with Sniper or the Market screen');
      return;
    }
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!isListing(message)) return;
    // Conforme os filtros, o jogo responde em `anuncios`, `linhas` ou `itens`, às vezes com uma lista vazia antes.
    const lists = [message.anuncios, message.linhas, message.itens].filter(Array.isArray);
    const listings = lists.find((list) => list.length) ?? lists[0];
    // Só a resposta ao nosso pedido: a tela do Mercado pode estar pedindo outra página ou outra ordem.
    if (!answers(message, waiting)) return;
    const { resolve, timer } = waiting;
    waiting = null;
    lastOwnRequest = null;
    clearTimeout(timer);
    resolve({ total: message.total, pagina: message.pagina, porPagina: message.porPagina, listings: listings.map(strip).filter(Boolean) });
  };

  const send = async (filter) => {
    if (!ready()) throw new Error('the account is offline or busy with Sniper or the Market screen');
    // Observa o resto da atividade no Mercado sem bloquear nem mudar nada: espera a pausa do jogo passar e não disputa
    // com a tela.
    const wait = lastSentAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (!ready() || Date.now() - lastSentAt < MIN_INTERVAL_MS) throw new Error('the account is busy; retry later');
    const order = filter.ordem ?? 'baratos';
    // O jogo conta as páginas a partir de 0.
    const page = Number(filter.pagina) > 0 ? Number(filter.pagina) : 0;
    const currency = filter.moeda ?? '';
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (waiting && waiting.resolve === resolve) {
          waiting = null;
          reject(new Error('the game did not answer the Market request'));
        }
      }, TIMEOUT_MS);
      waiting = { resolve, reject, order, page, currency, timer };
    });
    lastSentAt = Date.now();
    lastOwnRequest = { order, page, currency, at: lastSentAt };
    sendingOwn = true;
    try {
      socket.send(
        JSON.stringify({
          t: 'market.listar',
          tipo: 'pokemon',
          moeda: currency,
          busca: String(filter.busca ?? '').slice(0, 40),
          ordem: order,
          criterios: [],
          elementos: Array.isArray(filter.elementos) ? filter.elementos : [],
          tiposUnidos: true,
          categoria: '',
          soShiny: filter.soShiny === true,
          soP5: false,
          soMega: false,
          soLendario: false,
          soTmElemental: false,
          soTmAoe: false,
          semOutland: false,
          ...Object.fromEntries(RANGE_FIELDS.map((field) => [field, filter[field] ?? ''])),
          pagina: page,
          especieId: 0,
        }),
      );
    } catch {
      abortWaiting('the Market request could not be sent');
    } finally {
      sendingOwn = false;
    }
    return answer;
  };

  Object.defineProperty(window, '__deckMarket', {
    value: Object.freeze({
      ready,
      isBridgeResponse,
      // Um pedido por vez, para as respostas nunca se misturarem.
      list: (filter) => {
        const result = queue.then(() => send(filter ?? {}));
        queue = result.catch(() => {});
        return result;
      },
    }),
  });

  const Native = window.WebSocket;
  if (typeof Native !== 'function') return;
  window.WebSocket = new Proxy(Native, {
    construct(target, args, newTarget) {
      const ws = Reflect.construct(target, args, newTarget);
      try {
        if (new URL(String(args[0]), location.href).host === location.host) {
          // Só anota a hora dos pedidos ao Mercado; nunca muda nem segura os pedidos da página.
          const originalSend = ws.send;
          ws.send = function (data) {
            if (ws === socket && typeof data === 'string' && /^\s*\{\s*"t"\s*:\s*"market\./.test(data)) {
              lastSentAt = Date.now();
              if (!sendingOwn) abortWaiting('other Market activity interrupted the MCP query');
            }
            return Reflect.apply(originalSend, this, arguments);
          };
          ws.addEventListener('message', (event) => receive(ws, event.data));
        }
      } catch { }
      return ws;
    },
  });
})();
