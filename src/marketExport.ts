import { invoke } from "@tauri-apps/api/core";

type Mode = "current" | "pages" | "price";
type PageInfo = {
  open: boolean;
  ready: boolean;
  filter: string | null;
  total: number | null;
  perPage: number | null;
  page: number | null;
  pages: number | null;
  currency: string | null;
  order: string | null;
  state: string;
};
type Info = { name: string; sales: boolean; page: PageInfo | { error: string } };
type Status = {
  state: string;
  page?: number;
  of?: number;
  count?: number | null;
  note?: string | null;
  copied?: boolean;
  copyError?: string;
  error?: string;
};

const MAX_PAGES = 20;
let sales = false;
const storeKey = () => sales ? "deck.salesExport" : "deck.marketExport";
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const n = (value: number) => Math.round(value).toLocaleString("pt-BR");
const currencyName = (c: string | null) => (c === "orb" ? "gemas" : c === "gold" ? "ouro" : "ouro ou gemas");

const banner = $("banner");
const bannerTitle = $("banner-title");
const bannerText = $("banner-text");
const pagesInput = $<HTMLInputElement>("pages");
const priceInput = $<HTMLInputElement>("price");
const modeHint = $("mode-hint");
const statusLine = $("status");
const copyButton = $<HTMLButtonElement>("copy");
const cancelButton = $<HTMLButtonElement>("cancel");
const radios = [...document.querySelectorAll<HTMLInputElement>('input[name="mode"]')];

let info: PageInfo | null = null;
let infoError = "Ligue a conta e entre no jogo.";
let polling = false;
let restored = false;

const mode = (): Mode => (radios.find((r) => r.checked)?.value as Mode) ?? "current";
const price = () => Number(priceInput.value.replace(/\D/g, "")) || 0;
const pages = () => Math.round(Number(pagesInput.value)) || 0;

// A última escolha volta na próxima vez.
function restore() {
  let saved: { mode?: Mode; pages?: number; price?: number } = {};
  try {
    saved = JSON.parse(localStorage.getItem(storeKey()) ?? "{}");
  } catch {}
  for (const r of radios) r.checked = r.value === (saved.mode ?? "current");
  pagesInput.value = String(saved.pages ?? 3);
  priceInput.value = saved.price ? n(saved.price) : "";
}

function save() {
  localStorage.setItem(storeKey(), JSON.stringify({ mode: mode(), pages: pages(), price: price() }));
}

function setBanner(kind: "ok" | "warn" | "", title: string, text: string) {
  banner.className = `banner ${kind}`.trim();
  bannerTitle.textContent = title;
  bannerText.textContent = text;
}

function render() {
  const busy = polling;
  const priceDisabled = !info?.currency;
  const priceRadio = radios.find((r) => r.value === "price")!;
  priceRadio.disabled = priceDisabled || busy;
  if (priceDisabled && priceRadio.checked) radios.find((r) => r.value === "current")!.checked = true;
  for (const r of radios) if (r.value !== "price") r.disabled = busy;
  pagesInput.disabled = busy;
  priceInput.disabled = busy || priceDisabled;
  $("currency").textContent = currencyName(info?.currency ?? null);

  if (!info) {
    setBanner("warn", "Conta indisponível", infoError);
  } else if (sales && !info.open) {
    setBanner("warn", "Tabela de preços fechada", "No Mercado, abra a Tabela de preços e selecione Pokémon.");
  } else if (sales && !info.ready) {
    setBanner("warn", "Aguardando vendas de Pokémon", "Selecione Pokémon na Tabela de preços e espere o filtro carregar.");
  } else if (sales) {
    setBanner("ok", `Vendas do servidor · página ${info.page}`, info.filter ?? "");
  } else if (!info.open) {
    setBanner("warn", "Mercado fechado", "Abra o Mercado de pokémon nesta conta, com o filtro que quiser.");
  } else if (!info.ready) {
    setBanner("warn", "Esperando os anúncios", "Abra a lista de anúncios de pokémon e espere o jogo mostrar o filtro.");
  } else {
    const where = `${n(info.total ?? 0)} anúncios em ${n(info.pages ?? 1)} páginas · você está na página ${info.page}`;
    setBanner("ok", where, info.filter ?? "");
  }

  const m = mode();
  if (m === "current") modeHint.textContent = sales
    ? "Copia as vendas desta página com data, hora, valor pago, moeda e atributos do Pokémon."
    : "Não pede nada ao jogo: copia o que a tela já mostra.";
  else if (m === "pages") {
    modeHint.textContent = `Folheia o filtro do jogo, uma página a cada 3 s, e volta para a página em que você estava. De 1 a ${MAX_PAGES}.`;
  } else {
    const order = info?.order === "baratos"
      ? "Na ordem do mais barato, para na primeira página que passa do preço."
      : `Fora da ordem do mais barato, lê até ${MAX_PAGES} páginas.`;
    modeHint.textContent = `${order} Copia só ${sales ? "as vendas" : "os anúncios"} de até ${price() ? n(price()) : "X"} ${currencyName(info?.currency ?? null)}.`;
  }
  if (priceDisabled) modeHint.textContent += ' Para usar “Até o preço”, escolha uma moeda no jogo.';
  copyButton.disabled = busy || !info?.ready;
  cancelButton.hidden = !busy;
}

