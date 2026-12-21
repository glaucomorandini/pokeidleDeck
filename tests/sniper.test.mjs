// O sniper.js num jogo de mentira: socket falso, relógio e timers falsos, e o deck (invoke) gravando o que recebe.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SOURCE = fs.readFileSync(new URL("../src-tauri/scripts/sniper.js", import.meta.url), "utf8");
const T0 = 1_800_000_000_000;

function game() {
  let clock = T0;
  let seq = 0;
  const timers = [];
  let interval = null;
  const sent = [];
  const calls = [];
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
  const page = {
    WebSocket: FakeSocket,
    Date: FakeDate,
    location: { href: "https://pokeidle.io/app", host: "pokeidle.io", origin: "https://pokeidle.io" },
    URL,
    Promise,
    setTimeout: (fn, ms = 0) => {
      const id = ++seq;
      timers.push({ id, at: clock + ms, fn });
      return id;
    },
    clearTimeout: (id) => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
    setInterval: (fn, ms) => {
      interval = { fn, ms, next: clock + ms };
    },
    fetch: async (url) => ({
      ok: true,
      json: async () =>
        url.endsWith("items-icons.json")
          ? { 50: "site/assets/items/fire_stone.gif" }
          : url.endsWith("items.json")
            ? { items: [{ id: 50, name: "Fire Stone", category: "stone" }, { id: 1, name: "Air Tank", category: "loot" }] }
            : url.endsWith("creatures.json")
              ? { creatures: [{ pokeId: 25, name: "Pikachu" }] }
              : {},
    }),
    __TAURI_INTERNALS__: { invoke: async (cmd, args) => calls.push({ cmd, args }) },
  };
  page.window = page;
  page.top = page;
  vm.createContext(page);
  vm.runInContext("Math.random = () => 0.5", page);
  vm.runInContext(SOURCE, page);
  const socket = new page.WebSocket("wss://pokeidle.io/ws");
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  /** Avança o relógio, disparando os timers e a volta de 250 ms na ordem certa. */
  const advance = async (ms) => {
    const end = clock + ms;
    for (;;) {
      const nextTimer = timers.reduce((m, t) => Math.min(m, t.at), Infinity);
      const next = Math.min(nextTimer, interval ? interval.next : Infinity);
      if (next > end) break;
      clock = next;
      if (interval && interval.next === next) {
        interval.next += interval.ms;
        interval.fn();
      }
      for (const t of timers.filter((x) => x.at <= clock)) {
        timers.splice(timers.indexOf(t), 1);
        t.fn();
      }
      await flush();
    }
    clock = end;
    await flush();
  };
  const orders = () => calls.filter((c) => c.cmd === "sniper_order").map((c) => c.args.order);
  const all = () => calls.filter((c) => c.cmd === "sniper_event").map((c) => c.args.event);
  const events = () => all().filter((e) => e.kind !== "trace");
  const traces = () => all().filter((e) => e.kind === "trace");
  return { deck: page.__deckSniper, socket, sent, calls, advance, orders, events, traces, now: () => clock };
}

const pokeRule = (extra = {}) => ({ id: "r1", on: true, kind: "pokemon", name: "", maxGold: 1000, qty: 0, ...extra });
const itemRule = (extra = {}) => ({ id: "i1", on: true, kind: "item", name: "Fire Stone", itemId: 50, maxGold: 500, qty: 10, ...extra });
const scanner = (rules, extra = {}) => ({ on: true, scanner: true, intervalSecs: 30, ownNicks: ["eu"], rules, ...extra });
const poke = (id, ficha, extra = {}) => ({ id, tipo: "pokemon", preco: 900, moeda: "gold", vendedor: "alguem", compravelEm: T0 + 120_000, ficha: { speciesId: 25, shiny: false, potencia: 3, level: 50, ...ficha }, ...extra });

