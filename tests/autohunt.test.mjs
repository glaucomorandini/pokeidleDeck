// O autohunt.js num jogo de mentira: socket falso, extensão /hunt falsa (ranking controlado) e relógio falso.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SOURCE = fs.readFileSync(new URL("../src-tauri/scripts/autohunt.js", import.meta.url), "utf8");
const T0 = 1_800_000_000_000;

const row = (slug, xp, extra = {}) => ({ slug, nome: slug.toUpperCase(), liberada: true, inviavel: false, xpPokemonH: xp, ...extra });

function game({ eu = { huntSlug: "a" }, linhas = [row("a", 100), row("b", 102)], extension = true, ctx = {}, interno = {} } = {}) {
  let clock = T0;
  let tickFn = null;
  const sent = [];
  const analyses = [];
  class FakeDate extends Date {
    static now() {
      return clock;
    }
  }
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
      sent.push(JSON.parse(data));
    }
    emit(message) {
      for (const listener of this.listeners) listener({ data: JSON.stringify(message) });
    }
  }
  const pih = {
    eu,
    linhas,
    throws: false,
    calculo: {
      pronto: () => true,
      eu: () => pih.eu,
      pkAtivo: () => ({ id: 1, stats: {} }),
      contexto: () => ({ ...ctx, eu: pih.eu }),
      opcoes: () => ({ ordem: "ouro", soLiberadas: false, regiao: "kanto" }),
    },
    carregarJogo: async () => ({}),
    engine: {
      _interno: interno,
      analisar: (pk, context, options) => {
        analyses.push(options);
        if (pih.throws) throw new Error("quebrou");
        return { linhas: pih.linhas };
      },
    },
  };
  const page = {
    WebSocket: FakeSocket,
    Date: FakeDate,
    location: { href: "https://pokeidle.io/app", host: "pokeidle.io" },
    URL,
    setInterval: (f) => {
      tickFn = f;
    },
  };
  page.window = page;
  page.top = page;
  if (extension) page.__pokeidleHunt = pih;
  vm.createContext(page);
  vm.runInContext(SOURCE, page);
  const socket = new page.WebSocket("wss://pokeidle.io/ws");
  socket.emit({ t: "estado", estado: { servidorAgora: T0 } });
  const deck = page.__deckAutoHunt;
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  /** Avança o relógio segundo a segundo, rodando o tique de cada um. */
  const run = async (seconds) => {
    for (let i = 0; i < seconds; i++) {
      clock += 1000;
      tickFn();
      await flush();
    }
  };
  const switches = () => sent.filter((m) => m.t === "hunt.select");
  return { deck, socket, pih, sent, analyses, run, switches, now: () => clock };
}

test("Desligado: não calcula nem manda nada", async () => {
  const g = game();
  g.deck.configure({ on: false, checkMinutes: 5 });
  await g.run(400);
  assert.equal(g.sent.length, 0);
  assert.equal(g.analyses.length, 0);
  assert.equal(g.deck.summary().state, "off");
});

test("Empate fica; qualquer ganho troca com um único hunt.select", async () => {
  const tie = game({ linhas: [row("b", 100), row("a", 100)] });
  tie.deck.configure({ on: true, checkMinutes: 5 });
  await tie.run(30);
  assert.equal(tie.analyses.length, 1, "a primeira checagem roda ~20 s depois");
  assert.equal(tie.switches().length, 0);
  assert.equal(tie.deck.summary().state, "hunting");
  assert.match(tie.deck.summary().reason, /rende o mesmo/);

  // O caso da Delibird (451,1 mi) contra a Forretress (462,2 mi), e um ganho bem menor que isso.
  for (const [now, best] of [[451.1e6, 462.2e6], [100, 100.1]]) {
    const g = game({ linhas: [row("a", now), row("b", best)] });
    g.deck.configure({ on: true, checkMinutes: 5 });
    await g.run(21);
    assert.deepEqual(g.switches(), [{ t: "hunt.select", slug: "b" }], `${now} → ${best}`);
  }

  const at = game({ linhas: [row("a", 100), row("b", 102)] });
  at.deck.configure({ on: true, checkMinutes: 5 });
  await at.run(21);
  assert.deepEqual(at.switches(), [{ t: "hunt.select", slug: "b" }]);
  at.pih.eu = { huntSlug: "b" };
  await at.run(60);
  assert.equal(at.switches().length, 1, "entrou: não pede de novo");
  assert.match(at.deck.summary().log.join("\n"), /entrou em B/);
  assert.equal(at.analyses[0].ordem, "xp");
  assert.equal(at.analyses[0].soLiberadas, true);
});