async function load() {
  try {
    const result = await invoke<Info>("market_export_info");
    sales = result.sales;
    if (!restored) {
      restore();
      restored = true;
    }
    document.title = `Copiar ${sales ? "Tabela de preços" : "Mercado"} · ${result.name}`;
    info = "error" in result.page ? null : result.page;
    if ("error" in result.page) infoError = `${result.page.error[0].toUpperCase()}${result.page.error.slice(1)}.`;
  } catch (e) {
    info = null;
    infoError = String(e);
  }
  render();
}

async function poll() {
  let status: Status;
  try {
    status = await invoke<Status>("market_export_status");
  } catch (e) {
    statusLine.textContent = `Erro: ${e}`;
    polling = false;
    render();
    return;
  }
  if (status.state === "running" || status.state === "building") {
    statusLine.textContent = status.state === "building"
      ? "Montando o texto…"
      : `Lendo a página ${(status.page ?? 0) + 1} de ${status.of ?? "?"}…`;
    setTimeout(poll, 1000);
    return;
  }
  polling = false;
  if (status.state === "done" && status.copied) {
    const count = status.count ?? 0;
    const result = sales ? (count === 1 ? "1 venda copiada" : `${count} vendas copiadas`) : `Copiado: ${count} pokémon`;
    statusLine.textContent = `${result}. É só colar no ChatGPT.${status.note ? `\n${status.note}.` : ""}`;
  } else if (status.copyError) {
    statusLine.textContent = `O texto ficou pronto, mas não deu para copiar: ${status.copyError}`;
  } else if (status.state === "cancelled") {
    statusLine.textContent = "Cópia parada; nada foi copiado.";
  } else if (status.state === "error") {
    statusLine.textContent = `Não deu para montar o texto: ${status.note ?? "erro"}`;
  }
  load();
}

copyButton.addEventListener("click", async () => {
  save();
  const options = { mode: mode(), pages: pages(), maxPrice: price() };
  statusLine.textContent = "";
  try {
    const result = await invoke<{ ok?: boolean; error?: string }>("market_export_start", { options });
    if (result.error) {
      statusLine.textContent = result.error;
      return;
    }
  } catch (e) {
    statusLine.textContent = String(e);
    return;
  }
  polling = true;
  render();
  poll();
});

cancelButton.addEventListener("click", () => invoke("market_export_cancel").catch(() => {}));
for (const r of radios) r.addEventListener("change", () => (save(), render()));
pagesInput.addEventListener("input", () => {
  radios.find((r) => r.value === "pages")!.checked = true;
  render();
});
priceInput.addEventListener("input", () => {
  if (!radios.find((r) => r.value === "price")!.disabled) radios.find((r) => r.value === "price")!.checked = true;
  render();
});
priceInput.addEventListener("blur", () => {
  priceInput.value = price() ? n(price()) : "";
});

load();
// O filtro muda na tela do jogo: a janela acompanha enquanto não está copiando.
setInterval(() => {
  if (!polling) load();
}, 2000);