test("Desligado, ou sem regra: não consulta o Mercado", async () => {
  const off = game();
  off.deck.configure(scanner([pokeRule()], { on: false }));
  await off.advance(120_000);
  assert.equal(off.sent.length, 0);
  const empty = game();
  empty.deck.configure(scanner([]));
  await empty.advance(120_000);
  assert.equal(empty.sent.length, 0);
  const buyer = game();
  buyer.deck.configure(scanner([pokeRule()], { scanner: false }));
  await buyer.advance(120_000);
  assert.equal(buyer.sent.length, 0, "só a consultora consulta");
});

test("A consultora consulta no intervalo, com poucos pedidos", async () => {
  const g = game();
  g.deck.configure(scanner([pokeRule()]));
  await g.advance(2_000);
  assert.deepEqual(g.sent.map((m) => [m.t, m.ordem]), [["market.listar", "recentes"]]);
  await g.advance(30_000);
  assert.deepEqual(g.sent.slice(1).map((m) => [m.t, m.ordem, m.moeda]), [["market.listar", "recentes", ""], ["market.listar", "menor_preco", "gold"]]);
  await g.advance(5 * 60_000);
  const perMinute = g.sent.length / 5.5;
  assert.ok(perMinute <= 4, `${perMinute} pedidos por minuto`);
});

test("Pokémon: casa pelo teto e pelos filtros, uma ordem só por anúncio", async () => {
  const g = game();
  g.deck.configure(scanner([pokeRule({ shiny: true })]));
  await g.advance(1_000);
  const linhas = [poke(7, { shiny: true }), poke(8, { shiny: false }), poke(9, { shiny: true }, { preco: 5000 })];
  g.socket.emit({ t: "market", aba: "vitrine", linhas });
  g.socket.emit({ t: "market", aba: "vitrine", linhas });
  await g.advance(100);
  assert.deepEqual(g.orders().map((o) => o.offerId), ["7"]);
  const o = g.orders()[0];
  assert.deepEqual([o.ruleId, o.price, o.currency, o.qty, o.buyableAt, o.shiny], ["r1", 900, "gold", 1, T0 + 120_000, true]);
});

test("Pokémon: espécie, P5, nível e a ordem das regras", async () => {
  const g = game();
  g.deck.configure(scanner([
    pokeRule({ id: "p5", p5: true }),
    pokeRule({ id: "pika", speciesId: 25, minLevel: 60 }),
    pokeRule({ id: "qualquer", maxGold: 950 }),
  ]));
  await g.advance(1_000);
  g.socket.emit({ t: "market", aba: "vitrine", linhas: [poke(1, { potencia: 5 }), poke(2, { level: 70 }), poke(3, { level: 10 }), poke(4, { speciesId: 26 }, { preco: 999 })] });
  await g.advance(100);
  assert.deepEqual(g.orders().map((o) => [o.offerId, o.ruleId]), [["1", "p5"], ["2", "pika"], ["3", "qualquer"]]);
});

test("Item: pede os anúncios só quando o menor preço cabe no teto", async () => {
  const g = game();
  g.deck.configure(scanner([itemRule(), itemRule({ id: "i2", itemId: 60, maxGold: 0, maxGems: 5 })]));
  await g.advance(1_000);
  assert.deepEqual(g.sent.map((m) => m.t), ["market.itens"]);
  g.socket.emit({ t: "market", aba: "itens", resumo: { 50: { minGold: 400, minOrb: 0 }, 60: { minGold: 10, minOrb: 9 } } });
  await g.advance(3_000);
  assert.deepEqual(g.sent.slice(1), [{ t: "market.item", itemId: 50, moeda: "gold" }], "o item 60 passa do teto em gemas");
  g.socket.emit({ t: "market", aba: "item", itemId: 50, moeda: "gold", linhas: [{ id: 30, preco: 450, moeda: "gold", qtd: 3, vendedor: "x", compravelEm: T0 }, { id: 31, preco: 600, moeda: "gold", qtd: 1, vendedor: "x" }] });
  await g.advance(100);
  assert.deepEqual(g.orders().map((o) => [o.offerId, o.itemId, o.qty, o.name]), [["30", 50, 3, "Fire Stone"]]);
});

