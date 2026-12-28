// O export.js num jogo de mentira: socket falso, Mercado aberto ou fechado, e o deck chamando team/marketStart/marketStatus.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SOURCE = fs.readFileSync(new URL("../src-tauri/scripts/export.js", import.meta.url), "utf8");

const FILTER = {
  t: "market.listar", tipo: "pokemon", moeda: "gold", busca: "", ordem: "baratos", criterios: [], elementos: ["FIRE"],
  tiposUnidos: true, categoria: "", soShiny: false, soP5: false, soMega: false, soLendario: false, soTmElemental: false,
  soTmAoe: false, semOutland: false, nivelMin: "100", nivelMax: "", notaMin: "", notaMax: "", precoMin: "", precoMax: "",
  pagina: 0, especieId: 0,
};

const pokemon = (id, extra = {}) => ({
  id, nome: `Poke${id}`, speciesId: id, level: 150, potencia: 3, quality: 1.05, shiny: false, tipos: ["FIRE"],
  ivs: { hp: 30, atk: 31, def: 20, spAtk: 10, spDef: 15, speed: 32 },
  stats: { hp: 900, atk: 800, def: 700, spAtk: 600, spDef: 500, speed: 400 }, poder: 12345, maxHp: 10800, ...extra,
});

const listing = (id, preco, extra = {}) => ({
  id: 9000 + id, tipo: "pokemon", preco, moeda: "gold", qtd: 1, expiraEm: 1767225600000, vendedor: "VendedorSecreto",
  vendedorId: 777, ficha: { ...pokemon(id), nota: 6.25 }, ...extra,
});

