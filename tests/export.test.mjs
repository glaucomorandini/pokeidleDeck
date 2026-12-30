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
const SALES = { t: "market.historicoGlobal", pagina: 0, seq: 4, tipo: "pokemon", busca: "vespi", soShiny: 1, elemento: "BUG" };

const pokemon = (id, extra = {}) => ({
  id, nome: `Poke${id}`, speciesId: id, level: 150, potencia: 3, quality: 1.05, shiny: false, tipos: ["FIRE"],
  ivs: { hp: 30, atk: 31, def: 20, spAtk: 10, spDef: 15, speed: 32 },
  stats: { hp: 900, atk: 800, def: 700, spAtk: 600, spDef: 500, speed: 400 }, poder: 12345, maxHp: 10800, ...extra,
});

const listing = (id, preco, extra = {}) => ({
  id: 9000 + id, tipo: "pokemon", preco, moeda: "gold", qtd: 1, expiraEm: 1767225600000, vendedor: "VendedorSecreto",
  vendedorId: 777, ficha: { ...pokemon(id), nota: 6.25 }, ...extra,
});

const sale = (bruto, extra = {}) => ({
  tipo: "pokemon", em: new Date(2026, 11, 30, 12, 29).getTime(), moeda: "orb", bruto, anterior: 9408,
  vendedor: "VendedorSecreto", comprador: "CompradorSecreto", pokemonId: 1234567,
  ficha: pokemon(4, { nome: "Vespiquen", shiny: true, level: 2133 }), ...extra,
});