test("Só considera hunts liberadas e viáveis", async () => {
  const g = game({ linhas: [row("x", 999, { liberada: false }), row("y", 900, { inviavel: true }), row("a", 100), row("b", 150)] });
  g.deck.configure({ on: true, checkMinutes: 5 });
  await g.run(21);
  assert.deepEqual(g.switches().map((m) => m.slug), ["b"]);
});

test("Em combate (centroLivreEm no futuro): espera a trava abrir", async () => {
  const g = game({ eu: { huntSlug: "a", centroLivreEm: T0 + 60_000 } });
  g.deck.configure({ on: true, checkMinutes: 5 });
  await g.run(40);
  assert.equal(g.switches().length, 0);
  assert.equal(g.deck.summary().state, "switching");
  assert.match(g.deck.summary().reason, /em combate/);
  await g.run(19);
  assert.equal(g.switches().length, 0);
  await g.run(2);
  assert.equal(g.switches().length, 1, "sai assim que a trava abre");
});

test("Logo depois de entrar numa área (trocaLivreEm): espera o jogo liberar", async () => {
  const g = game();
  g.deck.configure({ on: true, checkMinutes: 5 });
  g.socket.emit({ t: "batalha", ev: [{ k: "hunt", nome: "A", trocaLivreEm: T0 + 90_000 }] });
  await g.run(60);
  assert.equal(g.switches().length, 0);
  assert.match(g.deck.summary().reason, /liberar a troca/);
  await g.run(29);
  assert.equal(g.switches().length, 0);
  await g.run(2);
  assert.equal(g.switches().length, 1, "sai assim que o jogo libera");
});

test("Recusa com params.s: espera o pedido e tenta de novo, sem pedir mais de uma vez a cada 5 s", async () => {
  const g = game();
  g.deck.configure({ on: true, checkMinutes: 5 });
  await g.run(21);
  assert.equal(g.switches().length, 1);
  g.socket.emit({ t: "erro", chave: "mapa.travaCombate", params: { s: 12 } });
  await g.run(12);
  assert.equal(g.switches().length, 1);
  await g.run(2);
  assert.equal(g.switches().length, 2);
  // Sem resposta nenhuma, repete no máximo a cada 5 s.
  await g.run(3);
  assert.equal(g.switches().length, 2);
  await g.run(2);
  assert.equal(g.switches().length, 3);
});

test("Hunt atual fora do ranking: vai para a melhor", async () => {
  const g = game({ eu: { huntSlug: "evento" } });
  g.deck.configure({ on: true, checkMinutes: 5 });
  await g.run(21);
  assert.deepEqual(g.switches().map((m) => m.slug), ["b"]);
});

test("Fora de hunt comum (Centro, Safari, Torre, arena, Místico, Casa): não mexe", async () => {
  const places = [
    { huntSlug: "a", noCentro: true },
    { huntSlug: "a", safari: { dentro: true } },
    { huntSlug: "a", torre: { andar: 3 } },
    { huntSlug: "a", boss: { arena: { key: "x" } } },
    { huntSlug: "a", mistico: { key: "m" } },
    { huntSlug: "a", casa: { dentro: true } },
    { huntSlug: null },
  ];
  for (const eu of places) {
    const g = game({ eu });
    g.deck.configure({ on: true, checkMinutes: 5 });
    await g.run(400);
    assert.equal(g.sent.length, 0, JSON.stringify(eu));
    assert.equal(g.deck.summary().state, "away", JSON.stringify(eu));
  }
});

