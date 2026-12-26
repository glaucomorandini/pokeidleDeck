// O sniper do Mercado da Comunidade, em duas funções que o deck distribui entre as contas:
//
// - A CONSULTORA (uma só, para todas as contas): a cada `intervalSecs` pergunta ao Mercado os pokémon recentes (e, a
//   cada 2ª volta, os mais baratos em ouro ou em gemas) e o resumo dos itens; pede os anúncios de um item só quando o
//   menor preço dele cabe no teto de uma regra. Cada anúncio novo que casa com uma regra (a primeira da lista leva) vira
//   uma ordem para o deck, que confere e passa à conta compradora da regra. O Mercado retém todo anúncio por 2 min antes
//   de deixar comprar (`compravelEm`), então consultar a cada 30 s já vê todos a tempo, com poucos pedidos ao servidor.
// - A COMPRADORA: confere o saldo (com o piso) e manda um único `market.comprar` num instante sorteado entre 0,3 e 2,5 s
//   depois de o anúncio ficar comprável. Os pedidos que chegam nos 3 s depois da retenção entram num sorteio com chance
//   igual para todos (termos do jogo, seção 13): chegar antes não dá vantagem, e o sniper nunca pede de novo o mesmo
//   anúncio. O jogo responde sem dizer qual anúncio: o aviso `market.sorteio` (o pedido entrou no sorteio), depois
//   `marketComprado` (com o total e a moeda pagos) ou o aviso `market.sorteioPerdeu`; fora do sorteio, um `erro` logo
//   depois é recusa. A confirmação fica com a compra de mesmo total e moeda; os avisos, com a mais antiga no sorteio
//   (os sorteios terminam na ordem em que os anúncios liberam). Uma confirmação que chega depois de a ordem já ter
//   saído como recusada ou sem resposta ainda conta como compra.
//   Com a verificação em duas etapas pedindo código nas compras, a conta para e avisa: o sniper não contorna.
//
// O deck configura (`configure`), passa as ordens (`buy`) e lê o resumo (`summary`); as ordens e os resultados vão ao
// deck pelos comandos `sniper_order` e `sniper_event`.
(() => {
  if (window.top !== window || window.__deckSniper) return;

  const QUEUE_GAP = 1000; // um pedido ao Mercado por segundo, no máximo
  const BUY_FROM = 300; // a compra sai entre 0,3 e 2,5 s depois de liberar, dentro dos 3 s do sorteio
  const BUY_TO = 2500;
  const REFUSE_WINDOW = 5000; // um `erro` até 5 s depois do pedido é a recusa dele
  const CONFIRM_WINDOW = 20000; // sem confirmação nem recusa em 20 s, fica como "sem resposta"
  // Avisos (`aviso` da batalha, ou `erro`) que não recusam o pedido: ele entrou no sorteio da liberação (ou entra logo
  // depois dele). O resultado vem depois: `marketComprado`, ou outro aviso do Mercado (perdeu o sorteio, saldo).
  const DRAW_NOTICES = new Set(['market.sorteio', 'market.sorteioEspera']);
  // Até 60 s depois de uma compra, o que o jogo manda sobre ela vai cru para o arquivo do deck (`sniper-log.jsonl`),
  // para conferir o protocolo; e só nesse tempo uma confirmação sem id pode ficar com ela.
  const TRACE_WINDOW = 60000;
  const TRACE_MAX = 40;
  const TRACE_SIZE = 8000;
  const SEEN_MAX = 5000;
  const WANTED = new Set(['welcome', 'estado', 'market', 'batalha', 'erro']);
  const ITEM_CATALOGS = ['assets/items.json'];
  const SPECIES_CATALOGS = ['assets/creatures.json', 'assets/creatures-novos.json', 'assets/creatures-outland-novos.json', 'assets/creatures-formas.json'];

  let socket = null;
  let skew = 0; // Date.now() − servidorAgora
  let config = null;
  const me = { gold: null, orbs: null, nick: null, extraItems: [], market: [] };
  // A consultora.
  let nextScan = 0;
  let cycle = 0;
  const queue = [];
  let queueAt = 0;
  const ordered = new Set(); // anúncios que já viraram ordem (nunca de novo)
  const stats = { scans: 0, offers: 0, matched: 0, lastScanAt: 0 };
  let catalogSent = false;
  // A compradora.
  const buys = new Map(); // id do anúncio → { order, timer, sentAt, done }
  let lastSent = null;
  let tfaBlocked = false;
  let traced = 0;

  const invoke = (cmd, args) => {
    const f = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
    return typeof f === 'function' ? Promise.resolve(f(cmd, args)).catch(() => { }) : Promise.resolve();
  };

  // O socket do jogo é o que abre para o próprio site, como no recompra.js.
  const Native = window.WebSocket;
  if (typeof Native === 'function') {
    window.WebSocket = new Proxy(Native, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget);
        try {
          if (new URL(String(args[0]), location.href).host === location.host) attach(ws);
        } catch { }
        return ws;
      },
    });
  }

  function attach(ws) {
    socket = ws;
    ws.addEventListener('message', (e) => {
      if (ws === socket) receive(e.data);
    });
  }

  const listening = () => [...buys.values()].some((b) => b.sentAt && Date.now() - b.sentAt < TRACE_WINDOW);

  function receive(data) {
    if (typeof data !== 'string') return;
    if (data.length < TRACE_SIZE && traced < TRACE_MAX && /orteio|ompr|"t":"erro"|"orbs":/.test(data) && listening()) {
      traced++;
      report({ kind: 'trace', data });
    }
    const head = /^\{"t":"([^"]*)"/.exec(data);
    if (!head || !WANTED.has(head[1])) return;
    const t = head[1];
    if (t === 'welcome' || t === 'estado') {
      const at = /"servidorAgora":(\d+)/.exec(data);
      if (at) skew = Date.now() - Number(at[1]);
      // O saldo e o nick: só vale abrir o pacote quando ele traz um dos dois.
      if (t === 'estado' && !/"(gold|orbs|nick)":/.test(data)) return;
    }
    if (t === 'batalha' && !/"(marketComprado|mktSorteio|market\.)/.test(data)) return;
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (t === 'welcome' || t === 'estado') {
      const e = m.estado ?? {};
      if (typeof e.gold === 'number') me.gold = e.gold;
      if (typeof e.orbs === 'number') me.orbs = e.orbs;
      if (typeof e.nick === 'string') me.nick = e.nick;
      if (t === 'welcome' && Array.isArray(m.itensNossos)) me.extraItems = m.itensNossos;
      // O catálogo do Mercado (os itens que se anunciam, com a categoria do filtro do jogo).
      if (t === 'welcome' && Array.isArray(m.mercado?.catalogo)) me.market = m.mercado.catalogo;
    } else if (t === 'market') {
      onMarket(m);
    } else if (t === 'batalha') {
      for (const e of m.ev ?? []) {
        if (e?.k === 'marketComprado') bought(e);
        else if (e?.k === 'mktSorteio' && e.fase === 'fim') drawEnded(e);
        else if (e?.k === 'aviso' && String(e.msg ?? '').startsWith('market.')) notice(String(e.msg));
      }
    } else if (t === 'erro') {
      notice(String(m.chave || m.msg || 'sem motivo'));
    }
  }

  const serverNow = () => Date.now() - skew;
  const send = (msg) => {
    if (socket?.readyState !== 1) return false;
    socket.send(JSON.stringify(msg));
    return true;
  };
  const activeRules = () => (config?.rules ?? []).filter((r) => r.on && !(r.qty > 0 && r.bought >= r.qty));

  // ---- a consultora --------------------------------------------------------------------------------

  function scanTick(now) {
    if (!config?.on || !config.scanner || socket?.readyState !== 1) return;
    if (!catalogSent) sendCatalog();
    if (queue.length && now - queueAt >= QUEUE_GAP) {
      queueAt = now;
      send(queue.shift());
    }
    const rules = activeRules();
    if (!rules.length || now < nextScan) return;
    nextScan = now + config.intervalSecs * 1000;
    cycle++;
    stats.scans++;
    stats.lastScanAt = now;
    if (rules.some((r) => r.kind === 'pokemon')) {
      queue.push({ t: 'market.listar', tipo: 'pokemon', ordem: 'recentes', moeda: '', busca: '', criterios: [], elemento: '' });
      if (cycle % 2 === 0) {
        const moeda = cycle % 4 === 0 ? 'orb' : 'gold';
        queue.push({ t: 'market.listar', tipo: 'pokemon', ordem: 'menor_preco', moeda, busca: '', criterios: [], elemento: '' });
      }
    }
    if (rules.some((r) => r.kind === 'item')) queue.push({ t: 'market.itens' });
  }

  function onMarket(m) {
    if (!config?.scanner) return;
    // MCP uses an account outside Sniper's scanner/buyers. As a final guard,
    // ignore its reply if the scanner changed while a read was in flight.
    if (window.__deckMarket?.isBridgeResponse?.(m)) return;
    if (m.aba === 'itens' && m.resumo && typeof m.resumo === 'object') {
      // O menor preço de cada item: os anúncios só são pedidos quando o mais barato cabe no teto de alguma regra.
      const wanted = new Set();
      for (const r of activeRules().filter((x) => x.kind === 'item')) {
        const s = m.resumo[r.itemId] ?? m.resumo[String(r.itemId)];
        if (!s) continue;
        if (r.maxGold > 0 && Number(s.minGold) > 0 && Number(s.minGold) <= r.maxGold) wanted.add(`${r.itemId}:gold`);
        if (r.maxGems > 0 && Number(s.minOrb) > 0 && Number(s.minOrb) <= r.maxGems) wanted.add(`${r.itemId}:orb`);
      }
      for (const key of wanted) {
        const [itemId, moeda] = key.split(':');
        if (!queue.some((q) => q.t === 'market.item' && q.itemId === Number(itemId) && q.moeda === moeda)) {
          queue.push({ t: 'market.item', itemId: Number(itemId), moeda });
        }
      }
      return;
    }
    if (!Array.isArray(m.linhas)) return;
    for (const a of m.linhas) offer(a, m);
  }

  const isOwn = (a) => {
    const seller = String(a?.vendedor ?? '').toLowerCase();
    return !!seller && (config?.ownNicks ?? []).some((n) => String(n).toLowerCase() === seller);
  };

  /** A regra casa com o anúncio? Preço por unidade dentro do teto da moeda, e o item ou o pokémon certo. */
  function matches(rule, a) {
    const price = Number(a.preco);
    const cap = a.moeda === 'gold' ? rule.maxGold : a.moeda === 'orb' ? rule.maxGems : 0;
    if (!(cap > 0) || !(price > 0) || price > cap) return false;
    const pokemon = a.tipo === 'pokemon' || !!a.ficha?.speciesId;
    if (rule.kind === 'item') return !pokemon && Number(a.itemId) === Number(rule.itemId);
    if (!pokemon) return false;
    const f = a.ficha ?? {};
    if (rule.speciesId && Number(f.speciesId ?? a.speciesId) !== Number(rule.speciesId)) return false;
    if (rule.shiny && !f.shiny) return false;
    if (rule.p5 && Number(f.potencia) !== 5) return false;
    if (rule.minLevel && (Number(f.level) || 0) < rule.minLevel) return false;
    return true;
  }

  function offer(a, m) {
    if (!a || a.id == null || !(Number(a.preco) > 0) || (a.estado && a.estado !== 'aberto')) return;
    const id = String(a.id);
    stats.offers++;
    if (ordered.has(id) || isOwn(a)) return;
    // Na aba de um item, o anúncio às vezes não repete o id do item: vem do próprio pedido.
    if (a.itemId == null && m.aba === 'item' && m.itemId != null) a = { ...a, itemId: m.itemId };
    const rule = activeRules().find((r) => matches(r, a));
    if (!rule) return;
    ordered.add(id);
    if (ordered.size > SEEN_MAX) ordered.delete(ordered.values().next().value);
    stats.matched++;
    const name = rule.kind === 'pokemon'
      ? `${a.ficha?.nome ?? a.pokemonNome ?? rule.name ?? 'pokémon'}${a.ficha?.shiny ? ' ✨' : ''}${Number(a.ficha?.potencia) === 5 ? ' P5' : ''}`
      : rule.name || a.ficha?.nome || `item ${a.itemId}`;
    invoke('sniper_order', {
      order: {
        offerId: id, ruleId: rule.id, name, kind: rule.kind, itemId: Number(a.itemId) || null,
        speciesId: Number(a.ficha?.speciesId) || null, shiny: !!a.ficha?.shiny, potencia: Number(a.ficha?.potencia) || null,
        level: Number(a.ficha?.level) || null, qty: Math.max(1, Number(a.qtd) || 1), price: Number(a.preco), currency: a.moeda,
        seller: String(a.vendedor ?? ''), buyableAt: Number(a.compravelEm) || 0,
      },
    });
  }

  /** O endereço do ícone de um item, como o jogo monta (`/assets/` + o caminho do items-icons.json). */
  const iconUrl = (rel) => {
    if (typeof rel !== 'string' || !rel) return null;
    if (/^https?:/.test(rel)) return rel;
    return rel.startsWith('/') ? `${location.origin}${rel}` : `${location.origin}/assets/${rel}`;
  };

  /**
   * O catálogo do jogo (itens e espécies), uma vez, para a lista do painel do deck. Os itens são os do Mercado (o
   * `mercado.catalogo` do welcome, com a categoria do filtro do jogo); sem ele, os do items.json.
   */
  async function sendCatalog() {
    catalogSent = true;
    try {
      const get = (path) => fetch(`${location.origin}/${path}`, { cache: 'force-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      const [icons, ...itemFiles] = await Promise.all([get('assets/items-icons.json'), ...ITEM_CATALOGS.map(get)]);
      const known = new Map();
      for (const j of itemFiles) for (const i of j?.items ?? []) if (i?.id != null) known.set(Number(i.id), i);
      for (const i of me.extraItems) if (i?.id != null) known.set(Number(i.id), i);
      const items = new Map();
      const add = (id, name, category, icon) => {
        if (id == null || !name) return;
        items.set(Number(id), { id: Number(id), name: String(name), category: category ?? null, icon: iconUrl(icons?.[id] ?? icon) });
      };
      if (me.market.length) {
        for (const i of me.market) add(i?.id, i?.nome ?? known.get(Number(i?.id))?.name, i?.categoria ?? null, known.get(Number(i?.id))?.icon);
      } else {
        for (const i of known.values()) add(i.id, i.name, i.category, i.icon);
      }
      const species = new Map();
      for (const j of await Promise.all(SPECIES_CATALOGS.map(get))) {
        for (const c of j?.creatures ?? []) if (c?.pokeId != null && c.name && !species.has(Number(c.pokeId))) species.set(Number(c.pokeId), { id: Number(c.pokeId), name: String(c.name) });
      }
      if (!items.size && !species.size) {
        catalogSent = false;
        return;
      }
      invoke('sniper_catalog', { catalog: { items: [...items.values()], species: [...species.values()] } });
    } catch {
      catalogSent = false;
    }
  }

  // ---- a compradora --------------------------------------------------------------------------------

  const report = (event) => invoke('sniper_event', { event });

  /** Uma ordem do deck: confere o saldo e agenda um único pedido de compra dentro da janela do sorteio. */
  function buy(order) {
    if (!order || order.offerId == null) return 'invalid';
    const id = String(order.offerId);
    if (buys.has(id)) return 'duplicate';
    const base = { offerId: id, ruleId: order.ruleId, name: order.name, qty: order.qty, price: order.price, currency: order.currency };
    if (tfaBlocked) {
      report({ ...base, kind: 'refused', detail: 'a verificação em duas etapas pede código nas compras desta conta' });
      return 'tfa';
    }
    const gems = order.currency === 'orb';
    const balance = gems ? me.orbs : me.gold;
    const floor = gems ? Number(config?.floorGems) || 0 : Number(config?.floorGold) || 0;
    const cost = Number(order.price) * Number(order.qty);
    if (balance == null) {
      report({ ...base, kind: 'refused', detail: 'saldo ainda não lido' });
      return 'balance';
    }
    if (balance - cost < floor) {
      report({ ...base, kind: 'refused', detail: `saldo curto (${Math.round(balance).toLocaleString('pt-BR')} ${gems ? 'gemas' : 'ouro'}; o piso é ${floor.toLocaleString('pt-BR')})` });
      return 'balance';
    }
    const server = serverNow();
    const jitter = BUY_FROM + Math.random() * (BUY_TO - BUY_FROM);
    const delay = Number(order.buyableAt) > server ? Number(order.buyableAt) - server + jitter : 0;
    const entry = { order: base, timer: null, sentAt: 0, done: false };
    buys.set(id, entry);
    entry.timer = setTimeout(() => fire(id), delay);
    report({ ...base, kind: 'scheduled', detail: delay > 0 ? `compra em ${Math.round(delay / 1000)} s, quando liberar` : 'já liberado: compra agora' });
    return 'scheduled';
  }

  function fire(id) {
    const entry = buys.get(id);
    if (!entry || entry.done) return;
    const o = entry.order;
    const msg = { t: 'market.comprar', id: Number(o.offerId) || o.offerId, qtd: o.qty, preco: o.price, moeda: o.currency };
    if (!send(msg)) {
      finish(id, 'refused', 'o jogo não está conectado');
      return;
    }
    entry.sentAt = Date.now();
    lastSent = id;
    traced = 0;
    report({ kind: 'trace', sent: msg });
    setTimeout(() => {
      const e = buys.get(id);
      if (e && !e.done) finish(id, 'noanswer', 'o jogo não confirmou a compra (provavelmente perdeu o sorteio)');
    }, CONFIRM_WINDOW);
  }

  function finish(id, kind, detail, extra = {}) {
    const entry = buys.get(id);
    if (!entry || entry.done) return;
    entry.done = true;
    entry.kind = kind;
    clearTimeout(entry.timer);
    report({ ...entry.order, ...extra, kind, detail });
  }

  /** As compras enviadas que ainda esperam resposta, da mais antiga para a mais nova. */
  const waiting = () => [...buys].filter(([, b]) => b.sentAt && !b.done).sort((a, b) => a[1].sentAt - b[1].sentAt);

  /**
   * A compra de uma confirmação: pelo id do anúncio, quando vem; senão, entre as enviadas nos últimos 60 s que ainda não
   * compraram (as que esperam primeiro, a mais antiga antes), a de mesma moeda e mesmo total (ou parte dele, em lote);
   * sem total, a primeira delas; com um total que não bate com nenhuma, só a mais antiga no sorteio.
   */
  function buyOf(e) {
    for (const id of [e?.id, e?.anuncioId, e?.anuncio?.id]) {
      if (id != null && buys.has(String(id))) return String(id);
    }
    const now = Date.now();
    const recent = [...buys]
      .filter(([, b]) => b.sentAt && now - b.sentAt < TRACE_WINDOW && b.kind !== 'bought' && (!e?.moeda || b.order.currency === e.moeda))
      .sort((a, b) => Number(a[1].done) - Number(b[1].done) || a[1].sentAt - b[1].sentAt);
    const total = Number(e?.total);
    if (!(total > 0)) return recent[0]?.[0] ?? null;
    const price = (b) => Number(b.order.price);
    const units = (b) => total / price(b);
    const hit = recent.find(([, b]) => Math.abs(price(b) * Number(b.order.qty) - total) < 0.5)
      ?? recent.find(([, b]) => price(b) > 0 && units(b) <= Number(b.order.qty) && Math.abs(units(b) - Math.round(units(b))) < 1e-6)
      ?? recent.find(([, b]) => !b.done && b.inDraw);
    return hit?.[0] ?? null;
  }

  function bought(e) {
    const id = buyOf(e);
    const entry = id && buys.get(id);
    if (!entry) return;
    const detail = e.descricao ? String(e.descricao) : 'comprado';
    // Num lote, o total pago diz quantas unidades vieram.
    const total = Number(e.total);
    const price = Number(entry.order.price);
    const qty = total > 0 && price > 0 ? Math.max(1, Math.round(total / price)) : entry.order.qty;
    if (!entry.done) {
      finish(id, 'bought', detail, { qty });
      return;
    }
    // A confirmação chegou depois de a ordem já ter saído como recusada ou sem resposta: a compra vale e conta.
    if (entry.kind !== 'bought') {
      entry.kind = 'bought';
      report({ ...entry.order, qty, kind: 'bought', detail });
    }
  }

  /** O fim do sorteio da liberação (quando o jogo manda): levou, perdeu ou não passou. */
  function drawEnded(e) {
    if (e.ok) {
      bought(e);
      return;
    }
    const id = buyOf(e);
    if (!id || buys.get(id).done) return;
    finish(id, 'refused', e.perdeu ? 'perdeu o sorteio da liberação' : `o jogo recusou (${String(e.msg ?? 'sem motivo')})`);
  }

  /**
   * Um aviso ou erro do jogo, sem id. O de que o pedido entrou no sorteio marca a compra mais antiga que ainda não
   * estava nele; uma recusa do Mercado fica com a mais antiga no sorteio; fora do sorteio, um erro até 5 s depois do
   * último pedido é a recusa dele.
   */
  function notice(why) {
    const now = Date.now();
    if (DRAW_NOTICES.has(why)) {
      const hit = waiting().find(([, b]) => !b.inDraw && now - b.sentAt <= REFUSE_WINDOW);
      if (hit) hit[1].inDraw = true;
      return;
    }
    const drawing = why.startsWith('market.') && waiting().find(([, b]) => b.inDraw);
    if (drawing) {
      finish(drawing[0], 'refused', why === 'market.sorteioPerdeu' ? 'perdeu o sorteio da liberação' : `o jogo recusou (${why})`);
      return;
    }
    const entry = lastSent && buys.get(lastSent);
    if (!entry || entry.done || entry.inDraw || now - entry.sentAt > REFUSE_WINDOW) return;
    if (/tfa|2fa|duas etapas|codigo|código/i.test(why)) tfaBlocked = true;
    finish(lastSent, 'refused', `o jogo recusou (${why})`);
  }

  // ---- o deck --------------------------------------------------------------------------------------

  function configure(c) {
    if (!c || typeof c !== 'object') return false;
    const interval = Number(c.intervalSecs);
    const wasScanner = !!config?.scanner;
    config = {
      on: !!c.on,
      scanner: !!c.scanner,
      intervalSecs: Number.isFinite(interval) ? Math.min(120, Math.max(15, Math.round(interval))) : 30,
      floorGold: Math.max(0, Number(c.floorGold) || 0),
      floorGems: Math.max(0, Number(c.floorGems) || 0),
      ownNicks: Array.isArray(c.ownNicks) ? c.ownNicks.map(String) : [],
      rules: (Array.isArray(c.rules) ? c.rules : []).map((r) => ({
        id: String(r.id), on: r.on !== false, kind: r.kind === 'pokemon' ? 'pokemon' : 'item', name: String(r.name ?? ''),
        itemId: Number(r.itemId) || 0, speciesId: Number(r.speciesId) || 0, shiny: !!r.shiny, p5: !!r.p5,
        minLevel: Number(r.minLevel) || 0, maxGold: Number(r.maxGold) || 0, maxGems: Number(r.maxGems) || 0,
        qty: Number(r.qty) || 0, bought: Number(r.bought) || 0,
      })),
    };
    // Virou consultora agora: a primeira consulta sai já.
    if (config.scanner && !wasScanner) nextScan = 0;
    return true;
  }

  function summary() {
    return {
      configured: !!config,
      on: !!config?.on,
      scanner: !!config?.scanner,
      connected: socket?.readyState === 1,
      scans: stats.scans,
      offers: stats.offers,
      matched: stats.matched,
      lastScanAt: stats.lastScanAt,
      pending: [...buys.values()].filter((b) => !b.done).length,
      tfaBlocked,
    };
  }

  Object.defineProperty(window, '__deckSniper', { value: Object.freeze({ configure, summary, buy }) });
  setInterval(() => scanTick(Date.now()), 250);
})();
