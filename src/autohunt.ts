import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

type Goal = "xp" | "gold" | "shiny" | "bestiary" | "topCatch";
type Config = {
  on: boolean;
  goal: Goal;
  bestiaryType: string;
  bestiaryFocus: "kills" | "xp";
  topCatchFocus: "species" | "xp";
  checkMinutes: number;
  turnOnAt: number | null;
};
type Hunt = { slug: string; name: string; value: number | null; xpH: number | null };
type BestiaryType = { type: string; bonusPct: number; withBonus: number; total: number };
type Status = {
  configured: boolean;
  on: boolean;
  connected: boolean;
  state?: "off" | "waiting" | "away" | "hunting" | "switching" | "error";
  reason?: string;
  goal?: Goal;
  goalLabel?: string;
  current?: Hunt | null;
  best?: Hunt | null;
  top?: Hunt[];
  bestiary?: BestiaryType[] | null;
  topCatch?: { week: number; known: boolean } | null;
  evaluating?: boolean;
  nextCheckAt?: number | null;
  log?: string[];
};
type Info = { name: string; config: Config; status: Status | null; huntOn: boolean };

// Os tipos do Bestiário, na ordem do jogo.
const TYPES: [string, string][] = [
  ["NORMAL", "Normal"], ["FIRE", "Fogo"], ["WATER", "Água"], ["GRASS", "Planta"], ["ELECTRIC", "Elétrico"],
  ["ICE", "Gelo"], ["FIGHTING", "Lutador"], ["POISON", "Venenoso"], ["GROUND", "Terrestre"], ["FLYING", "Voador"],
  ["PSYCHIC", "Psíquico"], ["BUG", "Inseto"], ["ROCK", "Pedra"], ["GHOST", "Fantasma"], ["DRAGON", "Dragão"],
  ["DARK", "Sombrio"], ["STEEL", "Aço"], ["FAIRY", "Fada"],
];
const typeName = (t: string) => TYPES.find(([k]) => k === t)?.[1] ?? t;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const compact = new Intl.NumberFormat("pt-BR", { notation: "compact", maximumFractionDigits: 1 });
const pctText = (n: number) => `+${n.toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%`;

let config: Config | null = null;
let status: Status | null = null;
let huntOn = true;

const onSwitch = $<HTMLButtonElement>("on");
const goalButtons = [...document.querySelectorAll<HTMLButtonElement>(".goals button")];
const bestiaryType = $<HTMLSelectElement>("bestiary-type");
const bestiaryFocus = $<HTMLSelectElement>("bestiary-focus");
const topCatchFocus = $<HTMLSelectElement>("topcatch-focus");
const check = $<HTMLSelectElement>("check");
const timerHours = $<HTMLInputElement>("timer-hours");
const timerMinutes = $<HTMLInputElement>("timer-minutes");

/** O valor da métrica do objetivo, para a coluna do ranking. */
function metricText(goal: Goal, c: Config, value: number | null): string {
  if (value == null) return "—";
  if (goal === "shiny") return value >= 1 ? `${value.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}/h` : `1 a cada ${(1 / value).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} h`;
  if (goal === "topCatch" && c.topCatchFocus === "species") return value.toLocaleString("pt-BR", { maximumFractionDigits: 2 });
  return compact.format(value);
}

function metricHead(c: Config): string {
  switch (c.goal) {
    case "gold": return "Ouro/h";
    case "shiny": return "Shiny";
    case "bestiary": return c.bestiaryFocus === "xp" ? "XP/h" : `Abates/h ${typeName(c.bestiaryType)}`;
    case "topCatch": return c.topCatchFocus === "xp" ? "XP/h" : "Espécies novas em 1 h";
    default: return "XP/h";
  }
}