test("Anúncio de uma conta do deck não vira ordem", async () => {
  const g = game();
  g.deck.configure(scanner([pokeRule()], { ownNicks: ["Glauquera"] }));
  await g.advance(1_000);
  g.socket.emit({ t: "market", aba: "vitrine", linhas: [poke(5, {}, { vendedor: "glauquera" })] });
  await g.advance(100);
  assert.equal(g.orders().length, 0);
});

test("A consultora manda o catálogo do Mercado (com categoria e ícone) e as espécies, uma vez", async () => {
  const g = game();
  g.socket.emit({ t: "welcome", estado: {}, mercado: { catalogo: [{ id: 50, nome: "Fire Stone", categoria: "stone" }, { id: 900, nome: "Casa Rústica", categoria: "casa" }] } });
  g.deck.configure(scanner([pokeRule()]));
  await g.advance(5_000);
  const catalogs = g.calls.filter((c) => c.cmd === "sniper_catalog");
  assert.equal(catalogs.length, 1);
  const catalog = JSON.parse(JSON.stringify(catalogs[0].args.catalog));
  assert.deepEqual(catalog.items, [
    { id: 50, name: "Fire Stone", category: "stone", icon: "https://pokeidle.io/assets/site/assets/items/fire_stone.gif" },
    { id: 900, name: "Casa Rústica", category: "casa", icon: null },
  ], "só os itens do Mercado (o Air Tank do items.json fica de fora)");
  assert.deepEqual(catalog.species, [{ id: 25, name: "Pikachu" }]);
});

const buyer = (extra = {}) => {
  const g = game();
  g.deck.configure({ on: true, scanner: false, intervalSecs: 30, floorGold: 100, ...extra });
  g.socket.emit({ t: "welcome", estado: { gold: 10_000, orbs: 3, nick: "eu", servidorAgora: T0 } });
  return g;
};
const order = (extra = {}) => ({ offerId: "7", ruleId: "r1", name: "Pikachu", qty: 1, price: 900, currency: "gold", buyableAt: T0 + 60_000, ...extra });

test("A compradora manda um único pedido dentro da janela do sorteio e confirma", async () => {
  const g = buyer();
  assert.equal(g.deck.buy(order()), "scheduled");
  assert.equal(g.deck.buy(order()), "duplicate");
  await g.advance(60_299);
  assert.equal(g.sent.length, 0, "nada antes de liberar");
  await g.advance(2_300);
  assert.deepEqual(g.sent, [{ t: "market.comprar", id: 7, qtd: 1, preco: 900, moeda: "gold" }]);
  const firedAt = T0 + 60_000 + 1_400; // Math.random = 0,5: no meio de 0,3–2,5 s
  assert.ok(g.now() >= firedAt);
  g.socket.emit({ t: "batalha", ev: [{ k: "marketComprado", id: 7, descricao: "Pikachu Lv 50" }] });
  await g.advance(30_000);
  assert.deepEqual(g.events().map((e) => e.kind), ["scheduled", "bought"]);
  assert.equal(g.sent.length, 1, "nunca pede de novo");
});

test("O aviso de que o pedido entrou no sorteio não é recusa: a confirmação depois conta", async () => {
  const g = buyer();
  g.deck.buy(order({ buyableAt: T0 }));
  await g.advance(10);
  g.socket.emit({ t: "erro", chave: "market.sorteio" });
  await g.advance(3_000);
  g.socket.emit({ t: "batalha", ev: [{ k: "marketComprado", id: 7, sorteio: true, descricao: "Pikachu Lv 50" }] });
  await g.advance(30_000);
  assert.deepEqual(g.events().map((e) => e.kind), ["scheduled", "bought"]);
});

test("No sorteio, a recusa do Mercado vale mesmo passados os 5 s", async () => {
  const g = buyer();
  g.deck.buy(order({ buyableAt: T0 }));
  await g.advance(10);
  g.socket.emit({ t: "erro", chave: "market.sorteio" });
  await g.advance(6_000);
  g.socket.emit({ t: "erro", chave: "chat.espera" });
  g.socket.emit({ t: "erro", chave: "market.sorteioPerdeu" });
  await g.advance(10);
  assert.deepEqual(g.events().map((e) => e.kind), ["scheduled", "refused"]);
  assert.match(g.events().at(-1).detail, /perdeu o sorteio/);
});

