// Lists the game's Market for the local pokeidle-mcp bridge: the same `market.listar` request the Market screen
// sends, over the game's own socket. It only ever sends that read request (never a buy, sell or cancel), waits at
// least as long between requests as the game itself does, and drops who sold, bought or caught each pokemon.
(() => {
  if (window.top !== window || window.__deckMarket) return;

  // Same pause the game enforces between Market refreshes (shared/atualizar-mercado.mjs).
  const MIN_INTERVAL_MS = 5000;
  const TIMEOUT_MS = 8000;
  const NOT_A_LISTING = new Set(['cotacaoLote', 'leilaoLote', 'especiesFav', 'medias', 'altoFalante', 'criado', 'meus', 'cancelado']);
  // Only fields consumed by the read-only MCP tool are returned; do not forward
  // arbitrary seller/account fields or other metadata from the page.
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
  const numericMap = (obj) => obj && typeof obj === 'object' ? Object.fromEntries(Object.entries(obj).filter(([, value]) => typeof value === 'number')) : undefined;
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

  const ready = () => {
    if (!socket || socket.readyState !== 1 || window.location.host !== 'pokeidle.io') return false;
    // Do not consume the scanner's replies or query while a Sniper purchase is pending.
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

  // The Sniper listener runs before ours on these sockets. If the account
  // becomes the scanner during a query, it must not treat our reply as its own.
  // Retain the filter briefly to cover replies after a timeout.
  const isBridgeResponse = (message) => {
    const request = lastOwnRequest;
    if (!request || Date.now() - request.at > TIMEOUT_MS + 5000 || message?.t !== 'market') return false;
    const tab = String(message.aba ?? '');
    return !NOT_A_LISTING.has(tab) && !tab.startsWith('historico') &&
      [message.anuncios, message.linhas, message.itens].some(Array.isArray) &&
      message.ordem === request.order && Number(message.pagina ?? 0) === request.page &&
      (!request.currency || !message.moeda || message.moeda === request.currency);
  };

  const receive = (ws, data) => {
    if (typeof data !== 'string') return;
    // The game socket is the one that receives the welcome; the page may open other same-host sockets.
    if (data.startsWith('{"t":"welcome"')) socket = ws;
    if (ws !== socket || !waiting || !data.startsWith('{"t":"market"')) return;
    if (!ready()) {
      abortWaiting('the account became busy with Sniper');
      return;
    }
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    const tab = String(message.aba ?? '');
    if (NOT_A_LISTING.has(tab) || tab.startsWith('historico')) return;
    // Depending on the filters the game answers in `anuncios`, `linhas` or `itens`, sometimes with an empty one first.
    const lists = [message.anuncios, message.linhas, message.itens].filter(Array.isArray);
    if (!lists.length) return;
    const listings = lists.find((list) => list.length) ?? lists[0];
    // Only the answer to our own request: the Market screen may be asking for a different page or order.
    if (message.ordem !== waiting.order || Number(message.pagina ?? 0) !== waiting.page) return;
    if (waiting.currency && message.moeda && message.moeda !== waiting.currency) return;
    const { resolve, timer } = waiting;
    waiting = null;
    clearTimeout(timer);
    resolve({ total: message.total, pagina: message.pagina, porPagina: message.porPagina, listings: listings.map(strip).filter(Boolean) });
  };

  const send = async (filter) => {
    if (!ready()) throw new Error('the account is offline or busy with Sniper');
    // Observe other Market activity without blocking or changing it. Wait until
    // the existing game rate limit has elapsed; do not compete with normal UI.
    const wait = lastSentAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (!ready() || Date.now() - lastSentAt < MIN_INTERVAL_MS) throw new Error('the account is busy; retry later');
    const order = filter.ordem ?? 'baratos';
    // The game counts pages from 0.
    const page = Number(filter.pagina) > 0 ? Number(filter.pagina) : 0;
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (waiting && waiting.resolve === resolve) {
          waiting = null;
          reject(new Error('the game did not answer the Market request'));
        }
      }, TIMEOUT_MS);
      waiting = { resolve, reject, order, page, currency: filter.moeda ?? '', timer };
    });
    lastSentAt = Date.now();
    lastOwnRequest = { order, page, currency: filter.moeda ?? '', at: lastSentAt };
    sendingOwn = true;
    try {
      socket.send(
        JSON.stringify({
          t: 'market.listar',
        tipo: filter.tipo === 'item' ? 'item' : 'pokemon',
        moeda: filter.moeda ?? '',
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
    } catch (e) {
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
      // One request at a time, so answers are never mixed up.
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
          // Record only timing of outgoing Market requests; never modify or suppress existing calls.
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