test("Saiu da hunt com a troca pendente: cancela", async () => {
  const g = game({ eu: { huntSlug: "a", centroLivreEm: T0 + 600_000 } });
  g.deck.configure({ on: true, checkMinutes: 5 });
  await g.run(21);
  assert.equal(g.deck.summary().state, "switching");
  g.pih.eu = { huntSlug: "a", noCentro: true };
  await g.run(5);
  assert.equal(g.deck.summary().pending, null);
  assert.equal(g.switches().length, 0);
});

test("Sem a extensão, ou com o ranking quebrando: avisa e não manda nada", async () => {
  const missing = game({ extension: false });
  missing.deck.configure({ on: true, checkMinutes: 5 });
  await missing.run(400);
  assert.equal(missing.sent.length, 0);
  assert.equal(missing.deck.summary().state, "error");

  const broken = game();
  broken.pih.throws = true;
  broken.deck.configure({ on: true, checkMinutes: 5 });
  await broken.run(30);
  assert.equal(broken.sent.length, 0);
  assert.equal(broken.deck.summary().state, "error");
  assert.match(broken.deck.summary().reason, /quebrou/);
});

test("evaluate devolve a decisão sem mandar nada", async () => {
  const g = game();
  const d = await g.deck.evaluate();
  assert.equal(d.decision, "switch");
  assert.equal(d.best.slug, "b");
  assert.equal(d.current.slug, "a");
  assert.equal(Math.round(d.gainPct), 2);
  assert.equal(g.sent.length, 0);
});

test("Nunca manda nada além de hunt.select (nem desistir, nem ir ao Centro)", async () => {
  const g = game();
  g.deck.configure({ on: true, checkMinutes: 1 });
  for (let i = 0; i < 5; i++) {
    await g.run(70);
    g.socket.emit({ t: "erro", chave: "hunt.trocaEspera", params: { s: 3 } });
  }
  assert.ok(g.sent.length > 0);
  assert.ok(g.sent.every((m) => m.t === "hunt.select"), JSON.stringify(g.sent));
});

test("O resumo só muda quando muda algo (o deck redesenha o cabeçalho a cada mudança)", async () => {
  const idle = game({ linhas: [row("a", 100), row("b", 90)] });
  idle.deck.configure({ on: true, checkMinutes: 5 });
  await idle.run(30);
  const before = JSON.stringify(idle.deck.summary());
  await idle.run(60);
  assert.equal(JSON.stringify(idle.deck.summary()), before, "caçando, sem checagem no meio");

  const waiting = game({ eu: { huntSlug: "a", centroLivreEm: T0 + 600_000 } });
  waiting.deck.configure({ on: true, checkMinutes: 5 });
  await waiting.run(25);
  const held = JSON.stringify(waiting.deck.summary());
  await waiting.run(30);
  assert.equal(JSON.stringify(waiting.deck.summary()), held, "esperando a trava de combate");
});

// ---- os objetivos ----------------------------------------------------------------------------------------

