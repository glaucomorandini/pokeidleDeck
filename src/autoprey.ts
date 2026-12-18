import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

type Bonus = "dano" | "defesa" | "captura" | "spawn";
type Config = {
  on: boolean;
  simulate: boolean;
  regionMode: "auto" | "fixed" | "keep";
  regions: string[];
  useCard2: boolean;
  maxListRolls: number;
  maxBonusRolls: number;
  maxStarRolls: number;
  repairBonuses: Bonus[];
  repairMaxStars: number;
  dailyCapM: number;
  reserveM: number;
  nearLevels: number;
  chaseStars: { on: boolean; min: number; budgetM: number };
  chaseBonus: { on: boolean; bonuses: Bonus[]; budgetM: number };
};
type Option = {
  id: number;
  name: string;
  level: number | null;
  open: boolean;
  pass: boolean;
  futurePass: boolean;
  xpH: number | null;
  vsBest: number | null;
  needs: Partial<Record<Bonus, number>> | null;
};
type Card = {
  i: number;
  unlocked: boolean;
  regions?: string[] | null;
  bonus: Bonus | null;
  est: number | null;
  pk?: number | null;
  pkName: string | null;
  n?: number[];
  nextCost?: number[];
  spent?: number;
  chaseSpent?: number[];
  list?: Option[];
  status: string;
  done: boolean;
};
type Region = { regions: string[]; chance: number; good: number; pool: number };
type Status = {
  configured: boolean;
  on: boolean;
  simulate: boolean;
  connected: boolean;
  state?: "off" | "waiting" | "working" | "done" | "simulating" | "error";
  reason?: string;
  cards?: Card[];
  cardsDetail?: Card[];
  ranking?: Region[];
  evaluating?: boolean;
  log?: string[];
};
type Info = { name: string; config: Config; status: Status | null; huntOn: boolean };

const REGIONS: [string, string][] = [
  ["kanto", "Kanto"], ["johto", "Johto"], ["hoenn", "Hoenn"], ["sinnoh", "Sinnoh"], ["unova", "Unova"],
  ["kalos", "Kalos"], ["alola", "Alola"], ["galar", "Galar"], ["paldea", "Paldea"],
];
const BONUSES: [Bonus, string][] = [["dano", "Dano"], ["defesa", "Defensivo"], ["captura", "Capture Boost"], ["spawn", "Spawn"]];
const regionName = (r: string) => REGIONS.find(([k]) => k === r)?.[1] ?? r;
const bonusName = (b: string | null) => BONUSES.find(([k]) => k === b)?.[1] ?? b ?? "—";
const stars = (n: number | null | undefined) => "★".repeat(Math.max(0, n ?? 0));

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const compact = new Intl.NumberFormat("pt-BR", { notation: "compact", maximumFractionDigits: 1 });
const pct = (x: number) => `${(x * 100).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%`;
const mi = (g: number) => (g >= 1e9 ? `${(g / 1e9).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} bi` : `${(g / 1e6).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} mi`);

let config: Config | null = null;
let status: Status | null = null;
let huntOn = true;

const onSwitch = $<HTMLButtonElement>("on");
const simulate = $<HTMLInputElement>("simulate");
const modeButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-mode]")];
const numbers: [string, (c: Config) => number, (c: Config, v: number) => void][] = [
  ["max-list", (c) => c.maxListRolls, (c, v) => (c.maxListRolls = v)],
  ["max-bonus", (c) => c.maxBonusRolls, (c, v) => (c.maxBonusRolls = v)],
  ["max-stars", (c) => c.maxStarRolls, (c, v) => (c.maxStarRolls = v)],
  ["cap", (c) => c.dailyCapM, (c, v) => (c.dailyCapM = v)],
  ["reserve", (c) => c.reserveM, (c, v) => (c.reserveM = v)],
  ["near", (c) => c.nearLevels, (c, v) => (c.nearLevels = v)],
  ["chase-stars-budget", (c) => c.chaseStars.budgetM, (c, v) => (c.chaseStars.budgetM = v)],
  ["chase-bonus-budget", (c) => c.chaseBonus.budgetM, (c, v) => (c.chaseBonus.budgetM = v)],
];