function goalInfo(c: Config, s: Status | null): string {
  switch (c.goal) {
    case "gold":
      return "A de mais ouro/h pelos abates (sem descontar o que se gasta em bola e poção).";
    case "shiny":
      return "A de mais shiny/h, com a bola e os boosts de agora. Precisa da automação de bola do jogo ligada.";
    case "bestiary": {
      const row = s?.bestiary?.find((b) => b.type === c.bestiaryType);
      const now = row ? `\n${typeName(c.bestiaryType)} agora: ${pctText(row.bonusPct)} de dano · ${row.withBonus} de ${row.total} espécies com bônus.` : "";
      return (
        "Cada espécie dá bônus de dano contra o tipo dela aos 25 mil, 50 mil e 100 mil abates (+0,05%, +0,15% e +0,5%). " +
        "As espécies que já têm 100 mil não contam." +
        (c.bestiaryFocus === "xp" ? " Com foco em XP/h, entram só as hunts cujo pokémon principal é do tipo." : "") +
        now
      );
    }
    case "topCatch": {
      const week = s?.topCatch ? `\nSemana: ${s.topCatch.week} espécies${s.topCatch.known ? "" : " · lendo a lista no jogo…"}.` : "";
      return (
        "Conta só as espécies que ainda faltam nesta semana (a lista vem do próprio jogo) e a chance de captura com a bola de agora. " +
        "Precisa da automação de bola do jogo ligada (Throw Nonstop ou Throw until Catch)." +
        week
      );
    }
    default:
      return "A de mais XP/h do pokémon em campo, entre as hunts liberadas.";
  }
}

function fillTypes(selected: string) {
  const table = status?.bestiary ?? null;
  const options = TYPES.map(([key, name]) => {
    const row = table?.find((b) => b.type === key);
    return new Option(row ? `${name} · ${pctText(row.bonusPct)} · ${row.withBonus}/${row.total} espécies` : name, key);
  });
  const same = bestiaryType.options.length === options.length && options.every((o, i) => bestiaryType.options[i].text === o.text);
  if (!same && document.activeElement !== bestiaryType) bestiaryType.replaceChildren(...options);
  if (document.activeElement !== bestiaryType) bestiaryType.value = selected;
}

function showConfig(c: Config) {
  onSwitch.setAttribute("aria-checked", String(c.on));
  for (const b of goalButtons) b.setAttribute("aria-pressed", String(b.dataset.goal === c.goal));
  $("bestiary-options").hidden = c.goal !== "bestiary";
  $("topcatch-options").hidden = c.goal !== "topCatch";
  fillTypes(c.bestiaryType);
  bestiaryFocus.value = c.bestiaryFocus;
  topCatchFocus.value = c.topCatchFocus;
  check.value = String(c.checkMinutes);
}