const ON = (extra = {}) => ({ on: true, checkMinutes: 5, ...extra });
const SPECIES = { 1: ["NORMAL"], 2: ["FIRE"], 3: ["FIRE"], 4: ["FIRE", "FLYING"], 5: ["WATER"] };
const STEPS = [{ abates: 25_000, bp: 5 }, { abates: 50_000, bp: 15 }, { abates: 100_000, bp: 50 }];
const bpOf = (k) => (k >= 100_000 ? 50 : k >= 50_000 ? 15 : k >= 25_000 ? 5 : 0);
const CTX = {
  especies: new Map(Object.entries(SPECIES).map(([id, t]) => [Number(id), { type1: t[0], type2: t[1] }])),
  ritmo: { tetosDeCaptura: {} },
  mod: {
    bestiario: {
      BESTIARIO_DEGRAUS: STEPS,
      especiesDoBestiario: () => Object.entries(SPECIES).map(([id, tipos]) => ({ chave: Number(id), pokeId: Number(id), tipos })),
      bpDaEspecie: bpOf,
      bonusPorTipo: (list, killsOf) => {
        const out = {};
        for (const e of list) for (const t of e.tipos) out[t] = (out[t] ?? 0) + bpOf(killsOf(e.chave) ?? 0);
        return out;
      },
    },
  },
};
// Cada hunt com uma espécie (o caso comum) e abates/h próprios.
const huntRow = (slug, pokeId, xp, extra = {}) => row(slug, xp, { kph: 1000, hunt: { slug, especies: [{ pokeId, pontos: 15 }] }, ...extra });
const INTERNO = {
  capturaDoJogador: () => ({ origem: "bolsa", bola: { catchRate: 100 }, multCaptura: 1, consts: { teto: 0.1 } }),
  chanceNoCorpo: () => 0.01,
  preyDoJogador: () => [],
};

test("Ouro/h e Shiny/h escolhem pela métrica certa", async () => {
  const gold = game({ linhas: [row("a", 100, { ouroH: 10 }), row("b", 90, { ouroH: 20 })] });
  gold.deck.configure(ON({ goal: "gold" }));
  await gold.run(21);
  assert.deepEqual(gold.switches().map((m) => m.slug), ["b"]);

  const none = game({ linhas: [row("a", 100), row("b", 90)] });
  none.deck.configure(ON({ goal: "shiny" }));
  await none.run(30);
  assert.equal(none.switches().length, 0);
  assert.match(none.deck.summary().reason, /shiny/);

  const shiny = game({ linhas: [row("a", 100, { shinyH: 0.001 }), row("b", 90, { shinyH: 0.002 }), row("c", 80, { shinyH: 0.0015 })] });
  shiny.deck.configure(ON({ goal: "shiny" }));
  await shiny.run(21);
  assert.deepEqual(shiny.switches().map((m) => m.slug), ["b"]);
});

test("Bestiário por abates/h: só espécies do tipo que ainda não chegaram nos 100 mil", async () => {
  const eu = { huntSlug: "a", pokedex: { 3: { k: 100_000 } } };
  const linhas = [huntRow("a", 1, 500), huntRow("b", 2, 100, { kph: 900 }), huntRow("c", 3, 90, { kph: 2000 }), huntRow("d", 4, 80, { kph: 800 })];
  const g = game({ eu, linhas, ctx: CTX });
  g.deck.configure(ON({ goal: "bestiary", bestiaryType: "FIRE", bestiaryFocus: "kills" }));
  await g.run(21);
  assert.deepEqual(g.switches().map((m) => m.slug), ["b"], "c já tem os 100 mil; b mata mais que d");
});

test("Bestiário por XP/h: a de mais XP entre as hunts do tipo", async () => {
  const linhas = [huntRow("a", 1, 500), huntRow("b", 2, 100), huntRow("d", 4, 120), huntRow("e", 5, 300)];
  const g = game({ eu: { huntSlug: "a", pokedex: {} }, linhas, ctx: CTX });
  g.deck.configure(ON({ goal: "bestiary", bestiaryType: "FIRE", bestiaryFocus: "xp" }));
  await g.run(21);
  assert.deepEqual(g.switches().map((m) => m.slug), ["d"]);
});