/** Botões de marcar, um por valor; `pressed` diz quais estão marcados. */
function chips(box: HTMLElement, items: [string, string][], onToggle: (value: string) => void) {
  box.replaceChildren(
    ...items.map(([value, text]) => {
      const b = Object.assign(document.createElement("button"), { type: "button", textContent: text });
      b.dataset.value = value;
      b.setAttribute("aria-pressed", "false");
      b.addEventListener("click", () => onToggle(value));
      return b;
    }),
  );
}
const press = (box: HTMLElement, on: (value: string) => boolean) => {
  for (const b of box.querySelectorAll<HTMLButtonElement>("button")) b.setAttribute("aria-pressed", String(on(b.dataset.value ?? "")));
};
const toggled = <T extends string>(list: T[], value: T) => (list.includes(value) ? list.filter((x) => x !== value) : [...list, value]);

function starOptions(select: HTMLSelectElement, from: number) {
  select.replaceChildren(...[1, 2, 3, 4, 5].filter((n) => n >= from).map((n) => new Option(`${stars(n)}`, String(n))));
}

function showConfig(c: Config) {
  onSwitch.setAttribute("aria-checked", String(c.on));
  simulate.checked = c.simulate;
  for (const b of modeButtons) b.setAttribute("aria-pressed", String(b.dataset.mode === c.regionMode));
  $("region-chips").hidden = c.regionMode !== "fixed";
  press($("region-chips"), (v) => c.regions.includes(v));
  press($("repair-chips"), (v) => c.repairBonuses.includes(v as Bonus));
  press($("chase-chips"), (v) => c.chaseBonus.bonuses.includes(v as Bonus));
  $<HTMLInputElement>("use-card2").checked = c.useCard2;
  $<HTMLSelectElement>("repair-stars").value = String(c.repairMaxStars);
  $<HTMLInputElement>("chase-stars").checked = c.chaseStars.on;
  $<HTMLSelectElement>("chase-stars-min").value = String(c.chaseStars.min);
  $<HTMLInputElement>("chase-bonus").checked = c.chaseBonus.on;
  for (const [id, get] of numbers) {
    const input = $<HTMLInputElement>(id);
    if (document.activeElement !== input) input.value = String(get(c));
  }
  const costs = (n: number) => (n ? `${n} roladas custam até ${mi((2 ** n - 1) * 1e6)}` : "nenhuma");
  $("search-info").textContent =
    `Lista: ${costs(c.maxListRolls)}; bônus: ${costs(c.maxBonusRolls)}; estrelas: ${costs(c.maxStarRolls)}. ` +
    `O teto do dia vale para as roladas antes da escolha, nas duas cartelas; as metas têm o teto delas. ` +
    `Quando a /hunt diz "daria mais com Dano ★★", o auto prey rola o bônus ou as estrelas atrás disso, se o bônus está ` +
    `marcado e as estrelas não passam do limite; se não, rola a lista. Uma opção cuja hunt abre poucos níveis acima segura ` +
    `a lista: espera o nível e escolhe quando ela passar.`;
  $("region-info").textContent =
    c.regionMode === "auto"
      ? "Antes da roletada grátis, as 2 regiões em que ela tem mais chance de já trazer uma opção que a /hunt aprova."
      : c.regionMode === "fixed"
        ? "Sempre estas (marque pelo menos 2)."
        : "Usa as regiões que estão no jogo, sem trocar.";
}

function optionText(o: Option): string {
  const level = o.level != null ? ` · Nv ${o.level.toLocaleString("pt-BR")}` : "";
  if (o.pass) return `Sim${o.vsBest != null ? ` (${o.vsBest >= 0 ? "+" : ""}${pct(o.vsBest)})` : ""}`;
  if (o.futurePass) return `No nível${level} ≈`;
  if (!o.open) return `Trancada${level}`;
  const needs = Object.entries(o.needs ?? {}).sort((a, b) => a[1] - b[1]).map(([b, n]) => `${bonusName(b)} ${stars(n)}`);
  return needs.length ? `Não · daria com ${needs.join(" ou ")}` : "Não";
}

