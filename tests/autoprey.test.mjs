// O autoprey.js num jogo de mentira: socket e servidor falsos (aplicam roletadas e escolhas na cartela), extensão
// /hunt falsa (cada espécie diz com que bônus e estrelas passa) e relógio falso.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SOURCE = fs.readFileSync(new URL("../src-tauri/scripts/autoprey.js", import.meta.url), "utf8");
const T0 = Date.UTC(2027, 0, 15, 12, 0, 0); // 09:00 em Brasília
// O dia do Prey vira às 18:00 de Brasília (21:00 UTC), como o `chaveDoDiaSazonal` do jogo.
const dayOf = (t) => new Date(t + 3 * 3600e3).toISOString().slice(0, 10);
const DAY = dayOf(T0);
const M = 1e6;

/**
 * `species`: id → { nivel, regiao, xp, minEst: { bonus: estrelas } }. Uma opção passa se a conta abre a hunt e as
 * estrelas da cartela alcançam o `minEst` do bônus dela.
 */
function game({ species = {}, level = 1000, gold = 1000 * M, prey = null, unlocked2 = false, regions = [null, null], draws = [], refuse = [] } = {}) {
  let clock = T0;
  let tickFn = null;
  const sent = [];
  const store = new Map();
  class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [clock]));
    }
    static now() {
      return clock;
    }
  }
  const eu = {
    level,
    gold,
    automation: { prey: prey ?? { dia: DAY, cartelas: [null, null] }, preyRegioes: regions, preyCartela2: unlocked2 ? 1 : 0 },
  };
  const hunts = Object.entries(species).map(([id, sp]) => ({ slug: `h${id}`, nome: `Hunt ${id}`, nivel: sp.nivel ?? 1, regiao: sp.regiao ?? "kanto", especies: [{ pokeId: Number(id), pontos: 1 }] }));
  const especies = new Map(Object.keys(species).map((id) => [Number(id), { name: `Poke${id}` }]));
  const card = (i) => {
    const p = eu.automation.prey;
    if (p.dia !== dayOf(clock)) eu.automation.prey = { dia: dayOf(clock), cartelas: [null, null] };
    const cs = eu.automation.prey.cartelas;
    cs[i] ??= { lista: null, pk: null, bonus: null, est: null, n: [0, 0, 0] };
    return cs[i];
  };
  let socket;
  const reply = (m) => setImmediate(() => socket.emit(m));
  const server = (m) => {
    const why = refuse.shift();
    if (why) return reply({ t: "erro", chave: why });
    if (m.t === "prey.regioes") {
      eu.automation.preyRegioes = eu.automation.preyRegioes.slice();
      eu.automation.preyRegioes[m.cartela] = m.regioes;
      return reply({ t: "preyRegioes", cartela: m.cartela, regioes: m.regioes });
    }
    if (m.dia !== dayOf(clock)) return reply({ t: "erro", chave: "prey.diaVirou" });
    const c = card(m.cartela);
    if (m.t === "prey.escolher") {
      c.pk = m.pk;
      return reply({ t: "preyEscolheu", cartela: m.cartela, c: { ...c } });
    }
    if (m.t !== "prey.roletar") return;
    const draw = draws.shift() ?? {};
    if (m.categoria === "tudo") {
      Object.assign(c, { lista: draw.lista, bonus: draw.bonus, est: draw.est, pk: null });
    } else {
      const k = ["pokemon", "bonus", "estrelas"].indexOf(m.categoria);
      if (m.n !== c.n[k]) return reply({ t: "erro", chave: "prey.mudou" });
      eu.gold -= M * 2 ** c.n[k];
      c.n = c.n.slice();
      c.n[k]++;
      if (k === 0) Object.assign(c, { lista: draw.lista, pk: null });
      if (k === 1) c.bonus = draw.bonus;
      if (k === 2) c.est = draw.est;
    }
    eu.automation.prey = { ...eu.automation.prey, cartelas: eu.automation.prey.cartelas.slice() };
    return reply({ t: "preyRoletou", cartela: m.cartela, categoria: m.categoria, c: { ...c } });
  };
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.listeners = [];
    }
    addEventListener(type, listener) {
      if (type === "message") this.listeners.push(listener);
    }
    send(data) {
      const m = JSON.parse(data);
      sent.push(m);
      server(m);
    }
    emit(message) {
      for (const listener of this.listeners) listener({ data: JSON.stringify(message) });
    }
  }
  const effects = () => (eu.automation.prey.dia === dayOf(clock) ? eu.automation.prey.cartelas : [])
    .map((c, cartela) => (c?.pk != null ? { cartela, pk: c.pk, bonus: c.bonus, est: c.est } : null)).filter(Boolean);
  const pih = {
    calculo: {
      pronto: () => true,
      eu: () => eu,
      pkAtivo: () => ({ id: 1, level: 100, stats: {} }),
      contexto: () => ({ eu, hunts }),
      opcoes: () => ({ ordem: "xp" }),
    },
    carregarJogo: async () => ({
      especies,
      mod: {
        sazonal: { chaveDoDiaSazonal: dayOf },
        prey: {
          PREY_CHANCE_ESTRELAS_MIL: [550, 300, 100, 45, 5],
          custoDaRoletada: (n) => M * 2 ** n,
          normalizarPrey: (bruto, dia) => ({ dia, cartelas: [0, 1].map((i) => (bruto?.dia === dia ? bruto.cartelas?.[i] ?? null : null)) }),
          cartelasLiberadas: (a) => (Number(a?.preyCartela2) > 0 ? 2 : 1),
          regioesDasCartelas: (a) => [0, 1].map((i) => a?.preyRegioes?.[i] ?? null),
        },
      },
    }),
    engine: {
      huntsLiberadas: (ctx) => ctx.hunts.filter((h) => h.nivel <= ctx.eu.level),
      analisar: () => ({ linhas: [] }),
      regiaoDoMapa: (h) => h.regiao,
      _interno: { preyDoJogador: effects, bestiarioDoJogador: () => null },
      analisarPrey: (pk, ctx, op, cartela) => {
        const opcoes = cartela.lista.map((id) => {
          const sp = species[id] ?? {};
          const liberada = (sp.nivel ?? 1) <= ctx.eu.level;
          const minEst = liberada ? { ...(sp.minEst ?? {}) } : null;
          const passa = liberada && minEst[cartela.bonus] != null && cartela.est >= minEst[cartela.bonus];
          const valor = liberada ? (sp.xp ?? 100) * (passa ? 2 : 1) : 0;
          return { pokeId: id, nome: `Poke${id}`, hunt: { slug: `h${id}`, nivel: sp.nivel ?? 1 }, liberada, valor, contraMelhor: passa ? 0.1 : -0.1, passa, minEst };
        });
        return { opcoes, melhorSemCartela: null, caminhos: [] };
      },
    },
  };
  const page = {
    WebSocket: FakeSocket,
    Date: FakeDate,
    location: { href: "https://pokeidle.io/app", host: "pokeidle.io" },
    URL,
    setTimeout,
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) },
    setInterval: (f) => {
      tickFn = f;
    },
  };
  page.window = page;
  page.top = page;
  page.__pokeidleHunt = pih;
  vm.createContext(page);
  vm.runInContext(SOURCE, page);
  socket = new page.WebSocket("wss://pokeidle.io/ws");
  socket.emit({ t: "estado", estado: { servidorAgora: T0 } });
  const deck = page.__deckAutoPrey;
  const flush = async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const run = async (seconds) => {
    for (let i = 0; i < seconds; i++) {
      clock += 1000;
      tickFn();
      await flush();
    }
  };
  const cardOf = (i) => (eu.automation.prey.dia === dayOf(clock) ? eu.automation.prey.cartelas[i] : null);
  return { deck, eu, sent, run, card: cardOf, now: () => clock, setClock: (t) => (clock = t), draws, rolls: () => sent.filter((m) => m.t === "prey.roletar") };
}