test("Top Catch: pede a lista da semana e vai para a hunt com espécie que falta", async () => {
  const eu = { huntSlug: "a", pokedex: {}, topCatch: { s: "2026-12-06", n: 2 }, automation: { autoBallSemParar: true } };
  const linhas = [huntRow("a", 1, 500), huntRow("b", 2, 400, { kph: 3000 }), huntRow("c", 3, 100, { kph: 1000 })];
  const g = game({ eu, linhas, ctx: CTX, interno: INTERNO });
  g.deck.configure(ON({ goal: "topCatch", topCatchFocus: "species" }));
  await g.run(21);
  assert.deepEqual(g.sent, [{ t: "topcatch.pedir" }], "sem a lista, pede antes de decidir");
  // A semana já tem as espécies 1 e 2: só a 3 (hunt c) falta.
  g.socket.emit({ t: "topCatch", s: "2026-12-06", e: [[1, 10], [2, 30]], n: 2 });
  await g.run(10);
  assert.deepEqual(g.switches().map((m) => m.slug), ["c"]);
  assert.equal(g.sent.filter((m) => m.t === "topcatch.pedir").length, 1);
});

test("Top Catch sem bola na automação do jogo: não troca e diz por quê", async () => {
  const eu = { huntSlug: "a", pokedex: {}, topCatch: { s: "2026-12-06", n: 0, ini: true }, automation: {} };
  const g = game({ eu, linhas: [huntRow("a", 1, 500), huntRow("b", 2, 400)], ctx: CTX, interno: INTERNO });
  g.deck.configure(ON({ goal: "topCatch" }));
  await g.run(30);
  assert.equal(g.switches().length, 0);
  assert.match(g.deck.summary().reason, /Throw Nonstop/);
});

test("Com o painel aberto o resumo leva o ranking e o Bestiário; sem ele, não", async () => {
  const linhas = [huntRow("a", 1, 500), huntRow("b", 2, 100)];
  const g = game({ eu: { huntSlug: "a", pokedex: { 2: { k: 30_000 } } }, linhas, ctx: CTX });
  g.deck.configure({ on: false, checkMinutes: 5, goal: "bestiary", bestiaryType: "FIRE" });
  assert.equal("top" in g.deck.summary(), false);
  g.deck.detail(true);
  await g.run(2);
  const s = g.deck.summary();
  assert.equal(s.state, "off");
  assert.deepEqual(s.top.map((x) => x.slug), ["b"], "desligado, o painel ainda mostra o ranking");
  const fire = s.bestiary.find((x) => x.type === "FIRE");
  assert.deepEqual([fire.bonusPct, fire.withBonus, fire.total], [0.05, 1, 3]);
  assert.equal(g.sent.length, 0);
});

test("Trocar o objetivo refaz o ranking na hora", async () => {
  const g = game({ linhas: [row("a", 100, { ouroH: 10 }), row("b", 90, { ouroH: 20 })] });
  g.deck.configure(ON({ goal: "xp" }));
  await g.run(30);
  assert.equal(g.switches().length, 0, "em XP/h, a já é a melhor");
  g.deck.configure(ON({ goal: "gold" }));
  await g.run(2);
  assert.deepEqual(g.switches().map((m) => m.slug), ["b"], "sem esperar os 5 min");
  assert.match(g.deck.summary().log.join("\n"), /objetivo: ouro\/h/);
});

test("O Prey do dia mudou (o auto prey escolheu): refaz o ranking na hora", async () => {
  const prey = (pk) => ({ dia: "2027-01-15", cartelas: [pk ? { lista: [pk], pk, bonus: "dano", est: 2 } : null, null] });
  const g = game({ eu: { huntSlug: "a", automation: { prey: prey(null) } }, linhas: [row("a", 100), row("b", 90)] });
  g.deck.configure({ on: true, checkMinutes: 15 });
  await g.run(21);
  assert.equal(g.analyses.length, 1);
  await g.run(60);
  assert.equal(g.analyses.length, 1, "sem mudança, espera a checagem");
  g.pih.eu = { ...g.pih.eu, automation: { prey: prey(7) } };
  g.pih.linhas = [row("a", 100), row("b", 180)];
  await g.run(2);
  assert.equal(g.analyses.length, 2);
  assert.deepEqual(g.switches(), [{ t: "hunt.select", slug: "b" }]);
  assert.match(g.deck.summary().log.join("\n"), /Prey do dia mudou/);
});