function cardNode(card: Card): HTMLElement {
  const box = Object.assign(document.createElement("div"), { className: `prey-card ${card.done ? "done" : ""}` });
  const head = document.createElement("div");
  head.className = "prey-card-head";
  const title = document.createElement("strong");
  title.textContent = `Cartela ${card.i + 1}`;
  const regions = Object.assign(document.createElement("span"), { className: "hint" });
  regions.textContent = card.regions === undefined ? "" : card.regions ? card.regions.map(regionName).join(" + ") : "todas as regiões";
  const now = Object.assign(document.createElement("span"), { className: "prey-now" });
  now.textContent = card.bonus ? `${card.pkName ? `${card.pkName} · ` : ""}${bonusName(card.bonus)} ${stars(card.est)}` : "";
  head.append(title, regions, Object.assign(document.createElement("span"), { className: "spacer" }), now);
  const state = Object.assign(document.createElement("p"), { className: "info", textContent: card.status });
  box.append(head, state);
  if (card.list?.length) {
    const table = Object.assign(document.createElement("table"), { className: "ranking" });
    const body = document.createElement("tbody");
    for (const o of card.list) {
      const tr = document.createElement("tr");
      if (o.pass) tr.className = "current";
      else if (!o.open && !o.futurePass) tr.className = "locked";
      tr.append(
        Object.assign(document.createElement("td"), { textContent: o.name }),
        Object.assign(document.createElement("td"), { textContent: optionText(o) }),
        Object.assign(document.createElement("td"), { className: "num", textContent: o.xpH ? `${compact.format(o.xpH)} XP/h` : "—" }),
      );
      body.append(tr);
    }
    table.append(body);
    box.append(table);
  }
  if (card.n && card.nextCost && card.unlocked) {
    const [list, bonus, star] = card.n;
    const [cList, cBonus, cStar] = card.nextCost;
    const chase = (card.chaseSpent ?? [0, 0]).reduce((t, x) => t + x, 0);
    const rolls = Object.assign(document.createElement("p"), { className: "hint" });
    rolls.textContent =
      `Roladas hoje: lista ${list} (próxima ${mi(cList)}) · bônus ${bonus} (${mi(cBonus)}) · estrelas ${star} (${mi(cStar)})` +
      ` · gasto ${mi(card.spent ?? 0)}${chase ? `, ${mi(chase)} nas metas` : ""}`;
    box.append(rolls);
  }
  return box;
}

function showStatus() {
  if (!config) return;
  const s = status;
  const c = config;
  const banner = $("banner");
  const working = s?.state === "working" || s?.state === "done" || s?.state === "waiting";
  banner.className = `banner ${!c.on ? "" : s?.state === "error" || c.simulate ? "warn" : working ? "ok" : "warn"}`;
  $("banner-title").textContent = !c.on ? "Auto prey desligado" : c.simulate ? "Auto prey ligado · simulação" : "Auto prey ligado";
  $("state").textContent = !huntOn
    ? 'Ligar o auto prey liga também o "Onde caçar" (extensão /hunt), que diz se cada opção vale.'
    : !c.on
      ? "Ligado, ele faz o Prey do dia: regiões, roletada grátis, a escolha que a /hunt aprova e as roladas dentro dos limites."
      : s?.reason ?? "Esperando a página do jogo.";

  const cards = s?.cardsDetail ?? s?.cards ?? [];
  const box = $("cards");
  if (cards.length) box.replaceChildren(...cards.map(cardNode));
  else box.replaceChildren(Object.assign(document.createElement("p"), { className: "info", textContent: s?.evaluating ? "Calculando…" : "As cartelas aparecem quando a página do jogo responder." }));
  $("cards-hint").textContent = s?.evaluating ? "calculando…" : "";

  const ranking = s?.ranking ?? [];
  $("region-table").hidden = c.regionMode !== "auto" && !ranking.length;
  const body = $("region-ranking");
  body.replaceChildren(
    ...ranking.map((r, i) => {
      const tr = document.createElement("tr");
      if (i === 0 && c.regionMode === "auto") tr.className = "current";
      tr.append(
        Object.assign(document.createElement("td"), { textContent: r.regions.map(regionName).join(" + ") }),
        Object.assign(document.createElement("td"), { className: "num", textContent: pct(r.chance) }),
        Object.assign(document.createElement("td"), { className: "num", textContent: String(r.good) }),
        Object.assign(document.createElement("td"), { className: "num", textContent: String(r.pool) }),
      );
      return tr;
    }),
  );
  if (!ranking.length) {
    const tr = document.createElement("tr");
    const td = Object.assign(document.createElement("td"), { colSpan: 4, className: "empty" });
    td.textContent = s?.evaluating ? "Calculando…" : "O ranking aparece na próxima conta (com a cartela vazia ou com o painel aberto).";
    tr.append(td);
    body.replaceChildren(tr);
  }

  const log = $("log");
  const text = s?.log?.length ? s.log.join("\n") : "Nada no registro ainda.";
  if (log.textContent !== text) {
    log.textContent = text;
    log.scrollTop = log.scrollHeight;
  }
}

