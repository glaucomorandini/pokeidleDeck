// O auto prey do deck: a cada dia do Prey (vira às 18:00 de Brasília, pela chave `chaveDoDiaSazonal` do próprio jogo),
// em cada cartela liberada:
//
// 1. escolhe as 2 regiões em que a roletada grátis tem mais chance de trazer uma opção que a /hunt aprova (ou as
//    regiões fixas do painel, ou deixa como está) e faz a roletada grátis;
// 2. pergunta à /hunt (`engine.analisarPrey`, a mesma conta da janela do Prey) se alguma opção dá mais que a melhor
//    hunt normal. Se dá, escolhe a melhor. Se não dá mas daria com um bônus e estrelas que o painel aceita ("daria
//    mais com Dano ★★"), rola o bônus ou as estrelas atrás disso; se nem isso, rola a lista. Tudo dentro dos limites:
//    roladas por categoria, teto de ouro do dia e reserva. Sem opção aprovada, a cartela fica sem escolha e é revista
//    quando o nível do treinador, o pokémon em campo ou a outra cartela mudam: uma hunt que abre alguns níveis acima
//    pode passar a valer, e aí ela é escolhida;
// 3. com a cartela escolhida, corre atrás das metas do painel (estrelas mínimas, bônus aceitos), cada uma com o seu
//    teto de ouro por cartela. Rolar troca o valor: as estrelas podem cair.
//
// Nunca gasta diamantes (a cartela 2 só entra se já estiver liberada) e nunca escolhe uma opção que a /hunt não
// aprova. Um pedido por vez, com o `n` que o jogo pede; recusa ou silêncio fazem reler o estado. Em simulação, calcula
// e registra o que faria, sem mandar nada. O deck configura (`configure`), lê o resumo (`summary`), avisa do painel
// aberto (`detail`) e o autoteste pede a decisão sem mandar nada (`evaluate`).
(() => {
  if (window.top !== window || window.__deckAutoPrey) return;

  const FIRST_ACT = 20000; // a primeira olhada, depois que a /hunt leu a conta
  const STAGGER_MIN = 30000; // depois da virada do dia: as contas não pedem todas no mesmo segundo
  const STAGGER_MAX = 120000;
  const REPLY_WAIT = 15000; // sem resposta nesse tempo, relê o estado
  const SETTLE_MAX = 5000; // depois da resposta, espera o estado do jogo trazer a cartela nova
  const REFUSED_WAIT = 5000;
  const DAY_TURNED_WAIT = 15000;
  const RECHECK = 5 * 60000; // sem mudança no estado, revê a cada 5 min (o ouro, o painel da /hunt)
  const REFUSALS_MAX = 3; // o mesmo pedido recusado 3 vezes fica para a próxima revisão
  const OPTIONS = 9; // opções por lista
  const M = 1e6;
  const STORE = 'deck-autoprey:v1';
  const MISSING = 'a extensão /hunt não está na página (ligue "Onde caçar")';
  const WANTED = new Set(['welcome', 'estado', 'erro', 'preyRoletou', 'preyEscolheu', 'preyRegioes']);

  const REGIONS = ['kanto', 'johto', 'hoenn', 'sinnoh', 'unova', 'kalos', 'alola', 'galar', 'paldea'];
  const REGION_NAMES = {
    kanto: 'Kanto', johto: 'Johto', hoenn: 'Hoenn', sinnoh: 'Sinnoh', unova: 'Unova', kalos: 'Kalos', alola: 'Alola',
    galar: 'Galar', paldea: 'Paldea',
  };
  // O nível em que o jogo abre cada região (o `nivel` de REGIOES_MAPA no app.js, o "Nv 10.000+" da janela das regiões).
  const REGION_LEVELS = {
    kanto: 1, johto: 200, hoenn: 500, sinnoh: 1000, unova: 5000, kalos: 10000, alola: 25000, galar: 40000, paldea: 75000,
  };
  const BONUSES = ['dano', 'defesa', 'captura', 'spawn'];
  const BONUS_NAMES = { dano: 'Dano', defesa: 'Defensivo', captura: 'Capture Boost', spawn: 'Spawn' };
  const CATS = ['pokemon', 'bonus', 'estrelas'];
  const CAT_NAMES = { tudo: 'a roletada grátis', pokemon: 'a lista', bonus: 'o bônus', estrelas: 'as estrelas' };
  const CAT_OF = { pokemon: 'da lista', bonus: 'do bônus', estrelas: 'das estrelas' };
  const STAR_ODDS = [0.55, 0.3, 0.1, 0.045, 0.005]; // PREY_CHANCE_ESTRELAS_MIL, se o módulo do jogo não disser

  let socket = null;
  let config = null;
  let detail = false; // o painel do auto prey está aberto: o resumo leva as cartelas inteiras e as regiões
  let preview = false; // desligado com o painel aberto: calcular só para mostrar
  let skew = 0; // Date.now() − servidorAgora
  let dayFn = null; // chaveDoDiaSazonal do jogo, guardada na primeira leitura
  let seenDay = null;
  let actAfter = 0;
  let startAt = 0;
  let inflight = null; // { msg, label, key, sentAt, before }
  let settle = null; // { before, until }
  let holdUntil = 0;
  const refusals = new Map(); // pedido → recusas
  let lastSig = '';
  let lastStepAt = 0;
  let busy = false;
  let error = null;
  let situation = 'waiting';
  let reason = 'esperando o jogo';
  let cards = []; // o que cada cartela mostra no painel
  let ranking = null; // as regiões, da última conta
  let lastSim = '';
  const log = [];

  const note = (text) => {
    log.push(`${new Date().toLocaleTimeString('pt-BR')} ${text}`);
    if (log.length > 60) log.shift();
  };
  const gold = (g) => (Math.abs(g) >= 1e9
    ? `${(g / 1e9).toLocaleString('pt-BR', { maximumFractionDigits: 2 })} bi`
    : `${(g / M).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mi`);
  const stars = (n) => '★'.repeat(Math.max(0, Number(n) || 0));
  const pct = (x) => `${(x * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;
  const regionsLabel = (r) => (r ? r.map((x) => REGION_NAMES[x] ?? x).join(' + ') : 'todas as regiões');
  const sameRegions = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const pause = () => new Promise((r) => setTimeout(r, 0));
  const hunt = () => window.__pokeidleHunt;
  const serverNow = () => Date.now() - skew;

  // O socket do jogo é o que abre para o próprio site, como no autohunt.js.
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
    inflight = null;
    settle = null;
    ws.addEventListener('message', (e) => {
      if (ws === socket) receive(e.data);
    });
  }

  function receive(data) {
    if (typeof data !== 'string') return;
    const head = /^\{"t":"([^"]*)"/.exec(data);
    if (!head || !WANTED.has(head[1])) return;
    if (head[1] === 'welcome' || head[1] === 'estado') {
      const at = /"servidorAgora":(\d+)/.exec(data);
      if (at) skew = Date.now() - Number(at[1]);
      return;
    }
    if (!inflight) return;
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (m.t === 'erro') return refused(m);
    if (Number(m.cartela) !== inflight.msg.cartela) return;
    const sent = inflight;
    inflight = null;
    refusals.delete(sent.key);
    settle = { before: sent.before, until: Date.now() + SETTLE_MAX };
    lastSig = '';
    if (m.t === 'preyRoletou' && m.c) {
      const c = m.c;
      const what = m.categoria === 'pokemon' ? 'lista nova' : `${BONUS_NAMES[c.bonus] ?? c.bonus ?? '?'} ${stars(c.est)}`;
      note(`cartela ${sent.msg.cartela + 1}: saiu ${what}`);
    }
  }

  function refused(m) {
    const chave = String(m.chave || '');
    const age = Date.now() - inflight.sentAt;
    // Um erro de outra coisa (do mercado, da hunt) não é a resposta do Prey.
    if (!chave.startsWith('prey.') && age > 3000) return;
    const sent = inflight;
    inflight = null;
    refusals.set(sent.key, (refusals.get(sent.key) ?? 0) + 1);
    const wait = chave === 'prey.diaVirou' ? DAY_TURNED_WAIT : REFUSED_WAIT;
    holdUntil = Date.now() + wait;
    lastSig = '';
    note(`o jogo recusou ${sent.label} (${chave || m.msg || 'sem motivo'}); confiro de novo em ${Math.round(wait / 1000)} s`);
  }

  // ---- o estado de hoje -------------------------------------------------------------------------------

  /** O que a conta tem agora, ou null enquanto a /hunt lê a conta. */
  async function context() {
    const P = hunt();
    if (!P?.calculo || typeof P.engine?.analisarPrey !== 'function' || typeof P.carregarJogo !== 'function') {
      throw new Error(MISSING);
    }
    if (!P.calculo.pronto()) return null;
    const jogo = await P.carregarJogo();
    const prey = jogo?.mod?.prey;
    const sazonal = jogo?.mod?.sazonal;
    if (typeof prey?.normalizarPrey !== 'function' || typeof sazonal?.chaveDoDiaSazonal !== 'function') {
      throw new Error('a /hunt não trouxe o Prey do jogo (atualize a extensão)');
    }
    dayFn = sazonal.chaveDoDiaSazonal;
    const eu = P.calculo.eu();
    const day = dayFn(serverNow());
    const a = eu?.automation;
    const odds = Array.isArray(prey.PREY_CHANCE_ESTRELAS_MIL) ? prey.PREY_CHANCE_ESTRELAS_MIL.map((x) => Number(x) / 1000) : STAR_ODDS;
    return {
      P, jogo, prey, eu, day, odds,
      pk: P.calculo.pkAtivo(),
      state: prey.normalizarPrey(a?.prey, day),
      unlocked: typeof prey.cartelasLiberadas === 'function' ? prey.cartelasLiberadas(a) : 1,
      regions: typeof prey.regioesDasCartelas === 'function' ? prey.regioesDasCartelas(a) : [null, null],
      gold: Math.floor(Number(eu?.gold) || 0),
      cost: (n) => (typeof prey.custoDaRoletada === 'function' ? prey.custoDaRoletada(n) : M * 2 ** n),
      atual: (id) => jogo.mod?.hoenn?.pokeIdAtual?.(id) ?? id,
      name: (id) => jogo.especies?.get?.(Number(id))?.name ?? `#${id}`,
    };
  }

  /** O que muda a decisão: sem mudança, a próxima revisão espera RECHECK. */
  function signature() {
    try {
      const P = hunt();
      const eu = P?.calculo?.eu?.();
      const pk = P?.calculo?.pkAtivo?.();
      const a = eu?.automation;
      return JSON.stringify([dayFn?.(serverNow()) ?? null, a?.prey ?? null, a?.preyRegioes ?? null, a?.preyCartela2 ?? null,
        eu?.level ?? null, pk?.id ?? null, pk?.level ?? null, JSON.stringify(config)]);
    } catch {
      return '';
    }
  }

  const rawState = () => {
    try {
      const a = hunt()?.calculo?.eu?.()?.automation;
      return JSON.stringify([a?.prey ?? null, a?.preyRegioes ?? null]);
    } catch {
      return '';
    }
  };

  // ---- a conta da /hunt -------------------------------------------------------------------------------
  // A mesma da janela do Prey (prey.js): a régua é o ranking das hunts liberadas sem esta cartela, com a outra cartela
  // e o Bestiário da conta, feito em pedaços de 20 hunts e guardado enquanto nada disso muda.

  const bases = new Map();
  const memos = new Map();
  const rankings = new Map();

  function inputs(s, i, level = null) {
    const calc = s.P.calculo;
    let ctx = calc.contexto(s.jogo, s.pk);
    if (level != null && ctx?.eu) ctx = { ...ctx, eu: { ...ctx.eu, level } };
    const I = s.P.engine._interno ?? {};
    const efeitos = I.preyDoJogador?.({ mod: s.jogo.mod, eu: s.eu }) ?? [];
    const outras = efeitos.filter((e) => e.cartela !== i);
    const bestiario = I.bestiarioDoJogador?.({ mod: s.jogo.mod, eu: s.eu, especies: s.jogo.especies, hunts: ctx.hunts }) ?? null;
    const op = { ...calc.opcoes(), prey: outras, bestiario };
    const key = JSON.stringify([s.pk?.id, s.pk?.level, s.pk?.stats, outras.map((e) => [e.pk, e.bonus, e.est]), bestiario,
      op.tipoDoDia, op.ordem, ctx?.eu?.level, s.eu?.loja?.medianaServidor, s.eu?.bicicleta?.equipadaRar ?? null]);
    return { ctx, op, key };
  }

  function baseOf(s, ctx, op, key) {
    if (!bases.has(key)) {
      if (bases.size > 6) {
        bases.clear();
        memos.clear();
      }
      const hunts = s.P.engine.huntsLiberadas(ctx);
      bases.set(key, (async () => {
        const rows = [];
        for (let i = 0; i < hunts.length; i += 20) {
          rows.push(...s.P.engine.analisar(s.pk, { ...ctx, hunts: hunts.slice(i, i + 20), huntsDoJogo: ctx.hunts }, { ...op, soLiberadas: false }).linhas);
          await pause();
        }
        return rows;
      })().catch((err) => {
        bases.delete(key);
        throw err;
      }));
    }
    return bases.get(key);
  }

  async function analyze(s, i, lista, bonus, est, level = null) {
    const { ctx, op, key } = inputs(s, i, level);
    const base = await baseOf(s, ctx, op, key);
    if (!memos.has(key)) memos.set(key, new Map());
    return s.P.engine.analisarPrey(s.pk, ctx, op, { i, lista, bonus, est }, { base, memo: memos.get(key) });
  }

  /**
   * A cartela pela /hunt: `r` com o nível de agora e, se há opções até `nearLevels` acima, `future` com elas contadas no
   * nível da hunt mais alta delas (≈: a régua também é a desse nível).
   */
  async function verdictOf(s, i, c) {
    const r = await analyze(s, i, c.lista, c.bonus, c.est);
    if (!r) return null;
    const level = Number(s.eu?.level) || 0;
    const near = config.nearLevels > 0
      ? (r.opcoes ?? []).filter((o) => !o.liberada && o.hunt && (Number(o.hunt.nivel) || 1) <= level + config.nearLevels)
      : [];
    let future = null;
    if (near.length) {
      const at = Math.max(...near.map((o) => Number(o.hunt.nivel) || 1));
      const ids = new Set(near.map((o) => o.pokeId));
      const rf = await analyze(s, i, c.lista, c.bonus, c.est, at);
      future = { level: at, opcoes: (rf?.opcoes ?? []).filter((o) => ids.has(o.pokeId) && o.liberada) };
    }
    return { r, future };
  }

  // ---- as regiões -------------------------------------------------------------------------------------

  /** A chance de pelo menos uma das `G` espécies boas sair numa lista de 9 tirada de `N`, sem repetir. */
  function hitChance(N, G) {
    if (G <= 0) return 0;
    if (N <= OPTIONS || N - G < OPTIONS) return 1;
    let none = 1;
    for (let j = 0; j < OPTIONS; j++) none *= (N - G - j) / (N - j);
    return 1 - none;
  }

  /**
   * Os pares de regiões, do melhor para o pior: a chance de a roletada grátis (lista, bônus e estrelas ao acaso) já
   * trazer uma opção que a /hunt aprova. As espécies de cada região são as das hunts dela no mapa do jogo; as que a
   * conta ainda não abre contam só no tamanho da lista. Só entram as regiões que o nível da conta já abre: uma região
   * fechada não traz nenhuma opção que passa, e a menor delas (Kalos) ganhava como enchimento só por diluir menos a
   * lista. Abaixo do nível de duas regiões, ficam as duas primeiras.
   */
  function regionRanking(s, i) {
    const { key } = inputs(s, i);
    const rkey = JSON.stringify([s.day, key]);
    if (!rankings.has(rkey)) {
      if (rankings.size > 4) rankings.clear();
      rankings.set(rkey, computeRanking(s, i).catch((err) => {
        rankings.delete(rkey);
        throw err;
      }));
    }
    return rankings.get(rkey);
  }

  async function computeRanking(s, i) {
    const { ctx } = inputs(s, i);
    const hunts = ctx.huntsDoJogo ?? ctx.hunts ?? [];
    const level = Number(s.eu?.level) || 0;
    const pool = new Map(REGIONS.map((r) => [r, new Set()]));
    const huntOf = new Map();
    for (const h of hunts) {
      const region = s.P.engine.regiaoDoMapa?.(h) ?? h.regiao;
      if (!pool.has(region)) continue;
      for (const e of h.especies ?? []) {
        const id = s.atual(Number(e.pokeId));
        if (!(id > 0)) continue;
        pool.get(region).add(id);
        if (!huntOf.has(id)) huntOf.set(id, h);
      }
    }
    const open = [...huntOf].filter(([, h]) => (Number(h.nivel) || 1) <= level).map(([id]) => id);
    // De 9 em 9, como uma cartela da janela do Prey: cada pedaço trava o jogo o mesmo tanto que a /hunt já trava.
    const minEst = new Map();
    for (let k = 0; k < open.length; k += OPTIONS) {
      const r = await analyze(s, i, open.slice(k, k + OPTIONS), 'dano', 1);
      for (const o of r?.opcoes ?? []) if (o.liberada && o.minEst && Object.keys(o.minEst).length) minEst.set(o.pokeId, o.minEst);
      await pause();
    }
    const passes = (id, b, e) => {
      const m = minEst.get(id);
      return !!m && m[b] != null && e >= m[b];
    };
    const reached = REGIONS.filter((r) => REGION_LEVELS[r] <= level);
    const eligible = reached.length >= 2 ? reached : REGIONS.slice(0, 2);
    const out = [];
    for (let a = 0; a < eligible.length; a++) {
      for (let b = a + 1; b < eligible.length; b++) {
        const ids = [...new Set([...pool.get(eligible[a]), ...pool.get(eligible[b])])];
        if (!ids.length) continue;
        let chance = 0;
        for (const bonus of BONUSES) {
          for (let e = 1; e <= 5; e++) {
            const G = ids.filter((id) => passes(id, bonus, e)).length;
            chance += (1 / BONUSES.length) * (s.odds[e - 1] ?? 0) * hitChance(ids.length, G);
          }
        }
        out.push({ regions: [eligible[a], eligible[b]], chance, good: ids.filter((id) => minEst.has(id)).length, pool: ids.length });
      }
    }
    out.sort((x, y) => (y.chance - x.chance) || (y.good - x.good) || (x.pool - y.pool));
    return out;
  }

  // ---- o gasto do dia -----------------------------------------------------------------------------------
  // O gasto sai dos contadores do jogo (cada categoria custa 1 mi × 2^n). O que foi depois da escolha é das metas: o
  // `n` de cada categoria no momento da escolha fica no localStorage, por dia, e sobrevive a recarregar a página.

  function ledger(day) {
    try {
      const v = JSON.parse(localStorage.getItem(STORE));
      if (v?.day === day && Array.isArray(v.atPick)) return v;
    } catch { }
    return { day, atPick: [null, null] };
  }

  function saveLedger(l) {
    try {
      localStorage.setItem(STORE, JSON.stringify(l));
    } catch { }
  }

  const sumCost = (s, from, to) => {
    let t = 0;
    for (let j = Math.max(0, from); j < to; j++) t += s.cost(j);
    return t;
  };
  const cardSpent = (s, c) => (c?.n ?? [0, 0, 0]).reduce((t, n) => t + sumCost(s, 0, n), 0);
  const chaseSpent = (s, i, c, k) => {
    const at = s.ledger.atPick[i];
    return at && c ? sumCost(s, at[k] ?? 0, c.n?.[k] ?? 0) : 0;
  };
  function searchSpent(s) {
    let t = 0;
    s.state.cartelas.forEach((c, i) => {
      if (c) t += cardSpent(s, c) - chaseSpent(s, i, c, 1) - chaseSpent(s, i, c, 2);
    });
    return t;
  }

  // ---- a decisão de cada cartela --------------------------------------------------------------------------

  const send = (msg, label) => ({ msg, label });

  /** Uma roletada paga, se os limites deixam: `{ ok, cost, action }` ou `{ ok: false, why }`. */
  function paidRoll(s, i, c, cat, purpose, budget = Infinity) {
    const k = CATS.indexOf(cat);
    const n = c.n?.[k] ?? 0;
    const cost = s.cost(n);
    if (purpose === 'search') {
      const max = { pokemon: config.maxListRolls, bonus: config.maxBonusRolls, estrelas: config.maxStarRolls }[cat];
      if (n >= max) return { ok: false, why: `chegou a ${max} ${max === 1 ? 'roletada' : 'roletadas'} ${CAT_OF[cat]}` };
      if (searchSpent(s) + cost > config.dailyCapM * M) return { ok: false, why: `a próxima (${gold(cost)}) passaria do teto do dia (${gold(config.dailyCapM * M)})` };
    } else if (cost > budget) {
      return { ok: false, why: `a próxima (${gold(cost)}) passaria do teto da meta (sobra ${gold(Math.max(0, budget))})` };
    }
    if (s.gold - cost < config.reserveM * M) {
      return { ok: false, why: config.reserveM > 0 ? `a próxima (${gold(cost)}) deixaria o ouro abaixo da reserva` : `sem ouro para a próxima (${gold(cost)})` };
    }
    const label = `cartela ${i + 1}: rolar ${CAT_NAMES[cat]} (${gold(cost)})`;
    return { ok: true, cost, action: send({ t: 'prey.roletar', cartela: i, categoria: cat, dia: s.day, n }, label) };
  }

  const starsAtLeast = (s, k) => s.odds.slice(Math.max(0, k - 1)).reduce((t, x) => t + x, 0);

  /**
   * Atrás de um bônus e estrelas que façam uma opção passar (`targets`: bônus → menor estrela). Estrelas, se o bônus
   * de agora serve; bônus, se as estrelas de agora bastam para outro; as duas, pela melhor chance por ouro. Sem nenhum
   * dos dois num passo só, rola o bônus (e depois as estrelas).
   */
  function repairRoll(s, i, c, targets) {
    const pStars = targets[c.bonus] ? starsAtLeast(s, targets[c.bonus]) : 0;
    const pBonus = BONUSES.filter((b) => b !== c.bonus && targets[b] && targets[b] <= c.est).length / BONUSES.length;
    const starRoll = paidRoll(s, i, c, 'estrelas', 'search');
    const bonusRoll = paidRoll(s, i, c, 'bonus', 'search');
    const ways = [];
    if (pStars > 0 && starRoll.ok) ways.push({ p: pStars, roll: starRoll });
    if (pBonus > 0 && bonusRoll.ok) ways.push({ p: pBonus, roll: bonusRoll });
    if (ways.length) {
      ways.sort((a, b) => (b.p / b.roll.cost) - (a.p / a.roll.cost));
      return { roll: ways[0].roll, chance: ways[0].p };
    }
    const starsLeft = (c.n?.[2] ?? 0) < config.maxStarRolls;
    if (!pStars && !pBonus && bonusRoll.ok && starsLeft) {
      const land = BONUSES.filter((b) => b !== c.bonus && targets[b]).length / BONUSES.length;
      return { roll: bonusRoll, chance: land };
    }
    return { blocked: [starRoll, bonusRoll].find((r) => !r.ok)?.why ?? 'sem roletada que ajude' };
  }

  const targetsText = (targets) => Object.entries(targets).sort((a, b) => a[1] - b[1])
    .map(([b, e]) => `${BONUS_NAMES[b]} ${stars(e)}${e < 5 ? '+' : ''}`).join(' ou ');

  function listView(s, v) {
    const futureIds = new Map((v?.future?.opcoes ?? []).map((o) => [o.pokeId, o]));
    return (v?.r?.opcoes ?? []).map((o) => {
      const f = futureIds.get(o.pokeId);
      return {
        id: o.pokeId,
        name: o.nome ?? s.name(o.pokeId),
        level: o.hunt?.nivel ?? null,
        open: !!o.liberada,
        pass: !!o.passa,
        futurePass: !!f?.passa,
        xpH: o.liberada ? Math.round(Number(o.valor) || 0) : f ? Math.round(Number(f.valor) || 0) : null,
        vsBest: o.liberada ? o.contraMelhor ?? null : f?.contraMelhor ?? null,
        needs: (o.liberada ? o.minEst : f?.minEst) ?? null,
      };
    });
  }

  /** A cartela `i`: `{ view, action }`, com `action` o pedido a mandar agora (ou nada). */
  async function planCard(s, i) {
    const c = s.state.cartelas[i] ?? null;
    const complete = !!c && c.pk != null && !!c.bonus && !!c.est;
    if (complete && !s.ledger.atPick[i]) {
      s.ledger.atPick[i] = (c.n ?? [0, 0, 0]).slice();
      saveLedger(s.ledger);
    } else if (!complete && s.ledger.atPick[i]) {
      s.ledger.atPick[i] = null;
      saveLedger(s.ledger);
    }
    const view = {
      i,
      unlocked: i < s.unlocked,
      regions: s.regions[i] ?? null,
      bonus: c?.bonus ?? null,
      est: c?.est ?? null,
      pk: c?.pk ?? null,
      pkName: c?.pk != null ? s.name(c.pk) : null,
      n: c?.n ?? [0, 0, 0],
      nextCost: (c?.n ?? [0, 0, 0]).map((n) => s.cost(n)),
      spent: cardSpent(s, c),
      chaseSpent: [chaseSpent(s, i, c, 2), chaseSpent(s, i, c, 1)],
      list: [],
      status: '',
      done: false,
    };
    if (i >= s.unlocked) return { view: { ...view, status: 'bloqueada (o deck não gasta diamantes)', done: true } };
    if (i > 0 && !config.useCard2) return { view: { ...view, status: 'fora do auto prey (painel)', done: true } };

    if (!c?.bonus || !c.lista?.length) {
      let want = null;
      if (config.regionMode === 'fixed') want = config.regions;
      else if (config.regionMode === 'auto') {
        const r = await regionRanking(s, i);
        ranking = r;
        want = r?.[0]?.chance > 0 ? r[0].regions : null;
      }
      if (want && !sameRegions(s.regions[i], want)) {
        const why = config.regionMode === 'auto' ? ` (${pct(ranking[0].chance)} de a grátis já passar)` : '';
        return { view: { ...view, status: `trocando as regiões para ${regionsLabel(want)}` }, action: send({ t: 'prey.regioes', cartela: i, regioes: want }, `cartela ${i + 1}: regiões ${regionsLabel(want)}${why}`) };
      }
      return { view: { ...view, status: 'roletada grátis' }, action: send({ t: 'prey.roletar', cartela: i, categoria: 'tudo', dia: s.day, n: 0 }, `cartela ${i + 1}: roletada grátis em ${regionsLabel(s.regions[i])}`) };
    }

    if (complete) return planChase(s, i, c, view);

    const v = await verdictOf(s, i, c);
    view.list = listView(s, v);
    if (!v) return { view: { ...view, status: 'a /hunt não calculou esta cartela agora' } };
    const now = `${BONUS_NAMES[c.bonus]} ${stars(c.est)}`;
    const pass = (v.r.opcoes ?? []).filter((o) => o.passa).sort((a, b) => b.valor - a.valor);
    if (pass.length) {
      const o = pass[0];
      if (!c.lista.includes(o.pokeId)) return { view: { ...view, status: `${o.nome} passa, mas não está na lista do jogo` } };
      const gain = o.contraMelhor != null ? ` (${o.contraMelhor >= 0 ? '+' : ''}${pct(o.contraMelhor)} contra a melhor hunt normal)` : '';
      return {
        view: { ...view, status: `escolhendo ${o.nome}` },
        action: send({ t: 'prey.escolher', cartela: i, dia: s.day, pk: o.pokeId }, `cartela ${i + 1}: escolher ${o.nome} com ${now}${gain}`),
      };
    }
    const later = (v.future?.opcoes ?? []).filter((o) => o.passa).sort((a, b) => b.valor - a.valor);
    if (later.length) {
      const o = later[0];
      return { view: { ...view, status: `esperando o nível ${o.hunt?.nivel ?? v.future.level}: ${o.nome} passa com ${now} (≈)` } };
    }
    const targets = {};
    const candidates = [...(v.r.opcoes ?? []).filter((o) => o.liberada), ...(v.future?.opcoes ?? [])];
    for (const o of candidates) {
      for (const b of config.repairBonuses) {
        const e = Number(o.minEst?.[b]);
        if (e >= 1 && e <= config.repairMaxStars) targets[b] = Math.min(targets[b] ?? 9, e);
      }
    }
    let blocked = null;
    if (Object.keys(targets).length) {
      const fix = repairRoll(s, i, c, targets);
      if (fix.roll) {
        const label = `${fix.roll.action.label}, atrás de ${targetsText(targets)} (${pct(fix.chance)} por roletada)`;
        return { view: { ...view, status: `nenhuma passa com ${now}; atrás de ${targetsText(targets)}` }, action: { ...fix.roll.action, label } };
      }
      blocked = fix.blocked;
    }
    const list = paidRoll(s, i, c, 'pokemon', 'search');
    if (list.ok) {
      const why = blocked ? `daria com ${targetsText(targets)}, mas ${blocked}` : 'nenhuma opção passa nem com os bônus e estrelas aceitos';
      return { view: { ...view, status: `${why}: lista nova` }, action: { ...list.action, label: `${list.action.label}: ${why}` } };
    }
    const why = blocked && blocked !== list.why ? `${blocked}; ${list.why}` : list.why;
    return { view: { ...view, status: `nenhuma passa com ${now} e ${why}: fica sem escolha, revejo quando o nível ou o pokémon mudar` } };
  }

  /** A cartela escolhida: as metas do painel, cada uma com o seu teto por cartela. */
  function planChase(s, i, c, view) {
    const picked = `${view.pkName} · ${BONUS_NAMES[c.bonus]} ${stars(c.est)}`;
    const notes = [];
    if (config.chaseStars.on && c.est < config.chaseStars.min) {
      const left = config.chaseStars.budgetM * M - chaseSpent(s, i, c, 2);
      const roll = paidRoll(s, i, c, 'estrelas', 'chase', left);
      if (roll.ok) {
        const label = `${roll.action.label}: meta ${stars(config.chaseStars.min)}+ (${pct(starsAtLeast(s, config.chaseStars.min))} por roletada)`;
        return { view: { ...view, status: `${picked}; atrás de ${stars(config.chaseStars.min)}+` }, action: { ...roll.action, label } };
      }
      notes.push(`meta ${stars(config.chaseStars.min)}+: ${roll.why}`);
    }
    if (config.chaseBonus.on && config.chaseBonus.bonuses.length && !config.chaseBonus.bonuses.includes(c.bonus)) {
      const left = config.chaseBonus.budgetM * M - chaseSpent(s, i, c, 1);
      const roll = paidRoll(s, i, c, 'bonus', 'chase', left);
      const want = config.chaseBonus.bonuses.map((b) => BONUS_NAMES[b]).join(' ou ');
      if (roll.ok) {
        const label = `${roll.action.label}: meta ${want}`;
        return { view: { ...view, status: `${picked}; atrás de ${want}` }, action: { ...roll.action, label } };
      }
      notes.push(`meta ${want}: ${roll.why}`);
    }
    return { view: { ...view, status: `escolhida: ${picked}${notes.length ? ` (${notes.join('; ')})` : ''}`, done: true } };
  }

  /** As cartelas em ordem: a 2 só é vista quando a 1 não tem nada a mandar (a escolha da 1 muda a régua da 2). */
  async function plan(s) {
    s.ledger = ledger(s.day);
    const views = [];
    let action = null;
    const count = Math.max(2, s.state.cartelas.length);
    for (let i = 0; i < count; i++) {
      if (action) {
        views.push(cards[i] ?? { i, unlocked: i < s.unlocked, status: `esperando a cartela ${i}`, list: [] });
        continue;
      }
      const p = await planCard(s, i);
      views.push(p.view);
      action = p.action ?? null;
    }
    return { views, action };
  }

  // ---- a volta de cada segundo ------------------------------------------------------------------------

  function wait(text) {
    situation = 'waiting';
    reason = text;
  }

  async function step() {
    const s = await context();
    if (!s) return wait('a /hunt ainda está lendo a conta');
    if (error) error = null;
    lastSig = signature();
    lastStepAt = Date.now();
    if (seenDay !== s.day) {
      if (seenDay) {
        const delay = Math.round(STAGGER_MIN + Math.random() * (STAGGER_MAX - STAGGER_MIN));
        actAfter = Date.now() + delay;
        refusals.clear();
        note(`o dia do Prey virou (${s.day}): começo em ${Math.round(delay / 1000)} s`);
      }
      seenDay = s.day;
    }
    if (Date.now() < actAfter) {
      lastSig = '';
      return wait('o dia do Prey virou: começo em instantes');
    }
    const { views, action } = await plan(s);
    cards = views;
    // Com o painel aberto, as regiões aparecem mesmo com a cartela de hoje já roletada.
    if (detail && !ranking) ranking = await regionRanking(s, 0);
    if (action) return execute(action);
    lastSim = '';
    const active = views.filter((v) => v.unlocked && !(v.i > 0 && !config.useCard2));
    situation = active.every((v) => v.done) ? 'done' : 'waiting';
    reason = active.map((v) => `cartela ${v.i + 1}: ${v.status}`).join(' · ') || 'nenhuma cartela liberada';
  }

  function execute(a) {
    const key = JSON.stringify(a.msg);
    if ((refusals.get(key) ?? 0) >= REFUSALS_MAX) {
      holdUntil = Date.now() + RECHECK;
      return wait(`o jogo recusou ${REFUSALS_MAX} vezes ${a.label}: tento de novo em 5 min`);
    }
    if (config.simulate) {
      situation = 'simulating';
      reason = `simulação: ${a.label}`;
      if (lastSim !== key) note(`simulação (não mandei): ${a.label}`);
      lastSim = key;
      return;
    }
    lastSim = '';
    const before = rawState();
    socket.send(JSON.stringify(a.msg));
    inflight = { ...a, key, sentAt: Date.now(), before };
    situation = 'working';
    reason = `${a.label}: pedido enviado`;
    note(a.label);
  }

  async function tick() {
    const now = Date.now();
    if (!config?.on) {
      inflight = null;
      situation = 'off';
      if (detail && preview && !busy) await runPreview();
      return;
    }
    if (socket?.readyState !== 1) return wait('esperando o jogo conectar');
    if (inflight) {
      if (now - inflight.sentAt < REPLY_WAIT) return;
      note(`sem resposta do jogo para ${inflight.label}: confiro de novo`);
      inflight = null;
      lastSig = '';
    }
    if (settle) {
      if (now < settle.until && rawState() === settle.before) return;
      settle = null;
      lastSig = '';
    }
    if (now < holdUntil || busy) return;
    if (!startAt) startAt = now + FIRST_ACT;
    if (now < startAt) return wait('primeira olhada em instantes');
    if (signature() === lastSig && now - lastStepAt < RECHECK && !preview) return;
    preview = false;
    busy = true;
    try {
      await step();
    } catch (err) {
      error = String(err?.message || err);
      if (error !== MISSING) note(`não calculei o Prey: ${error}`);
      lastStepAt = Date.now();
      lastSig = signature();
    } finally {
      busy = false;
    }
  }

  /** Desligado, com o painel aberto: as cartelas e as regiões só para mostrar. */
  async function runPreview() {
    if (!hunt()?.calculo?.pronto?.()) return;
    busy = true;
    preview = false;
    try {
      const d = await evaluate();
      cards = d.cards;
      error = null;
    } catch (err) {
      error = String(err?.message || err);
    } finally {
      busy = false;
    }
  }

  /** A decisão de agora, sem mandar nada: as cartelas, as regiões e o próximo pedido. */
  async function evaluate() {
    const s = await context();
    if (!s) return { ready: false, reason: 'a /hunt ainda está lendo a conta' };
    if (!config) config = normalize({});
    const { views, action } = await plan(s);
    ranking = await regionRanking(s, 0);
    return {
      ready: true,
      day: s.day,
      gold: s.gold,
      unlocked: s.unlocked,
      cards: views,
      ranking: (ranking ?? []).slice(0, 5),
      next: action ? { label: action.label, msg: action.msg } : null,
    };
  }

  // ---- o deck -----------------------------------------------------------------------------------------

  /** O que veio do deck, campo a campo, dentro do que o script entende (o mesmo do `AutoPreyConfig`). */
  function normalize(c) {
    const int = (v, lo, hi, d) => {
      const n = Math.floor(Number(v));
      return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
    };
    const only = (v, valid, d) => (Array.isArray(v) ? valid.filter((x) => v.includes(x)) : d);
    const regions = only(c.regions, REGIONS, []);
    let regionMode = ['auto', 'fixed', 'keep'].includes(c.regionMode) ? c.regionMode : 'auto';
    if (regionMode === 'fixed' && regions.length < 2) regionMode = 'auto';
    return {
      on: !!c.on,
      simulate: c.simulate !== false,
      regionMode,
      regions,
      useCard2: c.useCard2 !== false,
      maxListRolls: int(c.maxListRolls, 0, 10, 3),
      maxBonusRolls: int(c.maxBonusRolls, 0, 10, 3),
      maxStarRolls: int(c.maxStarRolls, 0, 10, 3),
      repairBonuses: only(c.repairBonuses, BONUSES, ['dano', 'spawn']),
      repairMaxStars: int(c.repairMaxStars, 1, 5, 3),
      dailyCapM: int(c.dailyCapM, 0, 100000, 50),
      reserveM: int(c.reserveM, 0, 1000000, 0),
      nearLevels: int(c.nearLevels, 0, 1000, 100),
      chaseStars: { on: !!c.chaseStars?.on, min: int(c.chaseStars?.min, 2, 5, 4), budgetM: int(c.chaseStars?.budgetM, 0, 100000, 10) },
      chaseBonus: {
        on: !!c.chaseBonus?.on,
        bonuses: only(c.chaseBonus?.bonuses, BONUSES, ['dano', 'captura', 'spawn']),
        budgetM: int(c.chaseBonus?.budgetM, 0, 100000, 10),
      },
    };
  }

  function configure(c) {
    if (!c || typeof c !== 'object') return false;
    const next = normalize(c);
    if (next.on !== !!config?.on) {
      note(next.on ? `auto prey ligado${next.simulate ? ' (simulação)' : ''}` : 'auto prey desligado');
      error = null;
    } else if (next.on && next.simulate !== config.simulate) {
      note(next.simulate ? 'simulação ligada: não manda nada' : 'simulação desligada: manda os pedidos');
    }
    config = next;
    lastSig = '';
    lastSim = '';
    preview = true;
    return true;
  }

  function setDetail(on) {
    detail = !!on;
    if (detail) preview = true;
    return true;
  }

  const brief = (v) => ({
    i: v.i,
    unlocked: !!v.unlocked,
    status: v.status ?? '',
    pkName: v.pkName ?? null,
    bonus: v.bonus ?? null,
    est: v.est ?? null,
    done: !!v.done,
  });

  /** O que o deck mostra no cabeçalho da conta (e, com o painel aberto, as cartelas inteiras e as regiões). */
  function summary() {
    const s = {
      configured: !!config,
      on: !!config?.on,
      simulate: config?.simulate ?? true,
      connected: socket?.readyState === 1,
      day: seenDay,
      detail,
      state: !config?.on ? 'off' : error ? 'error' : situation,
      reason: error ?? (!config?.on ? 'desligado' : reason),
      cards: cards.map(brief),
      log: log.slice(-30),
    };
    if (detail) Object.assign(s, { cardsDetail: cards, ranking: (ranking ?? []).slice(0, 5), evaluating: busy });
    return s;
  }

  Object.defineProperty(window, '__deckAutoPrey', { value: Object.freeze({ configure, summary, evaluate, detail: setDetail }) });
  setInterval(() => { tick().catch((err) => { error = String(err?.message || err); }); }, 1000);
})();
