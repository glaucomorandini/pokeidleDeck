// O auto hunt do deck: a cada checagem, monta com a extensão /hunt o ranking das hunts liberadas pelo objetivo
// escolhido (XP/h, ouro/h, shiny/h, Bestiário de um tipo ou Top Catch) e, se a melhor render mais que a atual
// (qualquer ganho: trocar não custa XP), leva a conta para ela.
//
// A troca é o mesmo pedido do Mapa do jogo (`hunt.select`), que funciona de dentro de uma hunt: sem passar
// pelo Centro e sem desistir (desistir é o que custa XP, e este script nunca desiste). Ela só sai quando o
// próprio jogo deixaria: com a trava de combate livre ("3 s sem tomar nem dar dano", `centroLivreEm` do
// estado) e passada a espera depois de entrar numa área (`trocaLivreEm` do evento `hunt` da batalha). Se o
// jogo recusar mesmo assim, espera o que ele pedir e tenta de novo, no máximo um pedido a cada 5 s.
//
// Os números de cada hunt (abates/h, XP/h, ouro/h, shiny/h, chance de captura) são os da extensão
// (`window.__pokeidleHunt`); o Bestiário e o Top Catch juntam a eles o que a conta já tem (os abates da Pokédex e as
// espécies da semana, que o jogo manda quando pedidas com `topcatch.pedir`, o mesmo pedido do painel dele).
//
// Só age com a conta caçando numa hunt comum: Centro, Safari, Torre, arena de boss, Místico e Casa ficam
// como estão. O deck configura (`configure`), lê o resumo (`summary`) e, com o painel do auto hunt aberto,
// pede o resumo completo (`detail`); `evaluate` devolve a decisão sem mandar nada.
(() => {
  if (window.top !== window || window.__deckAutoHunt) return;

  const FIRST_CHECK = 20000; // a primeira checagem, depois que a /hunt leu a conta
  const SEND_GAP = 5000; // no máximo um pedido de troca a cada 5 s
  const PENDING_MAX = 10 * 60000; // a troca que não saiu em 10 min fica para a próxima checagem
  const TRIES_MAX = 20;
  const REFUSED_WAIT = 30000; // recusa sem dizer quanto esperar
  const TOP_CATCH_ASK_GAP = 60000; // no máximo um `topcatch.pedir` por minuto
  const TOP_CATCH_WAIT = 8000; // depois de pedir a lista, a checagem espera a resposta
  const BESTIARY_MAX = 100000; // o último degrau do Bestiário, se o módulo do jogo não disser
  const WANTED = new Set(['welcome', 'estado', 'batalha', 'erro', 'topCatch']);
  const MISSING = 'a extensão /hunt não está na página (ligue "Onde caçar")';

  const GOALS = ['xp', 'gold', 'shiny', 'bestiary', 'topCatch'];
  const TYPES = ['NORMAL', 'FIRE', 'WATER', 'GRASS', 'ELECTRIC', 'ICE', 'FIGHTING', 'POISON', 'GROUND', 'FLYING',
    'PSYCHIC', 'BUG', 'ROCK', 'GHOST', 'DRAGON', 'DARK', 'STEEL', 'FAIRY'];
  const TYPE_NAMES = {
    NORMAL: 'Normal', FIRE: 'Fogo', WATER: 'Água', GRASS: 'Planta', ELECTRIC: 'Elétrico', ICE: 'Gelo',
    FIGHTING: 'Lutador', POISON: 'Venenoso', GROUND: 'Terrestre', FLYING: 'Voador', PSYCHIC: 'Psíquico', BUG: 'Inseto',
    ROCK: 'Pedra', GHOST: 'Fantasma', DRAGON: 'Dragão', DARK: 'Sombrio', STEEL: 'Aço', FAIRY: 'Fada',
  };

  let socket = null;
  let config = null;
  let detail = false; // o painel do auto hunt está aberto: o resumo leva o ranking e as tabelas
  let skew = 0; // Date.now() − servidorAgora, como o `desvioServidor` do jogo
  let switchFreeAt = 0; // `trocaLivreEm`, no relógio do servidor
  let waitUntil = 0; // o que a última recusa pediu, no relógio daqui
  let pending = null; // { slug, name, gainPct, since, tries, sentAt }
  let nextCheck = 0;
  let checking = false;
  let preview = false; // desligado com o painel aberto: refazer o ranking só para mostrar
  let lastHunt;
  let last = null; // a última decisão
  let error = null;
  let situation = 'waiting';
  let reason = 'esperando o jogo';
  let topCatch = null; // { s, keys: Set, at } — a última lista da semana que o jogo mandou
  let topCatchAskedAt = 0;
  let lastPrey; // as cartelas do Prey escolhidas: mudou, o ranking é refeito na hora (o auto prey acabou de escolher)
  const names = new Map(); // slug → nome, do último ranking
  const log = [];

  const pct = (n) => `${n >= 0 ? '+' : ''}${n.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;
  const note = (text) => {
    log.push(`${new Date().toLocaleTimeString('pt-BR')} ${text}`);
    if (log.length > 40) log.shift();
  };

  // O socket do jogo é o que abre para o próprio site, como no recompra.js.
  const Native = window.WebSocket;
  if (typeof Native === 'function') {
    window.WebSocket = new Proxy(Native, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget);
        try {
          if (new URL(String(args[0]), location.href).host === location.host) attach(ws);
        } catch { }
        return ws;
      },
    });
  }

  function attach(ws) {
    socket = ws;
    pending = null;
    ws.addEventListener('message', (e) => {
      if (ws === socket) receive(e.data);
    });
  }

  function receive(data) {
    if (typeof data !== 'string') return;
    const head = /^\{"t":"([^"]*)"/.exec(data);
    if (!head || !WANTED.has(head[1])) return;
    if (head[1] === 'welcome' || head[1] === 'estado') {
      const at = /"servidorAgora":(\d+)/.exec(data);
      if (at) skew = Date.now() - Number(at[1]);
      return;
    }
    // A batalha chega o tempo todo: só interessa a que traz a entrada numa área.
    if (head[1] === 'batalha' && !data.includes('"k":"hunt"')) return;
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (m.t === 'batalha') {
      for (const e of m.ev ?? []) if (e?.k === 'hunt' && Number(e.trocaLivreEm) > 0) switchFreeAt = Number(e.trocaLivreEm);
    } else if (m.t === 'erro') {
      refused(m);
    } else if (m.t === 'topCatch' && m.s && Array.isArray(m.e) && !m.parcial) {
      // A lista da semana (as espécies e o minuto em que cada uma entrou): também a que o painel do jogo pede.
      topCatch = { s: String(m.s), keys: new Set(m.e.map((x) => String(Array.isArray(x) ? x[0] : x))), at: Date.now() };
    }
  }

  function refused(m) {
    if (!pending?.sentAt || Date.now() - pending.sentAt > SEND_GAP) return;
    const s = Number(m.params?.s);
    const wait = s > 0 ? s * 1000 + 500 : REFUSED_WAIT;
    waitUntil = Date.now() + wait;
    note(`o jogo recusou a troca (${m.chave || m.msg || 'sem motivo'}); tento de novo em ${Math.ceil(wait / 1000)} s`);
  }

  const hunt = () => window.__pokeidleHunt;
  const checkMs = () => (config?.checkMinutes ?? 5) * 60000;
  const nameOf = (slug) => names.get(slug) ?? slug;
  const goal = () => config?.goal ?? 'xp';

  /** As cartelas do Prey que valem (espécie, bônus e estrelas), para saber quando mudam. */
  const preyOf = (eu) => JSON.stringify([eu?.automation?.prey?.dia ?? null,
    (eu?.automation?.prey?.cartelas ?? []).map((c) => (c?.pk != null && c.bonus && c.est ? [c.pk, c.bonus, c.est] : null))]);

  /** Numa hunt comum, caçando: o mesmo `naHunt` do jogo, sem o Safari (que gasta o ticket ao sair). */
  const hunting = (eu) => !!eu?.huntSlug && !eu.noCentro && !eu.casa?.dentro && !eu.boss?.arena && !eu.mistico
    && !eu.torre && !eu.safari?.dentro;

  /** O objetivo em palavras, para o cabeçalho e o log. */
  function goalLabel(c = config) {
    switch (c?.goal) {
      case 'gold': return 'ouro/h';
      case 'shiny': return 'shiny/h';
      case 'bestiary':
        return `Bestiário ${TYPE_NAMES[c.bestiaryType] ?? c.bestiaryType} · ${c.bestiaryFocus === 'xp' ? 'XP/h' : 'abates/h'}`;
      case 'topCatch': return `Top Catch · ${c.topCatchFocus === 'xp' ? 'XP/h' : 'espécies novas/h'}`;
      default: return 'XP/h';
    }
  }

  /** O que o valor da métrica quer dizer, para o motivo da troca. */
  function unitOf(c = config) {
    if (c?.goal === 'gold') return 'ouro/h';
    if (c?.goal === 'shiny') return 'shiny/h';
    if (c?.goal === 'bestiary' && c.bestiaryFocus !== 'xp') return `abates/h de ${TYPE_NAMES[c.bestiaryType] ?? c.bestiaryType}`;
    if (c?.goal === 'topCatch' && c.topCatchFocus !== 'xp') return 'espécies novas/h';
    return 'XP/h';
  }

  // ---- os dados da conta para o Bestiário e o Top Catch ----------------------------------------------------

  /** As espécies do Bestiário (chave da Pokédex, tipos) e os abates de cada uma, como a /hunt soma. */
  function bestiaryOf(ctx) {
    const b = ctx.mod?.bestiario;
    const dex = ctx.eu?.pokedex ?? {};
    const list = b?.especiesDoBestiario?.(ctx.huntsDoJogo ?? ctx.hunts ?? [], (id) => ctx.especies.get(id)) ?? [];
    const byPokeId = new Map();
    const kills = new Map();
    for (const e of list) {
      byPokeId.set(Number(e.pokeId), e);
      const k = (Number(dex[e.chave]?.k) || 0) + (Number(e.pokeId) !== Number(e.chave) ? Number(dex[e.pokeId]?.k) || 0 : 0);
      kills.set(String(e.chave), k);
    }
    const steps = b?.BESTIARIO_DEGRAUS ?? [];
    const max = steps.length ? Number(steps[steps.length - 1].abates) || BESTIARY_MAX : BESTIARY_MAX;
    return { list, byPokeId, kills, max, module: b };
  }

  /** Os tipos de uma espécie, em maiúsculas (do Bestiário, ou do catálogo). */
  function typesOf(ctx, best, pokeId) {
    const e = best.byPokeId.get(Number(pokeId));
    if (e?.tipos?.length) return e.tipos;
    const esp = ctx.especies.get(Number(pokeId));
    return [esp?.type1, esp?.type2].filter(Boolean).map((t) => String(t).toUpperCase());
  }

  const keyOf = (best, pokeId) => String(best.byPokeId.get(Number(pokeId))?.chave ?? pokeId);

  /** As espécies da semana no Top Catch (chaves da Pokédex), ou null se o jogo ainda não mandou a lista. */
  function caughtThisWeek(eu) {
    const snap = eu?.topCatch;
    if (!snap) return null;
    if (snap.ini) {
      // A primeira semana conta tudo o que já foi capturado, como o `tcItens` do jogo.
      const keys = new Set(Object.entries(eu.pokedex ?? {}).filter(([, v]) => (Number(v?.c) || 0) > 0).map(([k]) => String(k)));
      if (topCatch?.s === String(snap.s)) for (const k of topCatch.keys) keys.add(k);
      return keys;
    }
    return topCatch?.s === String(snap.s) ? topCatch.keys : null;
  }

  /** A lista da semana está velha (ou é de outra semana) e precisa ser pedida de novo. */
  function topCatchStale(eu) {
    const snap = eu?.topCatch;
    if (!snap || snap.ini) return false;
    return topCatch?.s !== String(snap.s) || Date.now() - topCatch.at > checkMs();
  }

  /** As espécies da hunt com o peso de cada uma (os pontos de spawn). */
  function speciesOf(ctx, h) {
    const list = (h?.especies ?? []).filter((e) => ctx.especies.get(Number(e.pokeId)) && Number(e.pontos) > 0);
    const total = list.reduce((s, e) => s + Number(e.pontos), 0);
    return total ? list.map((e) => ({ pokeId: Number(e.pokeId), share: Number(e.pontos) / total })) : [];
  }

  // ---- o ranking ---------------------------------------------------------------------------------------

  /**
   * O valor de cada hunt para o objetivo, e se ela entra no ranking. `null` no lugar da lista diz por que não dá
   * para montar o ranking agora (sem a lista do Top Catch, sem bola na automação).
   */
  function score(rows, ctx, P, c) {
    const xp = (l) => Number(l.xpPokemonH) || 0;
    switch (c.goal) {
      case 'gold':
        return { scored: rows.map((l) => ({ l, value: Number(l.ouroH) || 0 })).filter((x) => x.value > 0) };
      case 'shiny': {
        const scored = rows.map((l) => ({ l, value: Number(l.shinyH) || 0 })).filter((x) => x.value > 0);
        return scored.length ? { scored } : { scored: null, why: 'nenhuma hunt dá shiny agora: confira a bola na automação do jogo' };
      }
      case 'bestiary': {
        const best = bestiaryOf(ctx);
        const T = c.bestiaryType;
        const open = (pokeId) => typesOf(ctx, best, pokeId).includes(T) && (best.kills.get(keyOf(best, pokeId)) ?? 0) < best.max;
        if (c.bestiaryFocus === 'xp') {
          const scored = rows.filter((l) => {
            const main = [...(l.hunt?.especies ?? [])].sort((a, b) => Number(b.pontos) - Number(a.pontos))[0];
            return main && open(main.pokeId);
          }).map((l) => ({ l, value: xp(l) }));
          return { scored };
        }
        const scored = rows.map((l) => ({
          l, value: speciesOf(ctx, l.hunt).filter((s) => open(s.pokeId)).reduce((t, s) => t + (Number(l.kph) || 0) * s.share, 0),
        })).filter((x) => x.value > 0);
        return { scored };
      }
      case 'topCatch': {
        const caught = caughtThisWeek(ctx.eu);
        if (!caught) return { scored: null, why: 'esperando a lista do Top Catch da semana' };
        const a = ctx.eu?.automation ?? {};
        if (!a.autoBallSemParar && !a.autoBallAteCapturar && !a.autoBall) {
          return { scored: null, why: 'a automação do jogo não joga bola: ligue Throw Nonstop ou Throw until Catch' };
        }
        const I = P.engine._interno ?? {};
        const cap = I.capturaDoJogador?.(ctx);
        if (!cap || typeof I.chanceNoCorpo !== 'function' || cap.origem === 'nenhuma') {
          return { scored: null, why: 'sem pokébola na mochila para capturar' };
        }
        const best = bestiaryOf(ctx);
        const prey = I.preyDoJogador?.(ctx) ?? [];
        const rates = (l) => speciesOf(ctx, l.hunt).filter((s) => !caught.has(keyOf(best, s.pokeId))).map((s) => {
          const esp = ctx.especies.get(s.pokeId);
          const teto = ctx.ritmo?.tetosDeCaptura?.[l.slug];
          const mult = (cap.multCaptura ?? 1) * (ctx.mod.prey?.multCapturaPrey?.(prey, s.pokeId) ?? 1);
          const chance = Math.min(cap.consts?.teto ?? 1, I.chanceNoCorpo(esp, teto, cap.bola.catchRate, cap, ctx.mod) * mult);
          return (Number(l.kph) || 0) * s.share * (chance || 0);
        }).filter((r) => r > 0);
        if (c.topCatchFocus === 'xp') return { scored: rows.filter((l) => rates(l).length).map((l) => ({ l, value: xp(l) })) };
        // As espécies novas que se espera pegar em 1 h: cada uma conta uma vez só.
        const scored = rows.map((l) => ({ l, value: rates(l).reduce((t, r) => t + (1 - Math.exp(-r)), 0) }))
          .filter((x) => x.value > 0);
        return { scored };
      }
      default:
        return { scored: rows.map((l) => ({ l, value: xp(l) })).filter((x) => x.value > 0) };
    }
  }

  /** A tabela do Bestiário por tipo (bônus em %, espécies com bônus e o total), para o painel. */
  function bestiaryTable(ctx) {
    const best = bestiaryOf(ctx);
    if (!best.list.length) return null;
    const bp = best.module?.bonusPorTipo?.(best.list, (k) => best.kills.get(String(k))) ?? {};
    const hasBonus = (k) => (best.module?.bpDaEspecie?.(best.kills.get(String(k))) ?? 0) > 0;
    return TYPES.map((t) => {
      const of = best.list.filter((e) => e.tipos.includes(t));
      return { type: t, bonusPct: (Number(bp[t]) || 0) / 100, withBonus: of.filter((e) => hasBonus(e.chave)).length, total: of.length };
    });
  }

  /**
   * A decisão de agora, sem mandar nada: fica, troca (para `best`) ou nada. `override` calcula outro objetivo sem
   * mexer na configuração (o autoteste usa para ver todos).
   */
  async function evaluate(override = null) {
    const P = hunt();
    if (!P?.calculo || typeof P.engine?.analisar !== 'function' || typeof P.carregarJogo !== 'function') {
      throw new Error(MISSING);
    }
    if (!P.calculo.pronto()) return { decision: 'none', reason: 'a /hunt ainda está lendo a conta' };
    const c = override ? normalize({ ...(config ?? {}), ...override }) : config ?? normalize({});
    const eu = P.calculo.eu();
    const pk = P.calculo.pkAtivo();
    const game = await P.carregarJogo();
    const ctx = P.calculo.contexto(game, pk);
    const result = P.engine.analisar(pk, ctx, { ...P.calculo.opcoes(), ordem: 'xp', soLiberadas: true });
    for (const l of result?.linhas ?? []) if (l?.slug) names.set(l.slug, l.nome ?? l.slug);
    const rows = (result?.linhas ?? []).filter((l) => l?.slug && l.liberada && !l.inviavel);
    const { scored, why } = score(rows, ctx, P, c);
    const extra = {
      goal: c.goal,
      bestiary: c.goal === 'bestiary' || detail ? bestiaryTable(ctx) : null,
      topCatch: eu?.topCatch ? { week: Number(eu.topCatch.n) || 0, known: !!caughtThisWeek(eu) } : null,
    };
    const slug = eu?.huntSlug ?? null;
    if (!scored) return { ...extra, current: slug ? { slug, name: nameOf(slug), value: null, xpH: null } : null, best: null, top: [], gainPct: null, decision: 'none', reason: why };
    scored.sort((a, b) => (b.value - a.value) || ((Number(b.l.xpPokemonH) || 0) - (Number(a.l.xpPokemonH) || 0)));
    const brief = (x) => x && { slug: x.l.slug, name: x.l.nome ?? x.l.slug, value: x.value, xpH: Math.round(Number(x.l.xpPokemonH) || 0) };
    const best = scored[0];
    const current = scored.find((x) => x.l.slug === slug);
    const base = {
      ...extra,
      current: brief(current) ?? (slug ? { slug, name: nameOf(slug), value: null, xpH: null } : null),
      best: brief(best),
      top: scored.slice(0, 5).map(brief),
      gainPct: null,
    };
    const label = goalLabel(c);
    if (!best) return { ...base, decision: 'none', reason: `nenhuma hunt liberada serve para ${label}` };
    if (!slug) return { ...base, decision: 'none', reason: 'a conta não está numa hunt' };
    if (best.l.slug === slug) return { ...base, gainPct: 0, decision: 'stay', reason: `já está na melhor hunt para ${label}` };
    if (!current) return { ...base, decision: 'switch', reason: `a hunt atual não serve para ${label}` };
    if (best.value > current.value * (1 + 1e-9)) {
      const gainPct = current.value > 0 ? (best.value / current.value - 1) * 100 : null;
      return { ...base, gainPct, decision: 'switch', reason: gainPct == null ? `rende mais ${unitOf(c)}` : `rende ${pct(gainPct)} de ${unitOf(c)}` };
    }
    return { ...base, gainPct: 0, decision: 'stay', reason: `a melhor rende o mesmo ${unitOf(c)} que a atual` };
  }

  /** Pede a lista do Top Catch da semana, se ela está velha (no máximo uma vez por minuto). */
  function askTopCatch(eu) {
    if (goal() !== 'topCatch' || !topCatchStale(eu) || socket?.readyState !== 1) return false;
    if (Date.now() - topCatchAskedAt < TOP_CATCH_ASK_GAP) return false;
    topCatchAskedAt = Date.now();
    socket.send(JSON.stringify({ t: 'topcatch.pedir' }));
    return true;
  }

  /** O ranking só para mostrar no painel (desligado ou fora de hunt): não troca nada. */
  async function runPreview() {
    if (checking) return;
    const eu = hunt()?.calculo?.eu?.();
    // A lista do Top Catch chega na resposta: a prévia fica para as próximas voltas, até ela chegar.
    if (askTopCatch(eu)) return;
    if (goal() === 'topCatch' && topCatchStale(eu) && Date.now() - topCatchAskedAt < TOP_CATCH_WAIT) return;
    checking = true;
    preview = false;
    try {
      last = await evaluate();
      error = null;
    } catch (err) {
      last = null;
      error = `não calculei o ranking: ${err?.message || err}`;
    } finally {
      checking = false;
    }
  }

  async function tick() {
    const now = Date.now();
    if (!config?.on) {
      pending = null;
      situation = 'off';
      // Desligado, o painel aberto ainda mostra o ranking do objetivo escolhido.
      if (detail && preview && hunt()?.calculo?.pronto?.()) await runPreview();
      return;
    }
    if (socket?.readyState !== 1) return wait('esperando o jogo conectar');
    const P = hunt();
    if (!P?.calculo || typeof P.engine?.analisar !== 'function') {
      error = MISSING;
      return;
    }
    if (error === MISSING) error = null;
    if (!P.calculo.pronto()) return wait('a /hunt ainda está lendo a conta');
    const eu = P.calculo.eu();
    if (eu?.huntSlug !== lastHunt) {
      if (pending && eu?.huntSlug === pending.slug) {
        note(`entrou em ${pending.name}${pending.gainPct != null ? ` (${pct(pending.gainPct)} de ${pending.unit})` : ''}`);
        pending = null;
      } else if (pending && eu?.huntSlug) {
        note(`a hunt mudou por fora: a troca para ${pending.name} ficou para a próxima checagem`);
        pending = null;
      }
      lastHunt = eu?.huntSlug;
    }
    if (!hunting(eu)) {
      if (pending) note(`a conta saiu da hunt: a troca para ${pending.name} ficou para depois`);
      pending = null;
      situation = 'away';
      reason = 'fora de hunt (Centro, Safari, Torre, arena…): só troca quem está caçando';
      if (detail && preview) await runPreview();
      return;
    }
    if (!nextCheck) nextCheck = now + FIRST_CHECK;
    const prey = preyOf(eu);
    if (lastPrey !== undefined && prey !== lastPrey && !pending && nextCheck > now) {
      nextCheck = now;
      note('o Prey do dia mudou: refaço o ranking agora');
    }
    lastPrey = prey;
    if (pending) return trySwitch(eu, now);
    situation = 'hunting';
    reason = last?.reason ?? 'primeira checagem em instantes';
    if ((now < nextCheck && !preview) || checking) return;
    // A lista do Top Catch chega na resposta: a checagem volta daqui a pouco, já com ela.
    if (askTopCatch(eu)) {
      nextCheck = now + TOP_CATCH_WAIT;
      return;
    }
    checking = true;
    preview = false;
    nextCheck = now + checkMs();
    try {
      const d = await evaluate();
      last = d;
      error = null;
      reason = d.reason;
      if (d.decision === 'switch' && d.best && config?.on) {
        pending = { slug: d.best.slug, name: d.best.name, gainPct: d.gainPct, unit: unitOf(), since: Date.now(), tries: 0, sentAt: 0 };
        note(`melhor hunt para ${goalLabel()}: ${d.best.name} (${d.reason}); troca quando o jogo deixar`);
        trySwitch(P.calculo.eu(), Date.now());
      }
    } catch (err) {
      last = null;
      error = `não calculei o ranking: ${err?.message || err}`;
      note(error);
    } finally {
      checking = false;
    }
  }

  function wait(text) {
    situation = 'waiting';
    reason = text;
  }

  /**
   * O que ainda segura a troca, ou null se ela pode sair agora. Sem contagem regressiva no texto: o resumo que o deck
   * lê a cada segundo só muda quando muda o motivo, e o cabeçalho não redesenha à toa.
   */
  function holdOf(eu, now) {
    if (now < waitUntil) return 'o jogo pediu para esperar';
    const server = now - skew;
    const combat = (Number(eu?.centroLivreEm) || 0) - server;
    if (combat > 0) return 'em combate: esperando 3 s sem tomar nem dar dano';
    if (switchFreeAt > server) return 'entrou na área há pouco: esperando o jogo liberar a troca';
    if (pending?.sentAt && now - pending.sentAt < SEND_GAP) return 'esperando a resposta do jogo';
    return null;
  }

  function trySwitch(eu, now) {
    if (!pending) return;
    situation = 'switching';
    if (now - pending.since > PENDING_MAX || pending.tries >= TRIES_MAX) {
      note(`não deu para trocar para ${pending.name} (${pending.tries} pedidos em ${Math.round((now - pending.since) / 60000)} min); tento na próxima checagem`);
      pending = null;
      situation = 'hunting';
      return;
    }
    const hold = holdOf(eu, now);
    if (hold) {
      reason = `trocando para ${pending.name}: ${hold}`;
      return;
    }
    pending.tries++;
    pending.sentAt = now;
    reason = `trocando para ${pending.name}: pedido enviado`;
    socket.send(JSON.stringify({ t: 'hunt.select', slug: pending.slug }));
  }

  /** O que veio do deck, campo a campo, dentro do que o script entende. */
  function normalize(c) {
    const minutes = Number(c.checkMinutes);
    return {
      on: !!c.on,
      goal: GOALS.includes(c.goal) ? c.goal : 'xp',
      bestiaryType: TYPES.includes(c.bestiaryType) ? c.bestiaryType : 'NORMAL',
      bestiaryFocus: c.bestiaryFocus === 'xp' ? 'xp' : 'kills',
      topCatchFocus: c.topCatchFocus === 'xp' ? 'xp' : 'species',
      checkMinutes: Number.isFinite(minutes) ? Math.min(60, Math.max(1, Math.round(minutes))) : 5,
    };
  }

  function configure(c) {
    if (!c || typeof c !== 'object') return false;
    const next = normalize(c);
    if (next.on !== !!config?.on) {
      note(next.on ? `auto hunt ligado (${goalLabel(next)})` : 'auto hunt desligado');
      error = null;
    }
    const changedGoal = !!config && ['goal', 'bestiaryType', 'bestiaryFocus', 'topCatchFocus'].some((k) => config[k] !== next[k]);
    if (changedGoal && next.on) note(`objetivo: ${goalLabel(next)}`);
    config = next;
    if (changedGoal) {
      // O objetivo mudou: o ranking (e a troca, se ligado) vem já, sem esperar a checagem.
      last = null;
      pending = null;
      preview = true;
    }
    if (!next.on) {
      pending = null;
      nextCheck = 0;
    } else if (nextCheck) {
      nextCheck = Math.min(nextCheck, Date.now() + checkMs());
    }
    return true;
  }

  /** O deck avisa quando o painel do auto hunt abre ou fecha. */
  function setDetail(on) {
    detail = !!on;
    if (detail && !last) preview = true;
    return true;
  }

  /** O que o deck mostra no cabeçalho da conta (e, com o painel aberto, o ranking e as tabelas). */
  function summary() {
    const s = {
      configured: !!config,
      on: !!config?.on,
      connected: socket?.readyState === 1,
      checkMinutes: config?.checkMinutes ?? null,
      goal: config?.goal ?? 'xp',
      goalLabel: goalLabel(),
      detail,
      log: log.slice(-30),
    };
    const eu = (() => { try { return hunt()?.calculo?.eu?.() ?? null; } catch { return null; } })();
    const slug = eu?.huntSlug ?? null;
    const current = last?.current?.slug === slug ? last.current : slug ? { slug, name: nameOf(slug), value: null, xpH: null } : null;
    if (detail) {
      Object.assign(s, {
        top: last?.top ?? [],
        bestiary: last?.bestiary ?? null,
        topCatch: last?.topCatch ?? null,
        unit: unitOf(),
        evaluating: checking,
      });
    }
    if (!config?.on) return Object.assign(s, { state: 'off', reason: error ?? 'desligado', current, best: last?.best ?? null });
    return Object.assign(s, {
      state: error ? 'error' : situation,
      reason: error ?? reason,
      current,
      best: last?.best ?? null,
      gainPct: last?.current?.slug === slug ? last?.gainPct ?? null : null,
      pending: pending && { slug: pending.slug, name: pending.name, gainPct: pending.gainPct, tries: pending.tries },
      // O horário, não a contagem: a contagem mudaria o resumo a cada segundo.
      nextCheckAt: nextCheck && !pending ? nextCheck : null,
    });
  }

  Object.defineProperty(window, '__deckAutoHunt', { value: Object.freeze({ configure, summary, evaluate, detail: setDetail }) });
  setInterval(() => { tick().catch((err) => { error = String(err?.message || err); }); }, 1000);
})();