const ON = { on: true, simulate: false, regionMode: "keep" };
const rolled = (lista, bonus, est, extra = {}) => ({ dia: DAY, cartelas: [{ lista, pk: null, bonus, est, n: [0, 0, 0], ...extra }, null] });

test("Desligado: não manda nada", async () => {
  const g = game({ species: { 1: { minEst: { dano: 1 } } } });
  g.deck.configure({ ...ON, on: false });
  await g.run(120);
  assert.equal(g.sent.length, 0);
  assert.equal(g.deck.summary().state, "off");
});

test("Cartela vazia: escolhe as 2 regiões, faz a roletada grátis e escolhe a opção aprovada", async () => {
  const species = {
    1: { regiao: "hoenn", minEst: { dano: 1 }, xp: 300 },
    2: { regiao: "sinnoh", minEst: { dano: 1, spawn: 1 }, xp: 200 },
    3: { regiao: "kanto" },
    4: { regiao: "johto" },
    5: { regiao: "unova" },
  };
  const g = game({ species, draws: [{ lista: [1, 2, 3], bonus: "dano", est: 1 }] });
  g.deck.configure({ ...ON, regionMode: "auto" });
  await g.run(30);
  assert.deepEqual(g.sent[0], { t: "prey.regioes", cartela: 0, regioes: ["hoenn", "sinnoh"] });
  assert.deepEqual(g.sent[1], { t: "prey.roletar", cartela: 0, categoria: "tudo", dia: DAY, n: 0 });
  assert.deepEqual(g.sent[2], { t: "prey.escolher", cartela: 0, dia: DAY, pk: 1 }, "a de mais XP/h entre as que passam");
  await g.run(10);
  assert.equal(g.sent.length, 3);
  assert.equal(g.deck.summary().state, "done");
  assert.match(g.deck.summary().reason, /escolhida: Poke1 · Dano ★/);
});

