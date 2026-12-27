// O market.js e o server-data.js num jogo de mentira: socket, relógio e timers falsos, e o Sniper (falso ou o real).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const script = (name) => fs.readFileSync(new URL("../src-tauri/scripts/" + name, import.meta.url), "utf8");
const MARKET = script("market.js");
const RULES = script("server-data.js");
const SNIPER = script("sniper.js");

function harness({ realSniper = false } = {}) {
  let clock = 100_000;
  let seq = 0;
  const timers = new Map();
  const sent = [];
  const calls = [];
  const status = { configured: true, on: true, scanner: false, pending: 0 };
  const elements = new Set();
  class FakeDate extends Date {
    static now() {
      return clock;
    }
  }
  class FakeSocket {
    readyState = 1;
    listeners = [];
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
    Date: FakeDate,
    URL,
    Promise,
    console,
    location: { href: "https://pokeidle.io/app", host: "pokeidle.io", origin: "https://pokeidle.io" },
    document: { getElementById: (id) => (elements.has(id) ? {} : null) },
    setTimeout: (fn, ms = 0) => {
      const id = ++seq;
      timers.set(id, { at: clock + ms, fn });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => 0,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    __TAURI_INTERNALS__: { invoke: async (cmd, args) => calls.push({ cmd, args }) },
  };
  page.window = page;
  page.top = page;
  vm.createContext(page);
  if (realSniper) vm.runInContext(SNIPER, page);
  else page.__deckSniper = { summary: () => status };
  vm.runInContext(RULES, page);
  vm.runInContext(MARKET, page);
  const socket = new page.WebSocket("wss://pokeidle.io/ws");
  socket.emit({ t: "welcome", tabelaTipos: { GRASS: 2 }, estado: { nick: "privado", gold: 999 }, nick: "privado", token: "secret" });

  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  const advance = async (ms) => {
    const end = clock + ms;
    for (;;) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      clock = next[1].at;
      timers.delete(next[0]);
      next[1].fn();
      await flush();
    }
    clock = end;
    await flush();
  };
  // A resposta do jogo a um `market.listar`: a vitrine, como o cliente espera (gradeEsperadaDoMercado).
  const reply = (overrides = {}) =>
    socket.emit({
      t: "market",
      aba: "vitrine",
      ordem: "baratos",
      pagina: 0,
      moeda: "gold",
      total: 1,
      porPagina: 30,
      private: "not forwarded",
      linhas: [
        {
          id: 42,
          preco: 100,
          moeda: "gold",
          vendedor: "private",
          ficha: { nome: "Venusaur", speciesId: 3, shiny: true, level: 5000, ivs: { hp: 32, secret: "no" }, caughtBy: "private" },
        },
      ],
      ...overrides,
    });
  return { page, socket, status, elements, sent, calls, flush, advance, reply };
}

const filter = { tipo: "pokemon", ordem: "baratos", moeda: "gold", soShiny: true, elementos: ["GRASS"], nivelMin: "2500" };

test("O MCP manda uma leitura só; os filtros vão e o anúncio volta limpo", async () => {
  const g = harness();
  assert.equal(g.page.__deckMarket.ready(), true);
  const req = g.page.__deckMarket.list(filter);
  await g.flush();
  assert.equal(g.sent.length, 1);
  assert.equal(g.sent[0].t, "market.listar");
  assert.equal(g.sent[0].tipo, "pokemon");
  assert.equal(g.sent[0].ordem, "baratos");
  assert.equal(g.sent[0].nivelMin, "2500");
  assert.deepEqual(g.sent[0].elementos, ["GRASS"]);
  assert.equal(g.sent[0].soShiny, true);
  g.reply({ pagina: 1 }); // outra página não resolve
  g.reply({ moeda: "orb" }); // outra moeda não resolve
  g.reply({ aba: "item" }); // os anúncios de um item não são a vitrine
  g.reply();
  const result = JSON.parse(JSON.stringify(await req));
  assert.deepEqual(result, {
    total: 1,
    pagina: 0,
    porPagina: 30,
    listings: [{ id: 42, preco: 100, moeda: "gold", ficha: { nome: "Venusaur", speciesId: 3, level: 5000, shiny: true, ivs: { hp: 32 } } }],
  });
});

