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
//   anúncio. A compra confirmada vem no evento `marketComprado`; um `erro` logo depois é recusa (vendido, sorteio,
//   saldo). Com a verificação em duas etapas pedindo código nas compras, a conta para e avisa: o sniper não contorna.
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

  function receive(data) {
    if (typeof data !== 'string') return;
    const head = /^\{"t":"([^"]*)"/.exec(data);
    if (!head || !WANTED.has(head[1])) return;
    const t = head[1];
    if (t === 'welcome' || t === 'estado') {
      const at = /"servidorAgora":(\d+)/.exec(data);
      if (at) skew = Date.now() - Number(at[1]);
      // O saldo e o nick: só vale abrir o pacote quando ele traz um dos dois.
      if (t === 'estado' && !/"(gold|orbs|nick)":/.test(data)) return;
    }
    if (t === 'batalha' && !data.includes('"marketComprado"')) return;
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
      for (const e of m.ev ?? []) if (e?.k === 'marketComprado') bought(e);
    } else if (t === 'erro') {
      refused(m);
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
    if (!send({ t: 'market.comprar', id: Number(o.offerId) || o.offerId, qtd: o.qty, preco: o.price, moeda: o.currency })) {
      finish(id, 'refused', 'o jogo não está conectado');
      return;
    }
    entry.sentAt = Date.now();
    lastSent = id;
    setTimeout(() => {
      const e = buys.get(id);
      if (e && !e.done) finish(id, 'noanswer', 'o jogo não confirmou a compra (provavelmente perdeu o sorteio)');
    }, CONFIRM_WINDOW);
  }

  function finish(id, kind, detail) {
    const entry = buys.get(id);
    if (!entry || entry.done) return;
    entry.done = true;
    clearTimeout(entry.timer);
    report({ ...entry.order, kind, detail });
  }

  function bought(e) {
    const id = String(e?.id ?? '');
    if (buys.has(id)) finish(id, 'bought', e.descricao ? String(e.descricao) : 'comprado');
  }

  function refused(m) {
    const entry = lastSent && buys.get(lastSent);
    if (!entry || entry.done || Date.now() - entry.sentAt > REFUSE_WINDOW) return;
    const why = String(m.chave || m.msg || 'sem motivo');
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
