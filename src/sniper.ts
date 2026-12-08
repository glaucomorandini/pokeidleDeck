import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

type Rule = {
  id: string;
  on: boolean;
  kind: "item" | "pokemon";
  name: string;
  itemId: number;
  speciesId: number | null;
  shiny: boolean;
  p5: boolean;
  minLevel: number;
  maxGold: number | null;
  maxGems: number | null;
  qty: number;
  bought: number;
  account: string | null;
};
type Config = {
  on: boolean;
  simulate: boolean;
  intervalSecs: number;
  scanner: string | null;
  floorGold: number;
  floorGems: number;
  rules: Rule[];
};
type Account = { id: string; name: string; off: boolean; connected: boolean; nick: string | null };
type CatalogItem = { id: number; name: string; category?: string | null; icon?: string | null };
type Catalog = { items: CatalogItem[]; species: { id: number; name: string }[] };
type Scan = { scanner?: boolean; scans?: number; offers?: number; matched?: number; lastScanAt?: number; tfaBlocked?: boolean } | null;
type Order = { offerId?: string; name?: string; qty?: number; price?: number; currency?: string };
type Entry = { at: number; kind: string; accountName?: string; detail?: string; order?: Order };
type Info = { config: Config; accounts: Account[]; scanner: string | null; scan: Scan; catalog: Catalog | null; log: Entry[] };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const n = (v: number) => Math.round(v).toLocaleString("pt-BR");
const money = (v: number | undefined, currency: string | undefined) => `${n(v ?? 0)} ${currency === "orb" ? "gemas" : "ouro"}`;
const time = (at: number) => new Date(at).toLocaleTimeString("pt-BR");
const readCount = (input: HTMLInputElement) => {
  const digits = input.value.replace(/\D/g, "");
  return digits ? Number(digits) : 0;
};

let info: Info | null = null;
let kind: "item" | "pokemon" = "item";
let category = "";
let picked: { id: number; name: string } | null = null;

// As categorias do filtro do Mercado do jogo, na ordem dele.
const CATEGORIES: [string, string][] = [
  ["", "Todas"], ["stone", "Pedras"], ["fragment", "Fragmentos"], ["boss", "Boss Tokens"], ["casa", "Casas"],
  ["bicicleta", "Bicicletas"], ["ticket", "Tickets"],
];
const categoryName = (c: string | null | undefined) => CATEGORIES.find(([k]) => k === c)?.[1] ?? (c ? c[0].toUpperCase() + c.slice(1) : "");
const LIST_MAX = 200;

const KINDS: Record<string, string> = {
  simulated: "Simulado",
  ordered: "Ordem",
  scheduled: "Agendado",
  bought: "Comprado",
  refused: "Recusado",
  noanswer: "Sem resposta",
  ignored: "Ignorado",
};

const accountName = (id: string | null) => info?.accounts.find((a) => a.id === id)?.name ?? "sem conta";

function save(change: (c: Config) => void) {
  if (!info) return;
  const config: Config = structuredClone(info.config);
  change(config);
  info.config = config;
  render();
  invoke("sniper_set", { config });
}

function fillSelect(select: HTMLSelectElement, options: [string, string][], value: string) {
  const same = select.options.length === options.length && options.every(([v, t], i) => select.options[i].value === v && select.options[i].text === t);
  if (!same && document.activeElement !== select) select.replaceChildren(...options.map(([v, t]) => new Option(t, v)));
  if (document.activeElement !== select) select.value = value;
}

