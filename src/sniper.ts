import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { icons } from "./icons";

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
/** A regra que está no formulário para editar; sem ela, o formulário cria uma nova. */
let editing: string | null = null;
/** A regra que está sendo arrastada: enquanto isso a lista não é refeita. */
let dragging: string | null = null;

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

/** Põe a regra antes de outra (sem outra, no fim da lista). */
function moveRule(id: string, before: string | null) {
  save((c) => {
    const from = c.rules.findIndex((r) => r.id === id);
    if (from < 0 || id === before) return;
    const [rule] = c.rules.splice(from, 1);
    const to = before ? c.rules.findIndex((r) => r.id === before) : -1;
    c.rules.splice(to < 0 ? c.rules.length : to, 0, rule);
  });
}

/** Uma posição para cima (-1) ou para baixo (1), pelo teclado. */
function stepRule(id: string, step: -1 | 1) {
  const ids = (info?.config.rules ?? []).map((r) => r.id);
  const at = ids.indexOf(id);
  const to = at + step;
  if (at < 0 || to < 0 || to >= ids.length) return;
  // Para baixo, entra antes da que vem depois da vizinha.
  moveRule(id, step < 0 ? ids[to] : ids[to + 1] ?? null);
  document.activeElement?.closest(".sniper-rule")?.scrollIntoView({ block: "nearest" });
}

/**
 * Arrastar pela alça, com eventos de ponteiro (o arrastar do HTML não funciona nas janelas do Tauri no Windows). A lista
 * fica parada e uma linha mostra onde a regra entra; perto da borda, a lista rola. Esc desiste.
 */
function startDrag(e: PointerEvent, grip: HTMLElement, id: string) {
  if (e.button !== 0 || dragging) return;
  e.preventDefault();
  const host = $("rules");
  const rows = [...host.querySelectorAll<HTMLElement>(".sniper-rule")];
  const from = rows.findIndex((row) => row.dataset.id === id);
  let y = e.clientY;
  let to = from;
  dragging = id;
  rows[from].classList.add("dragging");
  grip.setPointerCapture(e.pointerId);

  const mark = () => {
    // Quantas linhas têm o meio acima do ponteiro: a regra entra depois delas.
    to = rows.filter((row) => {
      const box = row.getBoundingClientRect();
      return y > box.top + box.height / 2;
    }).length;
    const moves = to !== from && to !== from + 1;
    rows.forEach((row, i) => {
      row.classList.toggle("drop-before", moves && i === to);
      row.classList.toggle("drop-after", moves && to === rows.length && i === rows.length - 1);
    });
  };
  const scroll = setInterval(() => {
    const box = host.getBoundingClientRect();
    const step = y < box.top + 30 ? -12 : y > box.bottom - 30 ? 12 : 0;
    if (!step) return;
    host.scrollTop += step;
    mark();
  }, 16);
  const end = (drop: boolean) => {
    clearInterval(scroll);
    grip.removeEventListener("pointermove", onMove);
    grip.removeEventListener("pointerup", onUp);
    grip.removeEventListener("lostpointercapture", onCancel);
    window.removeEventListener("keydown", onKey, true);
    dragging = null;
    if (drop && to !== from && to !== from + 1) moveRule(id, rows[to]?.dataset.id ?? null);
    else renderRules();
  };
  const onMove = (ev: PointerEvent) => {
    y = ev.clientY;
    mark();
  };
  const onUp = () => end(true);
  const onCancel = () => end(false);
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    end(false);
  };
  grip.addEventListener("pointermove", onMove);
  grip.addEventListener("pointerup", onUp);
  grip.addEventListener("lostpointercapture", onCancel);
  window.addEventListener("keydown", onKey, true);
}