test("Regiões: só as que o nível da conta abre, mesmo que uma fechada dilua menos a lista", async () => {
  const species = {
    1: { regiao: "sinnoh", nivel: 1000, minEst: { dano: 1 }, xp: 300 },
    2: { regiao: "kanto" }, 3: { regiao: "kanto" }, 4: { regiao: "kanto" },
    5: { regiao: "johto", nivel: 200 }, 6: { regiao: "johto", nivel: 200 },
    7: { regiao: "hoenn", nivel: 500 }, 8: { regiao: "hoenn", nivel: 500 }, 9: { regiao: "hoenn", nivel: 500 },
    10: { regiao: "kalos", nivel: 10000 },
  };
  const g = game({ species, level: 2300 });
  g.deck.configure({ ...ON, regionMode: "auto" });
  const d = await g.deck.evaluate();
  assert.ok(d.ranking.length, "o ranking das regiões");
  assert.ok(d.ranking.every((r) => !r.regions.includes("kalos")), "Kalos abre no nível 10.000");
  assert.deepEqual([...d.ranking[0].regions], ["johto", "sinnoh"], "a região aberta que menos dilui");
  assert.deepEqual({ ...d.next.msg, regioes: [...d.next.msg.regioes] }, { t: "prey.regioes", cartela: 0, regioes: ["johto", "sinnoh"] });
});

test("Regiões: abaixo do nível de duas regiões, ficam Kanto e Johto", async () => {
  const species = { 1: { regiao: "kanto", minEst: { dano: 1 } }, 2: { regiao: "kalos", nivel: 10000 } };
  const g = game({ species, level: 50 });
  g.deck.configure({ ...ON, regionMode: "auto" });
  const d = await g.deck.evaluate();
  assert.deepEqual(Array.from(d.ranking, (r) => [...r.regions]), [["kanto", "johto"]]);
});

test("Ninguém passa: rola as estrelas quando o bônus de agora serve, e escolhe quando passa", async () => {
  const g = game({ species: { 1: { minEst: { dano: 2 } }, 2: {} }, prey: rolled([1, 2], "dano", 1), draws: [{ est: 3 }] });
  g.deck.configure(ON);
  await g.run(30);
  assert.deepEqual(g.rolls(), [{ t: "prey.roletar", cartela: 0, categoria: "estrelas", dia: DAY, n: 0 }]);
  assert.deepEqual(g.sent.at(-1), { t: "prey.escolher", cartela: 0, dia: DAY, pk: 1 });
  assert.equal(g.eu.gold, 999 * M);
});

test("O bônus errado com estrelas que bastam: rola o bônus", async () => {
  const g = game({ species: { 1: { minEst: { dano: 2 } } }, prey: rolled([1], "defesa", 2), draws: [{ bonus: "dano" }] });
  g.deck.configure(ON);
  await g.run(30);
  assert.deepEqual(g.rolls().map((m) => m.categoria), ["bonus"]);
  assert.equal(g.sent.at(-1).t, "prey.escolher");
});