test("Pedido de item vira pedido de pokémon", async () => {
  const g = harness();
  const req = g.page.__deckMarket.list({ ...filter, tipo: "item" });
  await g.flush();
  assert.equal(g.sent[0].tipo, "pokemon");
  g.reply();
  await req;
});

test("Consultora e compra pendente do Sniper bloqueiam; nada é mandado", async () => {
  const g = harness();
  g.status.scanner = true;
  await assert.rejects(g.page.__deckMarket.list(filter), /busy with Sniper/);
  g.status.scanner = false;
  g.status.pending = 1;
  await assert.rejects(g.page.__deckMarket.list(filter), /busy with Sniper/);
  g.status.pending = 0;
  g.status.configured = false;
  await assert.rejects(g.page.__deckMarket.list(filter), /busy with Sniper/);
  assert.equal(g.sent.length, 0);
});

test("Com o Mercado do jogo aberto a conta não consulta", async () => {
  const g = harness();
  g.elements.add("cm-lista");
  assert.equal(g.page.__deckMarket.ready(), false);
  await assert.rejects(g.page.__deckMarket.list(filter), /Market screen/);
  assert.equal(g.sent.length, 0);
});

test("O Mercado aberto no meio da consulta cancela a espera", async () => {
  const g = harness();
  const req = g.page.__deckMarket.list(filter);
  const rejected = assert.rejects(req, /Market screen/);
  await g.flush();
  g.elements.add("cm-lista");
  g.reply();
  await rejected;
});

test("Atividade manual no Mercado não é bloqueada nem tomada pela resposta do MCP", async () => {
  const g = harness();
  const req = g.page.__deckMarket.list(filter);
  const rejected = assert.rejects(req, /interrupted/);
  await g.flush();
  g.socket.send(JSON.stringify({ t: "market.listar", ordem: "recentes" }));
  await rejected;
  assert.equal(g.sent.length, 2);
  assert.equal(g.sent[1].ordem, "recentes");
});

test("Espera pelo menos cinco segundos depois de uma consulta normal ao Mercado", async () => {
  const g = harness();
  g.socket.send(JSON.stringify({ t: "market.listar", ordem: "recentes" }));
  const req = g.page.__deckMarket.list(filter);
  await g.flush();
  await g.advance(4999);
  assert.equal(g.sent.length, 1);
  await g.advance(1);
  assert.equal(g.sent.length, 2);
  g.reply();
  await req;
});

test("Depois da resposta, o pedido do MCP não marca mais respostas como dele", async () => {
  const g = harness();
  const req = g.page.__deckMarket.list(filter);
  await g.flush();
  const answer = { t: "market", aba: "vitrine", ordem: "baratos", pagina: 0, moeda: "gold", linhas: [] };
  assert.equal(g.page.__deckMarket.isBridgeResponse(answer), true);
  g.reply();
  await req;
  assert.equal(g.page.__deckMarket.isBridgeResponse(answer), false);
});

test("As regras guardadas não têm dados da conta nem tokens", () => {
  const g = harness();
  const snapshot = JSON.parse(JSON.stringify(g.page.__deckServerData.snapshot()));
  assert.deepEqual(snapshot.values, { tabelaTipos: { GRASS: 2 } });
});

test("Sniper promovido no meio da consulta não transforma os anúncios do MCP em ordens de compra", async () => {
  const g = harness({ realSniper: true });
  const config = { on: true, scanner: false, ownNicks: [], rules: [{ id: "test", on: true, kind: "pokemon", maxGold: 1000, qty: 0 }] };
  g.page.__deckSniper.configure(config);
  const req = g.page.__deckMarket.list(filter);
  const rejected = assert.rejects(req, /busy with Sniper/);
  await g.flush();
  g.page.__deckSniper.configure({ ...config, scanner: true });
  g.reply();
  await rejected;
  await g.flush();
  assert.equal(g.calls.filter((x) => x.cmd === "sniper_order").length, 0);
  assert.equal(g.sent.filter((x) => x.t === "market.comprar").length, 0);
});