function renderRules() {
  if (dragging) return;
  const rules = info?.config.rules ?? [];
  $("rules-count").textContent = `${rules.filter((r) => r.on).length} ligadas`;
  const host = $("rules");
  if (!rules.length) {
    host.replaceChildren(Object.assign(document.createElement("p"), { className: "info", textContent: "Nenhuma regra ainda. Crie uma ao lado." }));
    return;
  }
  // A lista é refeita a cada mudança: o foco e a rolagem ficam onde estavam.
  const focused = document.activeElement instanceof HTMLElement && host.contains(document.activeElement) ? document.activeElement : null;
  const focusedRule = focused?.closest<HTMLElement>(".sniper-rule")?.dataset.id;
  const focusedAct = focused?.dataset.act;
  const scrollTop = host.scrollTop;
  host.replaceChildren(
    ...rules.map((r, i) => {
      const row = document.createElement("div");
      row.className = `sniper-rule ${r.on ? "" : "off"} ${r.qty > 0 && r.bought >= r.qty ? "done" : ""} ${r.id === editing ? "editing" : ""}`;
      row.dataset.id = r.id;
      const grip = Object.assign(document.createElement("button"), { type: "button", className: "sniper-grip", innerHTML: icons.grip, title: "Arraste para mudar a ordem (ou use ↑ e ↓)" });
      grip.dataset.act = "grip";
      grip.setAttribute("aria-label", `Mudar a ordem da regra ${i + 1}`);
      grip.onpointerdown = (e) => startDrag(e, grip, r.id);
      grip.onkeydown = (e) => {
        if (dragging || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
        e.preventDefault();
        stepRule(r.id, e.key === "ArrowUp" ? -1 : 1);
      };
      const sw = Object.assign(document.createElement("button"), { type: "button", className: "switch", role: "switch" });
      sw.dataset.act = "switch";
      sw.setAttribute("aria-checked", String(r.on));
      sw.ariaLabel = "Regra ligada";
      sw.onclick = () =>
        save((c) => {
          const rule = c.rules.find((x) => x.id === r.id);
          if (rule) rule.on = !rule.on;
        });
      const text = document.createElement("div");
      text.className = "sniper-rule-text";
      const title = Object.assign(document.createElement("strong"), { textContent: `${i + 1}. ${ruleText(r)}` });
      const sub = Object.assign(document.createElement("small"), {
        textContent: `${r.kind === "item" ? "Item" : "Pokémon"} · comprou ${n(r.bought)}${r.qty > 0 ? ` de ${n(r.qty)}` : " (sem limite)"} · pela ${accountName(r.account)}`,
      });
      text.append(title, sub);
      const tools = document.createElement("div");
      tools.className = "sniper-rule-tools";
      const tool = (act: string, icon: string, title: string, disabled: boolean, f: () => void) => {
        const b = Object.assign(document.createElement("button"), { type: "button", innerHTML: icon, title, disabled });
        b.dataset.act = act;
        b.setAttribute("aria-label", title);
        b.onclick = f;
        return b;
      };
      tools.append(
        tool("top", icons.toTop, "Pôr no topo (a primeira regra que casa leva)", i === 0, () => moveRule(r.id, rules[0].id)),
        tool("edit", icons.pencil, "Editar a regra", false, () => startEdit(r.id)),
        tool("delete", icons.x, "Apagar a regra", false, () => save((c) => (c.rules = c.rules.filter((x) => x.id !== r.id)))),
      );
      row.append(grip, sw, text, tools);
      return row;
    }),
  );
  host.scrollTop = scrollTop;
  if (focusedRule && focusedAct) {
    const row = [...host.querySelectorAll<HTMLElement>(".sniper-rule")].find((x) => x.dataset.id === focusedRule);
    row?.querySelector<HTMLElement>(`[data-act="${focusedAct}"]`)?.focus({ preventScroll: true });
  }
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

/**
 * As contas que podem comprar. Ao editar, entra também a da regra, mesmo desligada; se ela saiu do deck, a pessoa escolhe
 * outra (a primeira da lista não entra sozinha no lugar dela).
 */
function renderAccounts(value = $<HTMLSelectElement>("account").value) {
  const rule = info?.config.rules.find((r) => r.id === editing);
  const accounts = (info?.accounts ?? []).filter((a) => !a.off || a.id === rule?.account);
  const options = accounts.map((a): [string, string] => [a.id, `${a.name}${a.nick ? ` (${a.nick})` : ""}${a.off ? " · desligada" : ""}`]);
  const known = accounts.some((a) => a.id === value);
  if (!known && rule) options.unshift(["", "Escolha a conta…"]);
  fillSelect($("account"), options, known ? value : rule ? "" : accounts[0]?.id ?? "");
}

function render() {
  if (!info) return;
  const c = info.config;
  if (editing && !c.rules.some((r) => r.id === editing)) {
    // A regra em edição foi apagada.
    clearForm();
    $("new-info").textContent = "";
  }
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
  renderAccounts();
  $("new-title").textContent = editing ? "Editar regra" : "Nova regra";
  $("add").textContent = editing ? "Salvar" : "Adicionar regra";
  $("cancel").hidden = !editing;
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

/** O formulário vazio, para uma regra nova. */
function clearForm() {
  editing = null;
  category = "";
  picked = null;
  for (const id of ["search", "max-gold", "max-gems", "min-level"]) $<HTMLInputElement>(id).value = "";
  for (const id of ["shiny", "p5", "infinite"]) $<HTMLInputElement>(id).checked = false;
  $<HTMLInputElement>("qty").value = "1";
}

/** Leva a regra ao formulário. Ela segue valendo como está até salvar. */
function startEdit(id: string) {
  const r = info?.config.rules.find((x) => x.id === id);
  if (!r) return;
  clearForm();
  editing = id;
  kind = r.kind;
  const target = r.kind === "item" ? r.itemId : r.speciesId;
  if (target) {
    $<HTMLInputElement>("search").value = r.name || `#${target}`;
    picked = r.name ? { id: target, name: r.name.trim() } : null;
  }
  $<HTMLInputElement>("shiny").checked = r.shiny;
  $<HTMLInputElement>("p5").checked = r.p5;
  $<HTMLInputElement>("min-level").value = r.minLevel ? n(r.minLevel) : "";
  $<HTMLInputElement>("max-gold").value = r.maxGold ? n(r.maxGold) : "";
  $<HTMLInputElement>("max-gems").value = r.maxGems ? n(r.maxGems) : "";
  $<HTMLInputElement>("infinite").checked = r.qty === 0;
  $<HTMLInputElement>("qty").value = n(r.qty || 1);
  renderAccounts(r.account ?? "");
  $("new-info").textContent = r.bought > 0 ? `Já comprou ${n(r.bought)}, e a quantidade é o total: para comprar mais 5, ponha ${n(r.bought + 5)}.` : "";
  render();
  $("new-title").scrollIntoView({ block: "nearest" });
  const cap = $<HTMLInputElement>(r.maxGold || !r.maxGems ? "max-gold" : "max-gems");
  cap.focus();
  cap.select();
}

function saveForm() {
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
  const old = info.config.rules.find((r) => r.id === editing);
  const itemId = kind === "item" ? target!.id : 0;
  const speciesId = kind === "pokemon" ? target?.id ?? null : null;
  // Outro item ou outra espécie é outra regra: ganha um id novo, e o que a antiga comprou não conta para ela.
  const same = !!old && old.kind === kind && old.itemId === itemId && old.speciesId === speciesId;
  const rule: Rule = {
    id: same ? old.id : crypto.randomUUID(),
    on: old?.on ?? true,
    kind,
    name: target?.name || (same ? old.name : ""),
    itemId,
    speciesId,
    shiny,
    p5,
    minLevel: kind === "pokemon" ? readCount($<HTMLInputElement>("min-level")) : 0,
    maxGold: maxGold || null,
    maxGems: maxGems || null,
    qty: $<HTMLInputElement>("infinite").checked ? 0 : Math.max(1, readCount($<HTMLInputElement>("qty"))),
    bought: same ? old.bought : 0,
    account,
  };
  if (old) {
    clearForm();
    save((c) => (c.rules = c.rules.map((r) => (r.id === old.id ? rule : r))));
    say(`Regra salva: ${ruleText(rule)}.${rule.qty > 0 && rule.bought >= rule.qty ? " Ela já comprou essa quantidade: aumente para comprar mais." : ""}`);
    return;
  }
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
$("add").addEventListener("click", saveForm);
$("cancel").addEventListener("click", () => {
  clearForm();
  $("new-info").textContent = "";
  render();
});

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