test("Confirmação que chega depois de \"sem resposta\" ainda conta como compra, uma vez", async () => {
  const g = buyer();
  g.deck.buy(order({ buyableAt: T0 }));
  await g.advance(25_000);
  assert.equal(g.events().at(-1).kind, "noanswer");
  const done = { t: "batalha", ev: [{ k: "marketComprado", id: 7, descricao: "Pikachu Lv 50" }] };
  g.socket.emit(done);
  g.socket.emit(done);
  await g.advance(10);
  assert.deepEqual(g.events().map((e) => e.kind), ["scheduled", "noanswer", "bought"]);
});

test("Confirmação com outro id fica com a última compra enviada há pouco", async () => {
  const g = buyer();
  g.deck.buy(order({ buyableAt: T0 }));
  await g.advance(10);
  g.socket.emit({ t: "erro", chave: "market.sorteio" });
  g.socket.emit({ t: "batalha", ev: [{ k: "marketComprado", id: 99_123, descricao: "1x Fire Stone" }] });
  await g.advance(10);
  assert.deepEqual(g.events().map((e) => e.kind), ["scheduled", "bought"]);
  assert.equal(g.events().at(-1).offerId, "7");
  g.socket.emit({ t: "batalha", ev: [{ k: "marketComprado", id: 99_124, descricao: "outra" }] });
  await g.advance(10);
  assert.equal(g.events().length, 2, "a compra já confirmada não conta de novo");
});

test("Confirmação de fora da janela de 60 s não vira compra do sniper", async () => {
  const g = buyer();
  g.deck.buy(order({ buyableAt: T0 }));
  await g.advance(61_000);
  g.socket.emit({ t: "batalha", ev: [{ k: "marketComprado", id: 99_123, descricao: "compra à mão" }] });
  await g.advance(10);
  assert.deepEqual(g.events().map((e) => e.kind), ["scheduled", "noanswer"]);
});

test("Fim do sorteio (mktSorteio): levou conta, perdeu recusa", async () => {
  const won = buyer();
  won.deck.buy(order({ buyableAt: T0 }));
  await won.advance(10);
  won.socket.emit({ t: "batalha", ev: [{ k: "mktSorteio", id: 7, fase: "fim", ok: true, descricao: "Pikachu" }] });
  await won.advance(10);
  assert.deepEqual(won.events().map((e) => e.kind), ["scheduled", "bought"]);
  const lost = buyer();
  lost.deck.buy(order({ buyableAt: T0 }));
  await lost.advance(10);
  lost.socket.emit({ t: "batalha", ev: [{ k: "mktSorteio", id: 7, fase: "fim", perdeu: true }] });
  await lost.advance(10);
  assert.deepEqual(lost.events().map((e) => e.kind), ["scheduled", "refused"]);
  assert.match(lost.events().at(-1).detail, /perdeu o sorteio/);
});

test("Depois de uma compra, o que o jogo responde vai cru ao deck por 60 s", async () => {
  const g = buyer();
  g.deck.buy(order({ buyableAt: T0 }));
  await g.advance(10);
  g.socket.emit({ t: "erro", chave: "market.sorteio" });
  g.socket.emit({ t: "campo", mobs: [] });
  await g.advance(61_000);
  g.socket.emit({ t: "erro", chave: "chat.espera" });
  const traces = g.traces();
  assert.deepEqual(JSON.parse(JSON.stringify(traces[0].sent)), { t: "market.comprar", id: 7, qtd: 1, preco: 900, moeda: "gold" });
  assert.equal(traces.length, 2, "o pedido e o aviso; nem o campo, nem o que veio depois dos 60 s");
  assert.match(traces[1].data, /market\.sorteio/);
});