/** As categorias (só nos itens), a busca e a lista: um clique escolhe. */
function renderPicker() {
  const items = info?.catalog?.items ?? [];
  const cats = $("cats");
  cats.hidden = kind !== "item";
  if (kind === "item") {
    const present = new Set(items.map((i) => i.category ?? ""));
    const extra = [...present].filter((c) => c && !CATEGORIES.some(([k]) => k === c)).sort();
    const options = [...CATEGORIES.filter(([k]) => !k || present.has(k)), ...extra.map((c): [string, string] => [c, categoryName(c)])];
    cats.replaceChildren(
      ...options.map(([k, label]) => {
        const b = Object.assign(document.createElement("button"), { type: "button", textContent: label });
        b.setAttribute("aria-pressed", String(k === category));
        b.onclick = () => {
          category = k;
          renderPicker();
        };
        return b;
      }),
    );
  }
  const query = $<HTMLInputElement>("search").value.trim().toLowerCase();
  const host = $("pick-list");
  if (!info?.catalog) {
    host.replaceChildren(Object.assign(document.createElement("p"), { className: "info", textContent: "A lista chega quando o sniper liga com uma conta no jogo. Dá para digitar o número (#123)." }));
    return;
  }
  type Row = { id: number; name: string; category?: string | null; icon?: string | null };
  const source: Row[] = kind === "item" ? items.filter((i) => !category || (i.category ?? "") === category) : info.catalog.species;
  const rows = source
    .filter((x) => !query || x.name.toLowerCase().includes(query) || `#${x.id}` === query)
    .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"))
    .slice(0, LIST_MAX);
  if (!rows.length) {
    host.replaceChildren(Object.assign(document.createElement("p"), { className: "info", textContent: "Nada com esse nome." }));
    return;
  }
  host.replaceChildren(
    ...rows.map((x) => {
      const b = Object.assign(document.createElement("button"), { type: "button", className: "pick-row" });
      b.setAttribute("role", "option");
      b.setAttribute("aria-selected", String(picked?.id === x.id));
      if (x.icon) b.append(Object.assign(document.createElement("img"), { src: x.icon, alt: "", loading: "lazy" }));
      b.append(Object.assign(document.createElement("span"), { textContent: x.name }));
      if (kind === "item") b.append(Object.assign(document.createElement("span"), { className: "cat", textContent: categoryName(x.category) }));
      b.onclick = () => {
        picked = { id: x.id, name: x.name };
        $<HTMLInputElement>("search").value = x.name;
        renderPicker();
      };
      return b;
    }),
  );
}

function ruleText(r: Rule): string {
  const caps = [r.maxGold ? `até ${money(r.maxGold, "gold")}` : "", r.maxGems ? `até ${money(r.maxGems, "orb")}` : ""].filter(Boolean).join(" ou ");
  if (r.kind === "item") return `${r.name || `item ${r.itemId}`} · ${caps}`;
  const target = r.speciesId ? r.name || `espécie ${r.speciesId}` : "Qualquer pokémon";
  const filters = [r.shiny && "shiny", r.p5 && "P5", r.minLevel > 0 && `nível ${r.minLevel}+`].filter(Boolean).join(", ");
  return `${target}${filters ? ` (${filters})` : ""} · ${caps}`;
}

function renderRules() {
  const rules = info?.config.rules ?? [];
  $("rules-count").textContent = `${rules.filter((r) => r.on).length} ligadas`;
  const host = $("rules");
  if (!rules.length) {
    host.replaceChildren(Object.assign(document.createElement("p"), { className: "info", textContent: "Nenhuma regra ainda. Crie uma ao lado." }));
    return;
  }
  host.replaceChildren(
    ...rules.map((r, i) => {
      const row = document.createElement("div");
      row.className = `sniper-rule ${r.on ? "" : "off"} ${r.qty > 0 && r.bought >= r.qty ? "done" : ""}`;
      const sw = Object.assign(document.createElement("button"), { type: "button", className: "switch", role: "switch" });
      sw.setAttribute("aria-checked", String(r.on));
      sw.ariaLabel = "Regra ligada";
      sw.onclick = () => save((c) => (c.rules[i].on = !c.rules[i].on));
      const text = document.createElement("div");
      text.className = "sniper-rule-text";
      const title = Object.assign(document.createElement("strong"), { textContent: `${i + 1}. ${ruleText(r)}` });
      const sub = Object.assign(document.createElement("small"), {
        textContent: `${r.kind === "item" ? "Item" : "Pokémon"} · comprou ${n(r.bought)}${r.qty > 0 ? ` de ${n(r.qty)}` : " (sem limite)"} · pela ${accountName(r.account)}`,
      });
      text.append(title, sub);
      const tools = document.createElement("div");
      tools.className = "sniper-rule-tools";
      const tool = (label: string, title: string, disabled: boolean, f: () => void) => {
        const b = Object.assign(document.createElement("button"), { type: "button", textContent: label, title, disabled });
        b.onclick = f;
        return b;
      };
      tools.append(
        tool("↑", "Subir (a primeira regra que casa leva)", i === 0, () => save((c) => c.rules.splice(i - 1, 0, ...c.rules.splice(i, 1)))),
        tool("↓", "Descer", i === rules.length - 1, () => save((c) => c.rules.splice(i + 1, 0, ...c.rules.splice(i, 1)))),
        tool("✕", "Apagar a regra", false, () => save((c) => c.rules.splice(i, 1))),
      );
      row.append(sw, text, tools);
      return row;
    }),
  );
}

