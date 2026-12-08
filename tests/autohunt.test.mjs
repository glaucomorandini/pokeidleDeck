// O autohunt.js num jogo de mentira: socket falso, extensão /hunt falsa (ranking controlado) e relógio falso.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SOURCE = fs.readFileSync(new URL("../src-tauri/scripts/autohunt.js", import.meta.url), "utf8");
const T0 = 1_800_000_000_000;

const row = (slug, xp, extra = {}) => ({ slug, nome: slug.toUpperCase(), liberada: true, inviavel: false, xpPokemonH: xp, ...extra });

function game({ eu = { huntSlug: "a" }, linhas = [row("a", 100), row("b", 102)], extension = true } = {}) {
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
      contexto: () => ({}),
      opcoes: () => ({ ordem: "ouro", soLiberadas: false, regiao: "kanto" }),
    },
    carregarJogo: async () => ({}),
    engine: {
      analisar: (pk, ctx, options) => {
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