async function apply() {
  if (!config) return;
  showConfig(config);
  showStatus();
  await invoke("autoprey_set", { config });
  if (config.on) huntOn = true;
}

const edit = (change: (c: Config) => void) => {
  if (!config) return;
  change(config);
  apply();
};

chips($("region-chips"), REGIONS, (v) => edit((c) => (c.regions = REGIONS.map(([k]) => k).filter((k) => toggled(c.regions, v).includes(k)))));
chips($("repair-chips"), BONUSES, (v) => edit((c) => (c.repairBonuses = toggled(c.repairBonuses, v as Bonus))));
chips($("chase-chips"), BONUSES, (v) => edit((c) => (c.chaseBonus.bonuses = toggled(c.chaseBonus.bonuses, v as Bonus))));
starOptions($<HTMLSelectElement>("repair-stars"), 1);
starOptions($<HTMLSelectElement>("chase-stars-min"), 2);

onSwitch.addEventListener("click", () => edit((c) => (c.on = !c.on)));
simulate.addEventListener("change", () => edit((c) => (c.simulate = simulate.checked)));
for (const b of modeButtons) b.addEventListener("click", () => edit((c) => (c.regionMode = b.dataset.mode as Config["regionMode"])));
$("use-card2").addEventListener("change", () => edit((c) => (c.useCard2 = $<HTMLInputElement>("use-card2").checked)));
$("repair-stars").addEventListener("change", () => edit((c) => (c.repairMaxStars = Number($<HTMLSelectElement>("repair-stars").value) || 3)));
$("chase-stars").addEventListener("change", () => edit((c) => (c.chaseStars.on = $<HTMLInputElement>("chase-stars").checked)));
$("chase-stars-min").addEventListener("change", () => edit((c) => (c.chaseStars.min = Number($<HTMLSelectElement>("chase-stars-min").value) || 4)));
$("chase-bonus").addEventListener("change", () => edit((c) => (c.chaseBonus.on = $<HTMLInputElement>("chase-bonus").checked)));
for (const [id, , set] of numbers) {
  const input = $<HTMLInputElement>(id);
  input.addEventListener("change", () => {
    const value = Math.max(0, Math.floor(Number(input.value) || 0));
    const max = input.max ? Number(input.max) : Infinity;
    edit((c) => set(c, Math.min(max, value)));
  });
}

// O menu da conta ligou ou desligou por fora do painel.
listen<Config>("autoprey-config", (e) => {
  config = e.payload;
  if (config.on) huntOn = true;
  showConfig(config);
  showStatus();
});
listen<Status | null>("autoprey-status", (e) => {
  status = e.payload;
  showStatus();
});

invoke<Info | null>("autoprey_get").then((info) => {
  if (!info) return;
  document.title = `Auto prey · ${info.name}`;
  config = info.config;
  status = info.status;
  huntOn = info.huntOn;
  showConfig(config);
  showStatus();
});