function game({ open = true, bridge = false } = {}) {
  const timers = [];
  const sent = [];
  const state = { open };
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
  const page = {
    WebSocket: FakeSocket,
    location: { href: "https://pokeidle.io/app", host: "pokeidle.io" },
    URL,
    setTimeout: (f, ms) => {
      const timer = { f, ms, done: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      if (timer) timer.done = true;
    },
    document: { getElementById: (id) => (id === "cm-lista" && state.open ? {} : null) },
  };
  page.window = page;
  page.top = page;
  if (bridge) page.__deckMarket = {}; // a ponte do MCP ligada (o market.js na página)
  vm.createContext(page);
  vm.runInContext(SOURCE, page);
  const socket = new page.WebSocket("wss://pokeidle.io/ws");
  socket.emit({
    t: "welcome",
    multShinyStats: 3,
    maxEquipe: 5,
    estado: { cheio: true, nick: "MeuNickSecreto", gold: 123456789, pokemons: [] },
  });
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  // Roda o próximo timer pendente (o próximo pedido de página, a volta à página, o fim do toast).
  const tick = async () => {
    const timer = timers.find((t) => !t.done);
    if (!timer) return null;
    timer.done = true;
    timer.f();
    await flush();
    return timer;
  };
  // A tela do Mercado pede o filtro (como o jogo faz) e o servidor responde.
  const screen = (request) => socket.send(JSON.stringify(request));
  const respond = (request, linhas, { total = 100, porPagina = 2 } = {}) =>
    socket.emit({ t: "market", aba: "vitrine", ordem: request.ordem, moeda: request.moeda, pagina: request.pagina, porPagina, total, linhas });
  const deck = page.__deckExport;
  // O que o deck vê: o valor passa por JSON, como no `call_async`.
  const call = async (f) => JSON.parse(JSON.stringify(await f()));
  return { deck, call, socket, sent, state, tick, flush, screen, respond, timers };
}

test("o time sai do estado remontado, na ordem do slot, sem nada da conta", async () => {
  const g = game();
  g.socket.emit({
    t: "estado",
    estado: { cheio: true, nick: "MeuNickSecreto", gold: 123456789, pokemons: [pokemon(1, { slot: 1 }), pokemon(2, { slot: 0 }), pokemon(3)] },
  });
  g.socket.emit({
    t: "estado",
    estado: { pkMud: [pokemon(4, { slot: 2, apelido: "Chef|ão" })], pkParcial: [{ id: 1, level: 200 }], pkFora: [2] },
  });
  const { text, count } = await g.call(() => g.deck.team());
  assert.equal(count, 2);
  const rows = text.split("\n").filter((l) => /^\| \d/.test(l));
  assert.equal(rows.length, 2);
  assert.match(rows[0], /^\| 2 \| Poke1 \|/);
  assert.match(rows[0], /\| 200 \|/);
  assert.match(rows[1], /^\| 3 \| Chef\/ão \(Poke4\) \|/);
  assert.match(text, /30\/31\/20\/10\/15\/32/);
  assert.match(text, /## Como o jogo calcula/);
  assert.match(text, /Shiny: ×3/);
  assert.doesNotMatch(text, /MeuNickSecreto|123,456,789|123456789/);
});

test("sem pokémon no time, avisa", async () => {
  const g = game();
  const result = await g.call(() => g.deck.team());
  assert.match(result.error, /time/);
});

test("página atual: copia a resposta que a tela já tem, sem pedir nada", async () => {
  const g = game();
  g.screen(FILTER);
  g.respond(FILTER, [listing(1, 100), listing(2, 120, { tipo: "pokemon", ficha: { ...pokemon(2), nota: 7.5, apelido: "a|b" } })]);
  const before = g.sent.length;
  assert.deepEqual(await g.call(() => g.deck.marketStart({ mode: "current" })), { ok: true });
  await g.flush();
  assert.equal(g.sent.length, before);
  const status = await g.call(() => g.deck.marketStatus(true));
  assert.equal(status.state, "done");
  assert.equal(status.count, 2);
  assert.match(status.text, /Mercado da Comunidade do PokeIdle \(2 pokémon\)/);
  assert.match(status.text, /ordem: mais baratos primeiro · moeda: ouro · tipos: FIRE · nível ≥ 100/);
  assert.match(status.text, /a\/b \(Poke2\)/);
  assert.match(status.text, /\| 100 \| ouro \|/);
  assert.doesNotMatch(status.text, /VendedorSecreto|9001|777/);
  // Depois de entregue, o texto não sai de novo.
  assert.deepEqual(await g.call(() => g.deck.marketStatus(true)), { state: "copied", page: 1, of: 1, count: 2, note: null });
});

test("as respostas do Sniper e da ponte do MCP não viram o filtro da tela", async () => {
  const g = game({ bridge: true });
  const sniper = { t: "market.listar", tipo: "pokemon", ordem: "recentes", moeda: "", busca: "", criterios: [], elementos: [] };
  g.socket.send(JSON.stringify(sniper));
  g.respond({ ...sniper, pagina: 0 }, [listing(5, 1)]);
  assert.equal((await g.call(() => g.deck.marketInfo())).ready, false);
  g.state.open = false;
  g.screen({ ...FILTER, ordem: "recentes", moeda: "" }); // a ponte só consulta com o Mercado fechado
  g.respond({ ...FILTER, ordem: "recentes", moeda: "" }, [listing(6, 1)]);
  g.state.open = true;
  assert.equal((await g.call(() => g.deck.marketInfo())).ready, false);
  assert.match((await g.call(() => g.deck.marketStart({ mode: "current" }))).error, /lista de anúncios/);
});

test("primeiras N páginas: o mesmo pedido da tela, só com outra página, e volta à página de antes", async () => {
  const g = game();
  const onPage1 = { ...FILTER, pagina: 1 };
  g.screen(onPage1);
  g.respond(onPage1, [listing(3, 130), listing(4, 140)]);
  const before = g.sent.length;
  assert.deepEqual(await g.call(() => g.deck.marketStart({ mode: "pages", pages: 3 })), { ok: true });

  await g.tick(); // pede a página 0 (a 1 é a que a tela já mostra)
  assert.equal(g.sent.length, before + 1);
  assert.deepEqual(g.sent.at(-1), { ...FILTER, pagina: 0 });
  g.respond({ ...FILTER, pagina: 0 }, [listing(1, 100), listing(2, 120)]);
  await g.flush();

  const next = await g.tick(); // a página 2, depois da pausa
  assert.ok(next.ms > 2000, `pausa de ${next.ms} ms`);
  assert.deepEqual(g.sent.at(-1), { ...FILTER, pagina: 2 });
  g.respond({ ...FILTER, pagina: 2 }, [listing(5, 150)]);
  await g.flush();

  await g.tick(); // volta à página 1
  assert.deepEqual(g.sent.at(-1), onPage1);
  assert.equal(g.sent.length, before + 3);

  const status = await g.call(() => g.deck.marketStatus(true));
  assert.equal(status.state, "done");
  assert.equal(status.count, 5);
  assert.match(status.text, /lidas: páginas 1, 2, 3/);
  const prices = status.text.split("\n").filter((l) => /^\| \d/.test(l)).map((l) => l.split(" | ").at(-3));
  assert.deepEqual(prices, ["100", "120", "130", "140", "150"]);
});

test("até o preço: na ordem do mais barato, para na página que passa do teto e guarda só os de até X", async () => {
  const g = game();
  g.screen(FILTER);
  g.respond(FILTER, [listing(1, 100), listing(2, 120)]);
  await g.call(() => g.deck.marketStart({ mode: "price", maxPrice: 150 }));
  await g.tick();
  assert.deepEqual(g.sent.at(-1), { ...FILTER, pagina: 1 });
  g.respond({ ...FILTER, pagina: 1 }, [listing(3, 140), listing(4, 200)]);
  await g.flush();
  await g.tick(); // volta à página 0
  assert.deepEqual(g.sent.at(-1), FILTER);
  assert.equal(g.sent.filter((m) => m.pagina === 2).length, 0);
  const status = await g.call(() => g.deck.marketStatus(true));
  assert.equal(status.count, 3);
  assert.match(status.text, /Só os de até 150 ouro: 3 de 4 anúncios lidos/);
  assert.doesNotMatch(status.text, /\| 200 \|/);
});

test("até o preço pede o filtro numa moeda só", async () => {
  const g = game();
  const both = { ...FILTER, moeda: "" };
  g.screen(both);
  g.respond(both, [listing(1, 100)]);
  assert.match((await g.call(() => g.deck.marketStart({ mode: "price", maxPrice: 150 }))).error, /ouro ou gemas/);
});

test("mexer no Mercado no meio da cópia para e entrega o parcial, sem voltar a página", async () => {
  const g = game();
  g.screen(FILTER);
  g.respond(FILTER, [listing(1, 100), listing(2, 120)]);
  await g.call(() => g.deck.marketStart({ mode: "pages", pages: 5 }));
  await g.tick(); // pede a página 1
  const other = { ...FILTER, elementos: ["WATER"] };
  g.screen(other);
  await g.flush();
  const sends = g.sent.length;
  while (await g.tick());
  assert.equal(g.sent.length, sends);
  const status = await g.call(() => g.deck.marketStatus(true));
  assert.equal(status.state, "done");
  assert.equal(status.count, 2);
  assert.match(status.text, /Atenção: a cópia parou porque o Mercado mudou na tela/);
});

test("sem resposta do jogo, para com o que leu", async () => {
  const g = game();
  g.screen(FILTER);
  g.respond(FILTER, [listing(1, 100)]);
  await g.call(() => g.deck.marketStart({ mode: "pages", pages: 2 }));
  await g.tick(); // pede a página 1
  await g.tick(); // o tempo de espera acaba
  const status = await g.call(() => g.deck.marketStatus(true));
  assert.equal(status.state, "done");
  assert.match(status.text, /o jogo não respondeu à página 2/);
});

test("com o Mercado fechado ou opções inválidas, recusa", async () => {
  const g = game({ open: false });
  assert.match((await g.call(() => g.deck.marketStart({ mode: "current" }))).error, /abra o Mercado/);
  g.state.open = true;
  g.screen(FILTER);
  g.respond(FILTER, [listing(1, 100)]);
  assert.match((await g.call(() => g.deck.marketStart({ mode: "pages", pages: 21 }))).error, /de 1 a 20/);
  assert.match((await g.call(() => g.deck.marketStart({ mode: "price", maxPrice: 0 }))).error, /preço/);
  assert.match((await g.call(() => g.deck.marketStart({ mode: "tudo" }))).error, /modo/);
});

test("cancelar não entrega texto e volta a página", async () => {
  const g = game();
  const onPage2 = { ...FILTER, pagina: 2 };
  g.screen(onPage2);
  g.respond(onPage2, [listing(1, 100)]);
  await g.call(() => g.deck.marketStart({ mode: "pages", pages: 5 }));
  await g.tick(); // pede a página 0
  assert.deepEqual(await g.call(() => g.deck.marketCancel()), { ok: true });
  while (await g.tick());
  assert.deepEqual(g.sent.at(-1), onPage2);
  const status = await g.call(() => g.deck.marketStatus(true));
  assert.equal(status.state, "cancelled");
  assert.equal(status.text, undefined);
});

test("o atualizar do Mercado (as leituras dentro de `pedidos`) também vale como pedido da tela", async () => {
  const g = game();
  g.socket.send(JSON.stringify({ t: "market.atualizar", pedidos: [FILTER] }));
  g.respond(FILTER, [listing(1, 100)]);
  const info = await g.call(() => g.deck.marketInfo());
  assert.equal(info.ready, true);
  assert.equal(info.total, 100);
  assert.equal(info.pages, 50);
  assert.match(info.filter, /moeda: ouro/);
});