function renderFeed() {
  const host = $("feed");
  const log = [...(info?.log ?? [])].reverse().slice(0, 100);
  if (!log.length) {
    host.replaceChildren(Object.assign(document.createElement("p"), { className: "info", textContent: "Nada ainda. Com o sniper ligado, os anúncios que casarem aparecem aqui." }));
    return;
  }
  host.replaceChildren(
    ...log.map((e) => {
      const row = document.createElement("div");
      row.className = `sniper-event ${e.kind}`;
      const o = e.order ?? {};
      const head = Object.assign(document.createElement("strong"), {
        textContent: `${time(e.at)} · ${KINDS[e.kind] ?? e.kind} · ${o.name ?? "?"}${(o.qty ?? 1) > 1 ? ` ×${n(o.qty ?? 1)}` : ""} por ${money(o.price, o.currency)}`,
      });
      const sub = Object.assign(document.createElement("small"), { textContent: [e.accountName && `pela ${e.accountName}`, e.detail].filter(Boolean).join(" · ") });
      row.append(head, sub);
      return row;
    }),
  );
}

function renderScanState() {
  if (!info) return;
  const scan = info.scan;
  const ago = scan?.lastScanAt ? Math.max(0, Math.round((Date.now() - scan.lastScanAt) / 1000)) : null;
  $("scan-state").textContent = info.config.on && scan
    ? `${ago != null ? `última consulta há ${ago} s · ` : ""}${n(scan.offers ?? 0)} anúncios vistos · ${n(scan.matched ?? 0)} casados`
    : "";
}

function render() {
  if (!info) return;
  const c = info.config;
  $("on").setAttribute("aria-checked", String(c.on));
  $<HTMLInputElement>("simulate").checked = c.simulate;
  const banner = $("banner");
  banner.className = `banner ${!c.on ? "" : c.simulate ? "warn" : "ok"}`;
  $("banner-title").textContent = !c.on ? "Sniper desligado" : c.simulate ? "Sniper ligado · simulação" : "Sniper ligado · comprando";
  const scanner = accountName(info.scanner);
  const scan = info.scan;
  $("state").textContent = !c.on
    ? "Ligado, uma conta olha o Mercado e cada regra compra pela conta dela."
    : scan?.tfaBlocked
      ? "Uma conta pede o código da verificação em duas etapas nas compras: desligue esse pedido no jogo para ela comprar."
      : `Consultando pela ${scanner}, a cada ${c.intervalSecs} s${c.simulate ? ". Em simulação: registra o que compraria, sem gastar." : "."}`;
  renderScanState();

  fillSelect($("interval"), [["15", "15 s"], ["30", "30 s"], ["60", "60 s"], ["120", "120 s"]], String(c.intervalSecs));
  const accounts = info.accounts.filter((a) => !a.off);
  fillSelect($("scanner"), [["", "Automática (a 1ª ligada)"], ...accounts.map((a): [string, string] => [a.id, a.name])], c.scanner ?? "");
  fillSelect($("account"), accounts.map((a): [string, string] => [a.id, `${a.name}${a.nick ? ` (${a.nick})` : ""}`]), $<HTMLSelectElement>("account").value || accounts[0]?.id || "");
  for (const [id, value] of [["floor-gold", c.floorGold], ["floor-gems", c.floorGems]] as const) {
    const input = $<HTMLInputElement>(id);
    if (document.activeElement !== input) input.value = n(value);
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>(".mini-tabs button")) b.setAttribute("aria-pressed", String(b.dataset.kind === kind));
  $("poke-filters").hidden = kind !== "pokemon";
  $("search-label").textContent = kind === "item" ? "Item" : "Espécie (vazio = qualquer pokémon)";
  $<HTMLInputElement>("search").placeholder = kind === "item" ? "Fire Stone, Boss Token…" : "Pikachu, Dratini…";
  $<HTMLInputElement>("qty").disabled = $<HTMLInputElement>("infinite").checked;
  renderPicker();
  renderRules();
  renderFeed();
}

/** O id do que foi digitado: o nome do catálogo (sem diferença de maiúsculas) ou "#123". */
function resolve(text: string): { id: number; name: string } | null {
  const t = text.trim();
  if (!t) return null;
  if (picked && picked.name === t) return picked;
  const byId = /^#?(\d+)$/.exec(t);
  const list = kind === "item" ? info?.catalog?.items ?? [] : info?.catalog?.species ?? [];
  if (byId) {
    const id = Number(byId[1]);
    return { id, name: list.find((x) => x.id === id)?.name ?? "" };
  }
  const found = list.find((x) => x.name.toLowerCase() === t.toLowerCase());
  return found ? { id: found.id, name: found.name } : null;
}