// O formato real (sniper-log.jsonl de 18/12/2026): avisos na batalha e a confirmação sem id, com total e moeda.
const aviso = (msg) => ({ t: "batalha", ev: [{ k: "aviso", msg }] });
const comprado = (descricao, total, moeda) => ({ t: "batalha", ev: [{ k: "marketComprado", descricao, total, moeda, sobra: 0, trancado: false }] });

test("Sorteios em paralelo: perdeu fica com a mais antiga, a confirmação com a de mesmo total", async () => {
  const g = buyer();
  g.socket.emit({ t: "estado", estado: { orbs: 5_000 } });
  g.deck.buy(order({ offerId: "3868350", name: "Rock Stone", qty: 4, price: 10, currency: "gold", buyableAt: T0 }));
  await g.advance(500);
  g.socket.emit(aviso("market.sorteio"));
  g.deck.buy(order({ offerId: "3862032", name: "AoE TM Disk Piece", qty: 7, price: 390, currency: "orb", buyableAt: T0 }));
  await g.advance(500);
  g.socket.emit(aviso("market.sorteio"));
  await g.advance(1_000);
  g.socket.emit(comprado("7× AoE TM Disk Piece", 2730, "orb"));
  g.socket.emit(aviso("market.sorteioPerdeu"));
  await g.advance(10);
  const done = g.events().filter((e) => e.kind !== "scheduled").map((e) => [e.offerId, e.kind, e.qty]);
  assert.deepEqual(done, [["3862032", "bought", 7], ["3868350", "refused", 4]]);
  assert.match(g.events().at(-1).detail, /perdeu o sorteio/);
});

test("Lote comprado em parte: conta as unidades pagas", async () => {
  const g = buyer();
  g.socket.emit({ t: "estado", estado: { orbs: 5_000 } });
  g.deck.buy(order({ offerId: "3864743", name: "Mega Stone Fragment", qty: 3, price: 95, currency: "orb", buyableAt: T0 }));
  await g.advance(10);
  g.socket.emit(aviso("market.sorteio"));
  g.socket.emit(comprado("2× Mega Stone Fragment", 190, "orb"));
  await g.advance(10);
  assert.equal(g.events().at(-1).kind, "bought");
  assert.equal(g.events().at(-1).qty, 2);
});

test("Confirmação de outra moeda ou de outro total não vira compra do sniper", async () => {
  const g = buyer();
  g.deck.buy(order({ buyableAt: T0 }));
  await g.advance(10);
  g.socket.emit(comprado("1× Fire Stone", 50, "orb"));
  g.socket.emit(comprado("1× Fire Stone", 1234, "gold"));
  await g.advance(10);
  assert.deepEqual(g.events().map((e) => e.kind), ["scheduled"]);
});

test("Já liberado: compra na hora", async () => {
  const g = buyer();
  g.deck.buy(order({ buyableAt: T0 - 1000 }));
  await g.advance(10);
  assert.equal(g.sent.length, 1);
});

test("Sem saldo acima do piso: não compra", async () => {
  const g = buyer({ floorGold: 9_500 });
  assert.equal(g.deck.buy(order()), "balance");
  await g.advance(70_000);
  assert.equal(g.sent.length, 0);
  assert.match(g.events()[0].detail, /saldo curto/);
  assert.equal(buyer().deck.buy(order({ currency: "orb", price: 5 })), "balance", "3 gemas não pagam 5");
});

test("Recusa logo depois do pedido; com verificação em duas etapas, a conta para", async () => {
  const g = buyer();
  g.deck.buy(order({ buyableAt: T0 }));
  await g.advance(10);
  g.socket.emit({ t: "erro", chave: "tfa.codigoNecessario" });
  await g.advance(10);
  assert.equal(g.events().at(-1).kind, "refused");
  assert.equal(g.deck.buy(order({ offerId: "8" })), "tfa");
  assert.equal(g.sent.length, 1);
  assert.equal(g.deck.summary().tfaBlocked, true);
});

test("Sem confirmação nem recusa: fica como sem resposta", async () => {
  const g = buyer();
  g.deck.buy(order({ buyableAt: T0 }));
  await g.advance(25_000);
  assert.equal(g.events().at(-1).kind, "noanswer");
});