test("Bônus fora dos aceitos ou estrelas demais: rola a lista", async () => {
  // Só passaria com Defensivo (fora dos aceitos) ou com Dano ★★★★ (acima de 3★).
  const g = game({ species: { 1: { minEst: { defesa: 1, dano: 4 } } }, prey: rolled([1], "spawn", 1), draws: [{ lista: [2] }] });
  g.deck.configure({ ...ON, maxListRolls: 1 });
  await g.run(30);
  assert.deepEqual(g.rolls().map((m) => m.categoria), ["pokemon"]);
  assert.equal(g.sent.filter((m) => m.t === "prey.escolher").length, 0, "nunca escolhe o que não passa");
  assert.match(g.deck.summary().reason, /chegou a 1 roletada da lista/);
  assert.match(g.deck.summary().reason, /fica sem escolha/);
});

test("Limites: roladas por categoria, teto do dia e reserva", async () => {
  const species = { 1: { minEst: { dano: 5 } } };
  // 2 roladas de estrela (1 + 2 mi) e para.
  const a = game({ species, prey: rolled([1], "dano", 1), draws: [{ est: 1 }, { est: 2 }, { est: 3 }] });
  a.deck.configure({ ...ON, repairMaxStars: 5, maxStarRolls: 2, maxListRolls: 0, maxBonusRolls: 0 });
  await a.run(40);
  assert.deepEqual(a.rolls().map((m) => m.n), [0, 1]);
  assert.equal(a.eu.gold, 997 * M);
  // Teto do dia de 2 mi: a segunda (2 mi) passaria do teto.
  const b = game({ species, prey: rolled([1], "dano", 1), draws: [{ est: 1 }, { est: 1 }] });
  b.deck.configure({ ...ON, repairMaxStars: 5, maxStarRolls: 9, maxListRolls: 0, dailyCapM: 2 });
  await b.run(40);
  assert.equal(b.rolls().length, 1);
  assert.match(b.deck.summary().reason, /teto do dia/);
  // Reserva: com 1,5 mi e reserva de 1 mi, nem a primeira (1 mi).
  const c = game({ species, gold: 1.5 * M, prey: rolled([1], "dano", 1) });
  c.deck.configure({ ...ON, repairMaxStars: 5, reserveM: 1 });
  await c.run(40);
  assert.equal(c.rolls().length, 0);
  assert.match(c.deck.summary().reason, /abaixo da reserva/);
});

test("Metas depois da escolha: cada uma com o seu teto, separado do teto da busca", async () => {
  const g = game({
    species: { 1: { minEst: { captura: 1, dano: 1 } } },
    prey: rolled([1], "dano", 2),
    draws: [{ est: 1 }, { est: 3 }, { bonus: "spawn" }, { bonus: "captura" }],
  });
  g.deck.configure({
    ...ON,
    dailyCapM: 0,
    chaseStars: { on: true, min: 4, budgetM: 3 },
    chaseBonus: { on: true, bonuses: ["captura"], budgetM: 3 },
  });
  await g.run(60);
  assert.equal(g.sent[0].t, "prey.escolher");
  // Estrelas: 1 + 2 mi = 3 mi; a terceira (4 mi) passaria do teto. Bônus: 1 + 2 mi, e saiu Capture Boost.
  assert.deepEqual(g.rolls().map((m) => [m.categoria, m.n]), [["estrelas", 0], ["estrelas", 1], ["bonus", 0], ["bonus", 1]]);
  assert.equal(g.card(0).pk, 1);
  assert.equal(g.card(0).bonus, "captura");
  assert.equal(g.card(0).est, 3);
  assert.match(g.deck.summary().reason, /meta ★★★★\+: a próxima \(4 mi\) passaria do teto da meta/);
});

test("Opção de hunt alguns níveis acima: espera o nível sem rolar e escolhe quando abre", async () => {
  const g = game({ level: 1918, species: { 1: { nivel: 2000, minEst: { dano: 1 } }, 2: {} }, prey: rolled([1, 2], "dano", 2) });
  g.deck.configure({ ...ON, nearLevels: 100 });
  await g.run(30);
  assert.equal(g.sent.length, 0);
  assert.match(g.deck.summary().reason, /esperando o nível 2000: Poke1 passa/);
  g.eu.level = 2000;
  await g.run(5);
  assert.deepEqual(g.sent, [{ t: "prey.escolher", cartela: 0, dia: DAY, pk: 1 }]);
});