function addRule() {
  if (!info) return;
  const say = (text: string) => ($("new-info").textContent = text);
  const search = $<HTMLInputElement>("search");
  const target = resolve(search.value);
  if (search.value.trim() && !target) return say(info.catalog ? "Não achei esse nome no catálogo do jogo. Escolha da lista, ou digite o número (#123)." : "O catálogo ainda não chegou: ligue o sniper com uma conta no jogo, ou digite o número (#123).");
  if (kind === "item" && !target) return say("Escolha o item.");
  const maxGold = readCount($<HTMLInputElement>("max-gold"));
  const maxGems = readCount($<HTMLInputElement>("max-gems"));
  if (!maxGold && !maxGems) return say("Ponha um teto em ouro, em gemas, ou nos dois.");
  const account = $<HTMLSelectElement>("account").value || null;
  if (!account) return say("Escolha a conta que compra.");
  const shiny = kind === "pokemon" && $<HTMLInputElement>("shiny").checked;
  const p5 = kind === "pokemon" && $<HTMLInputElement>("p5").checked;
  const rule: Rule = {
    id: crypto.randomUUID(),
    on: true,
    kind,
    name: target?.name ?? "",
    itemId: kind === "item" ? target!.id : 0,
    speciesId: kind === "pokemon" ? target?.id ?? null : null,
    shiny,
    p5,
    minLevel: kind === "pokemon" ? readCount($<HTMLInputElement>("min-level")) : 0,
    maxGold: maxGold || null,
    maxGems: maxGems || null,
    qty: $<HTMLInputElement>("infinite").checked ? 0 : Math.max(1, readCount($<HTMLInputElement>("qty"))),
    bought: 0,
    account,
  };
  save((c) => c.rules.push(rule));
  say(`Regra adicionada: ${ruleText(rule)}.`);
  search.value = "";
  picked = null;
  renderPicker();
}

$("on").addEventListener("click", () => save((c) => (c.on = !c.on)));
$("simulate").addEventListener("change", () => save((c) => (c.simulate = $<HTMLInputElement>("simulate").checked)));
$("interval").addEventListener("change", () => save((c) => (c.intervalSecs = Number($<HTMLSelectElement>("interval").value) || 30)));
$("scanner").addEventListener("change", () => save((c) => (c.scanner = $<HTMLSelectElement>("scanner").value || null)));
for (const [id, key] of [["floor-gold", "floorGold"], ["floor-gems", "floorGems"]] as const) {
  const input = $<HTMLInputElement>(id);
  input.inputMode = "numeric";
  input.addEventListener("change", () => save((c) => (c[key] = readCount(input))));
}
for (const id of ["max-gold", "max-gems", "qty", "min-level"]) $<HTMLInputElement>(id).inputMode = "numeric";
$("infinite").addEventListener("change", render);
for (const b of document.querySelectorAll<HTMLButtonElement>(".mini-tabs button")) {
  b.addEventListener("click", () => {
    kind = b.dataset.kind === "pokemon" ? "pokemon" : "item";
    $<HTMLInputElement>("search").value = "";
    category = "";
    picked = null;
    render();
  });
}
const radar = (shiny: boolean) => {
  kind = "pokemon";
  $<HTMLInputElement>("search").value = "";
  $<HTMLInputElement>("shiny").checked = shiny;
  $<HTMLInputElement>("p5").checked = !shiny;
  $<HTMLInputElement>("infinite").checked = true;
  $("new-info").textContent = `Radar de ${shiny ? "shiny" : "P5"}: ponha o teto e a conta, e adicione.`;
  render();
};
$("radar-shiny").addEventListener("click", () => radar(true));
$("radar-p5").addEventListener("click", () => radar(false));
$("add").addEventListener("click", addRule);

listen<Info>("sniper-state", (e) => {
  info = e.payload;
  render();
});
listen<Entry>("sniper-log", (e) => {
  if (!info) return;
  info.log = [...info.log, e.payload].slice(-200);
  renderFeed();
});
listen<Catalog>("sniper-catalog", (e) => {
  if (!info) return;
  info.catalog = e.payload;
  renderPicker();
});
$("search").addEventListener("input", () => {
  if (picked && $<HTMLInputElement>("search").value.trim() !== picked.name) picked = null;
  renderPicker();
});
listen<Scan>("sniper-scan", (e) => {
  if (!info) return;
  info.scan = e.payload;
  renderScanState();
});
// A "última consulta há N s" anda sozinha (só o texto: a lista não é refeita, para não engolir cliques).
setInterval(renderScanState, 1000);

invoke<Info>("sniper_get").then((i) => {
  info = i;
  render();
});