/** O timer só aparece com o auto hunt desligado: as horas e minutos para marcar, ou a contagem até ligar. */
function showTimer(c: Config) {
  $("timer").hidden = c.on;
  $("timer-set").hidden = c.turnOnAt != null;
  $("timer-running").hidden = c.turnOnAt == null;
  if (c.turnOnAt == null) return;
  const at = new Date(c.turnOnAt);
  const today = at.toDateString() === new Date().toDateString();
  const day = today ? "" : `em ${at.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })} `;
  const time = at.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  const left = Math.ceil((c.turnOnAt - Date.now()) / 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  const count = `${Math.floor(left / 3600)}:${two(Math.floor(left / 60) % 60)}:${two(left % 60)}`;
  $("timer-text").textContent = left > 0 ? `Liga sozinho ${day}às ${time} (faltam ${count})` : "Ligando…";
}

function showStatus() {
  if (!config) return;
  const s = status;
  const c = config;
  showTimer(c);
  fillTypes(c.bestiaryType);

  const banner = $("banner");
  const working = s?.state === "hunting" || s?.state === "switching";
  banner.className = `banner ${!c.on ? "" : working ? "ok" : "warn"}`;
  $("banner-title").textContent = c.on ? `Auto hunt ligado · ${s?.goalLabel ?? ""}`.replace(/ · $/, "") : "Auto hunt desligado";
  $("state").textContent = !huntOn
    ? "Ligar o auto hunt liga também o \"Onde caçar\" (extensão /hunt), que dá os números de cada hunt."
    : !c.on
      ? "Ligado, ele refaz o ranking do objetivo e leva a conta para a melhor hunt, sempre que ela render mais que a atual."
      : s?.reason ?? "Esperando a página do jogo.";

  $("goal-info").textContent = goalInfo(c, s);

  $("metric-head").textContent = metricHead(c);
  const showXp = metricHead(c) !== "XP/h";
  $("xp-head").hidden = !showXp;
  const rows = s?.top ?? [];
  const current = s?.current?.slug ?? null;
  const body = $("ranking");
  body.replaceChildren(
    ...rows.map((h, i) => {
      const tr = document.createElement("tr");
      if (h.slug === current) tr.className = "current";
      const name = document.createElement("td");
      name.textContent = `${i + 1}. ${h.name}${h.slug === current ? " (atual)" : ""}`;
      const metric = Object.assign(document.createElement("td"), { className: "num", textContent: metricText(c.goal, c, h.value) });
      const xp = Object.assign(document.createElement("td"), { className: "num", textContent: h.xpH ? compact.format(h.xpH) : "—" });
      xp.hidden = !showXp;
      tr.append(name, metric, xp);
      return tr;
    }),
  );
  if (!rows.length) {
    const tr = document.createElement("tr");
    const td = Object.assign(document.createElement("td"), { colSpan: 3, className: "empty" });
    td.textContent = s?.evaluating ? "Calculando…" : s?.reason && s.state !== "hunting" ? s.reason : "O ranking aparece na próxima checagem.";
    tr.append(td);
    body.replaceChildren(tr);
  }
  const next = s?.nextCheckAt ? Math.max(0, Math.round((s.nextCheckAt - Date.now()) / 1000)) : null;
  $("ranking-hint").textContent = s?.evaluating ? "calculando…" : next != null ? `próxima checagem em ${Math.floor(next / 60)}:${String(next % 60).padStart(2, "0")}` : "";

  const log = $("log");
  const text = s?.log?.length ? s.log.join("\n") : "Nada no registro ainda.";
  if (log.textContent !== text) {
    log.textContent = text;
    log.scrollTop = log.scrollHeight;
  }
}

function read(): Config {
  const on = onSwitch.getAttribute("aria-checked") === "true";
  return {
    on,
    goal: (goalButtons.find((b) => b.getAttribute("aria-pressed") === "true")?.dataset.goal as Goal) ?? "xp",
    bestiaryType: bestiaryType.value || config?.bestiaryType || "NORMAL",
    bestiaryFocus: bestiaryFocus.value === "xp" ? "xp" : "kills",
    topCatchFocus: topCatchFocus.value === "xp" ? "xp" : "species",
    checkMinutes: Number(check.value) || 5,
    turnOnAt: on ? null : config?.turnOnAt ?? null,
  };
}

function setTimer(turnOnAt: number | null) {
  if (!config) return;
  config.turnOnAt = turnOnAt;
  apply();
}

/** O número do campo, inteiro e dentro dos limites dele. */
const amount = (input: HTMLInputElement) => Math.min(Number(input.max), Math.max(0, Math.floor(Number(input.value) || 0)));

async function apply() {
  config = read();
  showConfig(config);
  showStatus();
  await invoke("autohunt_set", { config });
  if (config.on) huntOn = true;
}

onSwitch.addEventListener("click", () => {
  onSwitch.setAttribute("aria-checked", String(onSwitch.getAttribute("aria-checked") !== "true"));
  apply();
});
for (const b of goalButtons) {
  b.addEventListener("click", () => {
    for (const other of goalButtons) other.setAttribute("aria-pressed", String(other === b));
    apply();
  });
}
for (const select of [bestiaryType, bestiaryFocus, topCatchFocus, check]) select.addEventListener("change", apply);

$("timer-start").addEventListener("click", () => {
  const minutes = amount(timerHours) * 60 + amount(timerMinutes);
  if (minutes) setTimer(Date.now() + minutes * 60000);
  else timerMinutes.focus();
});
$("timer-cancel").addEventListener("click", () => setTimer(null));

// O timer (ou o menu da conta) ligou ou desligou por fora do painel.
listen<Config>("autohunt-config", (e) => {
  config = e.payload;
  if (config.on) huntOn = true;
  showConfig(config);
  showStatus();
});
listen<Status | null>("autohunt-status", (e) => {
  status = e.payload;
  showStatus();
});
// A contagem até a próxima checagem anda sozinha, sem esperar o próximo relatório.
setInterval(showStatus, 1000);

invoke<Info | null>("autohunt_get").then((info) => {
  if (!info) return;
  document.title = `Auto hunt · ${info.name}`;
  config = info.config;
  status = info.status;
  huntOn = info.huntOn;
  showConfig(config);
  showStatus();
});