function game({ open = true, bridge = false } = {}) {
  const timers = [];
  const sent = [];
  const state = { open, sales: false };
  const history = {
    classList: { contains: (name) => name === "cm-hist-global" },
    querySelector: (selector) => selector.includes('data-idx="0"') ? { textContent: "N 6,332" } : null,
  };
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.listeners = { message: [], close: [] };
    }
    addEventListener(type, listener) {
      this.listeners[type]?.push(listener);
    }
    send(data) {
      sent.push(JSON.parse(data));
    }
    emit(message) {
      for (const listener of this.listeners.message) listener({ data: JSON.stringify(message) });
    }
    close() {
      this.readyState = 3;
      for (const listener of this.listeners.close) listener();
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
    document: { getElementById: (id) => id === "cm-hist-corpo" && state.sales ? history : id === "cm-lista" && state.open ? {} : null },
  };
  page.window = page;
  page.top = page;
  if (bridge) page.__deckMarket = {}; // a ponte do MCP ligada (o market.js na página)
  vm.createContext(page);
  vm.runInContext(SOURCE, page);
  const connect = () => new page.WebSocket("wss://pokeidle.io/ws");
  const socket = connect();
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
    const timer = timers.filter((t) => !t.done).sort((a, b) => a.ms - b.ms)[0];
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
  const salesPage = async ({ seq, pagina }, linhas, temMais = false) => {
    socket.emit({ t: "market", aba: "historicoGlobal", seq, pagina, linhas, temMais });
    await tick();
  };
  const deck = page.__deckExport;
  // O que o deck vê: o valor passa por JSON, como no `call_async`.
  const call = async (f) => JSON.parse(JSON.stringify(await f()));
  return { deck, call, connect, socket, sent, state, tick, flush, screen, respond, salesPage, timers };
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
  const { text, count } = await g.call(() => g.deck.team("active"));
  assert.match(text, /^# Meu time ativo no PokeIdle/);
  assert.deepEqual(g.sent, []);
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

test("PvP consulta a equipe em uso a cada cópia e respeita a ordem dela, mesmo fora dos slots ativos", async () => {
  const g = game();
  g.socket.emit({ t: "estado", estado: { pokemons: [
    pokemon(1, { slot: 0 }), pokemon(2, { slot: 3 }), pokemon(3),
  ] } });
  g.socket.emit({ t: "pvp", time: [1] });
  const first = g.call(() => g.deck.team("pvp"));
  assert.deepEqual(g.sent, [{ t: "pvp.info" }]);
  g.socket.emit({ t: "pvp", emUso: 1, formacoes: [{ slot: 1, ids: [1] }] });
  g.socket.emit({ t: "estado", estado: { pkParcial: [{ id: 3, level: 201 }] } });
  g.socket.emit({ t: "pvp", time: [3, 2], rank: "Secreto" });
  const { text, count } = await first;
  assert.equal(count, 2);
  assert.match(text, /^# Meu time PvP no PokeIdle/);
  assert.match(text, /^\| 1 \| Poke3 .*\| 201 \|.*\n\| 2 \| Poke2 \|/m);
  assert.match(text, /## Como o jogo calcula/);
  assert.doesNotMatch(text, /Poke1|Secreto|123456789/);
  const second = g.call(() => g.deck.team("pvp"));
  g.socket.emit({ t: "pvp", time: [1] });
  assert.match((await second).text, /^\| 1 \| Poke1 \|/m);
  const active = await g.call(() => g.deck.team("active"));
  assert.match(active.text, /^\| 4 \| Poke2 \|/m);
  assert.doesNotMatch(active.text, /Poke3/);
  assert.deepEqual(g.sent, [{ t: "pvp.info" }, { t: "pvp.info" }]);
  assert.equal(await g.tick(), null);
});

test("PvP vazio ou com dados inconsistentes não entrega texto parcial nem substitui pelo ativo", async () => {
  const g = game();
  g.socket.emit({ t: "estado", estado: { pokemons: [pokemon(1, { slot: 0 })] } });
  for (const time of [[], null, [1, 99], [1, 1], "1"]) {
    const copy = g.call(() => g.deck.team("pvp"));
    g.socket.emit({ t: "pvp", time });
    const result = await copy;
    assert.match(result.error, /PvP/);
    assert.equal(result.text, undefined);
  }
});

test("PvP limita a uma consulta por conta e libera nova tentativa após 8 s ou recusa", async () => {
  const a = game();
  const b = game();
  b.socket.emit({ t: "estado", estado: { pokemons: [pokemon(7)] } });
  const first = a.call(() => a.deck.team("pvp"));
  assert.match((await a.deck.team("pvp")).error, /andamento/);
  assert.equal(a.sent.length, 1);
  const other = b.call(() => b.deck.team("pvp"));
  b.socket.emit({ t: "pvp", time: [7] });
  assert.match((await other).text, /Poke7/);
  a.socket.emit({ t: "erro", chave: "market.falhou" });
  assert.equal((await a.tick()).ms, 8000);
  assert.match((await first).error, /demorou/);
  const retry = a.call(() => a.deck.team("pvp"));
  a.socket.emit({ t: "erro", chave: "pvp.falhou" });
  assert.match((await retry).error, /recusou/);
  assert.equal(await a.tick(), null);
});

test("PvP descarta a consulta na reconexão e ignora o socket antigo", async () => {
  const g = game();
  const first = g.call(() => g.deck.team("pvp"));
  const next = g.connect();
  next.emit({ t: "welcome", estado: { cheio: true, pokemons: [pokemon(8)] } });
  assert.match((await first).error, /reconectou/);
  const retry = g.call(() => g.deck.team("pvp"));
  g.socket.emit({ t: "pvp", time: [] });
  g.socket.close();
  next.emit({ t: "pvp", time: [8] });
  assert.match((await retry).text, /Poke8/);
  const last = g.call(() => g.deck.team("pvp"));
  next.close();
  assert.match((await last).error, /desconectou/);
  assert.match((await g.deck.team("pvp")).error, /reconectar/);
  assert.equal(await g.tick(), null);
});

test("Tabela de preços: data e hora da venda, valor bruto, moeda e ficha, sem nomes de jogadores nem ids", async () => {
  const g = game();
  g.screen(FILTER);
  g.respond(FILTER, [listing(1, 150)]);
  g.state.sales = true;
  g.screen(SALES);
  await g.salesPage(SALES, [sale(1750), sale(8999, { moeda: "gold" }), { tipo: "item", descricao: "Poção" }]);
  assert.equal(g.deck.marketInfo(true).ready, true);
  assert.equal(g.deck.marketInfo().total, 100);
  assert.match(g.deck.marketStart({ mode: "price", maxPrice: 1500 }, true).error, /moeda|ouro/);
  assert.equal(g.deck.marketStart({ mode: "current" }, true).ok, true);
  await g.flush();
  assert.equal(g.deck.marketStatus(true).state, "idle");
  const { text, count } = g.deck.marketStatus(true, true);
  assert.equal(count, 2);
  assert.match(text, /Tabela de preços.*2 vendas/);
  assert.match(text, /vespi.*BUG.*só shiny/);
  assert.match(text, /Valor pago \| Moeda \| Data e hora da venda/);
  assert.match(text, /Vespiquen.*sim.*2,133.*6\.332.*900\/800\/700\/600\/500\/400.*1,750 \| gemas \| 30\/12\/2026, 12:29/);
  assert.match(text, /8,999 \| ouro/);
  assert.doesNotMatch(text, /Secreto|1234567|9,408|Expira em|Poção/);
  assert.deepEqual(g.sent, [FILTER, SALES]);
});

test("Tabela de preços: folheia com o filtro original até temMais acabar, depois volta à página inicial", async () => {
  const g = game();
  g.state.sales = true;
  const filter = { ...SALES, pagina: 1, soP5: 1, ordem: "nota" };
  g.screen(filter);
  await g.salesPage(filter, [sale(500)], true);
  assert.equal(g.deck.marketStart({ mode: "pages", pages: 10 }, true).ok, true);
  assert.equal(g.deck.marketCancel().ok, false);
  await g.tick();
  assert.deepEqual(g.sent.at(-1), { ...filter, pagina: 0 });
  await g.salesPage(g.sent.at(-1), [sale(300)], true);
  assert.ok((await g.tick()).ms > 2000);
  assert.deepEqual(g.sent.at(-1), { ...filter, pagina: 2 });
  await g.salesPage(g.sent.at(-1), [sale(600)]);
  const status = g.deck.marketStatus(true, true);
  assert.equal(status.count, 3);
  assert.match(status.text, /300 \| gemas.*\n.*500 \| gemas.*\n.*600 \| gemas/);
  await g.tick();
  assert.deepEqual(g.sent.at(-1), filter);
  assert.equal(await g.tick(), null);
});

test("Tabela de preços: filtra o valor pago na moeda escolhida e para ao superar o teto em ordem crescente", async () => {
  const g = game();
  g.state.sales = true;
  const filter = { ...SALES, moeda: "orb", ordem: "baratos" };
  g.screen(filter);
  await g.salesPage(filter, [sale(800), sale(100, { moeda: "gold" })], true);
  g.deck.marketStart({ mode: "price", maxPrice: 1750 }, true);
  await g.tick();
  await g.salesPage(g.sent.at(-1), [sale(1750), sale(5000)], true);
  const { text, count } = g.deck.marketStatus(true, true);
  assert.equal(count, 2);
  assert.doesNotMatch(text, /100 \| ouro|5,000 \| gemas/);
  await g.tick();
  assert.deepEqual(g.sent.at(-1), filter);
});

test("Tabela de preços: ignora históricos pessoais, filtros antigos e outras abas", async () => {
  const g = game();
  g.state.sales = true;
  g.screen({ ...SALES, tipo: "item" });
  assert.equal(g.deck.marketStart({ mode: "current" }, true).ok, undefined);
  g.screen(SALES);
  g.socket.emit({ t: "market", aba: "historico", seq: SALES.seq, linhas: [sale(999)] });
  g.socket.emit({ t: "market", aba: "historicoGlobal", seq: SALES.seq - 1, linhas: [sale(999)] });
  assert.equal(await g.tick(), null);
  assert.equal(g.deck.marketInfo(true).ready, false);
  await g.salesPage(SALES, [sale(800)], true);
  assert.equal(g.deck.marketStart({ mode: "pages", pages: 5 }, true).ok, true);
  await g.tick();
  g.screen({ ...SALES, seq: 5, busca: "outro" });
  await g.flush();
  const result = g.deck.marketStatus(true, true);
  assert.match(result.note, /mudou/);
  assert.equal(result.count, 1);
  assert.equal(await g.tick(), null);
  g.state.sales = false;
  assert.equal(g.deck.marketInfo(true).open, false);
});

test("Tabela de preços e Mercado entregam o texto só à própria janela mesmo com cópias em sequência", async () => {
  const g = game();
  g.screen(FILTER);
  g.respond(FILTER, [listing(1, 600)]);
  g.state.sales = true;
  const byCode = { ...SALES, busca: "#1234567" };
  g.screen(byCode);
  await g.salesPage(byCode, [sale(800, { ficha: null, descricao: "Espécie sem ficha", em: null })]);
  g.deck.marketStart({ mode: "current" }, true);
  await g.flush();
  g.deck.marketStart({ mode: "current" });
  await g.flush();
  const sales = g.deck.marketStatus(true, true).text;
  assert.match(sales, /1 venda de Pokémon/);
  assert.match(sales, /Espécie sem ficha.*800 \| gemas \| —/);
  assert.doesNotMatch(sales, /1234567|Expira em/);
  const market = g.deck.marketStatus(true).text;
  assert.match(market, /Poke1.*600 \| ouro/);
  assert.doesNotMatch(market, /Espécie sem ficha|Valor pago/);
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