test("Fora do alcance de níveis: a opção trancada não segura a lista", async () => {
  const g = game({ level: 1500, species: { 1: { nivel: 2000, minEst: { dano: 1 } } }, prey: rolled([1], "dano", 2), draws: [{ lista: [1] }] });
  g.deck.configure({ ...ON, nearLevels: 100, maxListRolls: 1 });
  await g.run(30);
  assert.deepEqual(g.rolls().map((m) => m.categoria), ["pokemon"]);
});

test("Recusa (prey.mudou): relê e manda de novo; o dia virado espera", async () => {
  const g = game({ species: { 1: { minEst: { dano: 2 } } }, prey: rolled([1], "dano", 1), draws: [{ est: 2 }], refuse: ["prey.mudou"] });
  g.deck.configure(ON);
  await g.run(40);
  assert.deepEqual(g.rolls().map((m) => m.n), [0, 0]);
  assert.match(g.deck.summary().log.join("\n"), /recusou .*prey\.mudou/);
  assert.equal(g.sent.at(-1).t, "prey.escolher");
});

test("Virada do dia às 18:00 de Brasília: espera um pouco e começa a cartela nova", async () => {
  const before = Date.UTC(2027, 0, 15, 20, 59, 0);
  const g = game({ species: { 1: { minEst: { dano: 1 } } }, prey: { dia: dayOf(before), cartelas: [{ lista: [1], pk: 1, bonus: "dano", est: 1, n: [0, 0, 0] }, null] }, draws: [{ lista: [1], bonus: "dano", est: 1 }] });
  g.setClock(before);
  g.deck.configure(ON);
  await g.run(40);
  assert.equal(g.sent.length, 0, "o dia de hoje já tem a cartela escolhida");
  await g.run(30);
  assert.equal(g.sent.length, 0, "virou há pouco: espera");
  await g.run(120);
  const next = dayOf(before + 3600e3);
  assert.deepEqual(g.sent.slice(0, 2), [
    { t: "prey.roletar", cartela: 0, categoria: "tudo", dia: next, n: 0 },
    { t: "prey.escolher", cartela: 0, dia: next, pk: 1 },
  ]);
});

test("Simulação: calcula e registra, sem mandar nada", async () => {
  const g = game({ species: { 1: { minEst: { dano: 2 } } }, prey: rolled([1], "dano", 1) });
  g.deck.configure({ ...ON, simulate: true });
  await g.run(60);
  assert.equal(g.sent.length, 0);
  assert.equal(g.deck.summary().state, "simulating");
  assert.match(g.deck.summary().reason, /simulação: cartela 1: rolar as estrelas \(1 mi\)/);
  assert.equal(g.deck.summary().log.filter((l) => /simulação \(não mandei\)/.test(l)).length, 1, "registra uma vez só");
});

test("Cartela 2: trancada fica de fora; liberada, vem depois da 1", async () => {
  const species = { 1: { minEst: { dano: 1 } }, 2: { minEst: { dano: 1 } } };
  const locked = game({ species, prey: rolled([1], "dano", 1) });
  locked.deck.configure(ON);
  await locked.run(30);
  assert.deepEqual(locked.sent.map((m) => m.cartela), [0]);
  assert.match(locked.deck.summary().cards[1].status, /bloqueada/);

  const open = game({ species, unlocked2: true, prey: rolled([1], "dano", 1), draws: [{ lista: [2], bonus: "dano", est: 1 }] });
  open.deck.configure(ON);
  await open.run(40);
  assert.deepEqual(open.sent.map((m) => [m.t, m.cartela]), [["prey.escolher", 0], ["prey.roletar", 1], ["prey.escolher", 1]]);
  assert.equal(open.deck.summary().state, "done");
});

test("evaluate: a decisão e o ranking das regiões, sem mandar nada", async () => {
  const species = { 1: { regiao: "galar", minEst: { dano: 1 } }, 2: { regiao: "paldea", minEst: { spawn: 1 } }, 3: { regiao: "kanto" } };
  const g = game({ species, level: 80000 });
  g.deck.configure({ ...ON, regionMode: "auto" });
  const d = await g.deck.evaluate();
  assert.equal(g.sent.length, 0);
  assert.deepEqual([...d.ranking[0].regions], ["galar", "paldea"]);
  assert.equal(d.next.msg.t, "prey.regioes");
  assert.ok(d.ranking[0].chance > d.ranking.at(-1).chance);
});
