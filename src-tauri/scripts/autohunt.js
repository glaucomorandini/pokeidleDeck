// O auto hunt do deck: a cada checagem, pede à extensão /hunt o ranking por XP/h do pokémon em campo e, se a
// melhor hunt liberada render pelo menos a margem a mais que a atual, leva a conta para ela.
//
// A troca é o mesmo pedido do Mapa do jogo (`hunt.select`), que funciona de dentro de uma hunt: sem passar
// pelo Centro e sem desistir (desistir é o que custa XP, e este script nunca desiste). Ela só sai quando o
// próprio jogo deixaria: com a trava de combate livre ("3 s sem tomar nem dar dano", `centroLivreEm` do
// estado) e passada a espera depois de entrar numa área (`trocaLivreEm` do evento `hunt` da batalha). Se o
// jogo recusar mesmo assim, espera o que ele pedir e tenta de novo, no máximo um pedido a cada 5 s.
//
// Só age com a conta caçando numa hunt comum: Centro, Safari, Torre, arena de boss, Místico e Casa ficam
// como estão. O ranking é o da extensão (`window.__pokeidleHunt`), com os mesmos dados do painel dela; sem
// ela na página, o auto hunt não faz nada e avisa. O deck só configura (`__deckAutoHunt.configure`) e lê o
// resumo (`__deckAutoHunt.summary`); `evaluate` devolve a decisão sem mandar nada.
(() => {
  if (window.top !== window || window.__deckAutoHunt) return;

  const FIRST_CHECK = 20000; // a primeira checagem, depois que a /hunt leu a conta
  const SEND_GAP = 5000; // no máximo um pedido de troca a cada 5 s
  const PENDING_MAX = 10 * 60000; // a troca que não saiu em 10 min fica para a próxima checagem
  const TRIES_MAX = 20;
  const REFUSED_WAIT = 30000; // recusa sem dizer quanto esperar
  const WANTED = new Set(['welcome', 'estado', 'batalha', 'erro']);
  const MISSING = 'a extensão /hunt não está na página (ligue "Onde caçar")';

  let socket = null;
  let config = null;
  let skew = 0; // Date.now() − servidorAgora, como o `desvioServidor` do jogo
  let switchFreeAt = 0; // `trocaLivreEm`, no relógio do servidor
  let waitUntil = 0; // o que a última recusa pediu, no relógio daqui
  let pending = null; // { slug, name, gainPct, since, tries, sentAt }
  let nextCheck = 0;
  let checking = false;
  let lastHunt;
  let last = null; // a última decisão
  let error = null;
  let situation = 'waiting';
  let reason = 'esperando o jogo';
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
  const serverNow = () => Date.now() - skew;
  const checkMs = () => (config?.checkMinutes ?? 5) * 60000;
  const nameOf = (slug) => names.get(slug) ?? slug;

  /** Numa hunt comum, caçando: o mesmo `naHunt` do jogo, sem o Safari (que gasta o ticket ao sair). */
  const hunting = (eu) => !!eu?.huntSlug && !eu.noCentro && !eu.casa?.dentro && !eu.boss?.arena && !eu.mistico
    && !eu.torre && !eu.safari?.dentro;

  /** A decisão de agora, sem mandar nada: fica, troca (para `best`) ou nada. */
  async function evaluate() {
    const P = hunt();
    if (!P?.calculo || typeof P.engine?.analisar !== 'function' || typeof P.carregarJogo !== 'function') {
      throw new Error(MISSING);
    }
    if (!P.calculo.pronto()) return { decision: 'none', reason: 'a /hunt ainda está lendo a conta' };
    const eu = P.calculo.eu();
    const pk = P.calculo.pkAtivo();
    const game = await P.carregarJogo();
    const options = { ...P.calculo.opcoes(), ordem: 'xp', soLiberadas: true };
    const result = P.engine.analisar(pk, P.calculo.contexto(game, pk), options);
    for (const l of result?.linhas ?? []) if (l?.slug) names.set(l.slug, l.nome ?? l.slug);
    const rows = (result?.linhas ?? [])
      .filter((l) => l?.slug && l.liberada && !l.inviavel && Number(l.xpPokemonH) > 0)
      .sort((a, b) => b.xpPokemonH - a.xpPokemonH);
    const brief = (l) => l && { slug: l.slug, name: l.nome ?? l.slug, xpH: Math.round(l.xpPokemonH) };
    const slug = eu?.huntSlug ?? null;
    const best = rows[0];
    const current = rows.find((l) => l.slug === slug);
    const base = {
      current: brief(current) ?? (slug ? { slug, name: nameOf(slug), xpH: null } : null),
      best: brief(best),
      top: rows.slice(0, 3).map(brief),
      gainPct: null,
    };
    if (!best) return { ...base, decision: 'none', reason: 'nenhuma hunt liberada no ranking' };
    if (!slug) return { ...base, decision: 'none', reason: 'a conta não está numa hunt' };
    if (best.slug === slug) return { ...base, gainPct: 0, decision: 'stay', reason: 'já está na melhor hunt' };
    if (!current) return { ...base, decision: 'switch', reason: 'a hunt atual não está no ranking' };
    const gainPct = (best.xpPokemonH / current.xpPokemonH - 1) * 100;
    const margin = config?.marginPct ?? 2;
    if (gainPct + 1e-9 >= margin) return { ...base, gainPct, decision: 'switch', reason: `rende ${pct(gainPct)} de XP/h` };
    return { ...base, gainPct, decision: 'stay', reason: `a melhor rende só ${pct(gainPct)} (a margem é ${pct(margin)})` };
  }

  async function tick() {
    const now = Date.now();
    if (!config?.on) {
      pending = null;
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
        note(`entrou em ${pending.name}${pending.gainPct != null ? ` (${pct(pending.gainPct)} de XP/h)` : ''}`);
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
      return;
    }
    if (!nextCheck) nextCheck = now + FIRST_CHECK;
    if (pending) return trySwitch(eu, now);
    situation = 'hunting';
    reason = last?.reason ?? 'primeira checagem em instantes';
    if (now < nextCheck || checking) return;
    checking = true;
    nextCheck = now + checkMs();
    try {
      const d = await evaluate();
      last = d;
      error = null;
      reason = d.reason;
      if (d.decision === 'switch' && d.best && config?.on) {
        pending = { slug: d.best.slug, name: d.best.name, gainPct: d.gainPct, since: Date.now(), tries: 0, sentAt: 0 };
        note(`melhor hunt: ${d.best.name} (${d.reason}); troca quando o jogo deixar`);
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

  /** O que ainda segura a troca, ou null se ela pode sair agora. */
  function holdOf(eu, now) {
    if (now < waitUntil) return `o jogo pediu para esperar (${Math.ceil((waitUntil - now) / 1000)} s)`;
    const server = now - skew;
    const combat = (Number(eu?.centroLivreEm) || 0) - server;
    if (combat > 0) return `em combate: esperando 3 s sem tomar nem dar dano (${(combat / 1000).toFixed(1)} s)`;
    if (switchFreeAt > server) return `entrou na área há pouco: o jogo libera a troca em ${Math.ceil((switchFreeAt - server) / 1000)} s`;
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

  function configure(c) {
    if (!c || typeof c !== 'object') return false;
    const on = !!c.on;
    if (on !== !!config?.on) {
      note(on ? 'auto hunt ligado' : 'auto hunt desligado');
      error = null;
    }
    const margin = Number(c.marginPct);
    const minutes = Number(c.checkMinutes);
    config = {
      on,
      marginPct: Number.isFinite(margin) ? Math.min(50, Math.max(0.5, margin)) : 2,
      checkMinutes: Number.isFinite(minutes) ? Math.min(60, Math.max(1, Math.round(minutes))) : 5,
    };
    if (!on) {
      pending = null;
      nextCheck = 0;
    } else if (nextCheck) {
      nextCheck = Math.min(nextCheck, Date.now() + checkMs());
    }
    return true;
  }

  /** O que o deck mostra no cabeçalho da conta. */
  function summary() {
    const s = {
      configured: !!config,
      on: !!config?.on,
      connected: socket?.readyState === 1,
      marginPct: config?.marginPct ?? null,
      checkMinutes: config?.checkMinutes ?? null,
      log: log.slice(-30),
    };
    if (!config?.on) return Object.assign(s, { state: 'off', reason: 'desligado' });
    const eu = (() => { try { return hunt()?.calculo?.eu?.() ?? null; } catch { return null; } })();
    const slug = eu?.huntSlug ?? null;
    const current = last?.current?.slug === slug ? last.current : slug ? { slug, name: nameOf(slug), xpH: null } : null;
    return Object.assign(s, {
      state: error ? 'error' : situation,
      reason: error ?? reason,
      current,
      best: last?.best ?? null,
      gainPct: last?.current?.slug === slug ? last?.gainPct ?? null : null,
      pending: pending && { slug: pending.slug, name: pending.name, gainPct: pending.gainPct, tries: pending.tries },
      nextCheckIn: nextCheck && !pending ? Math.max(0, Math.round((nextCheck - Date.now()) / 1000)) : null,
    });
  }

  Object.defineProperty(window, '__deckAutoHunt', { value: Object.freeze({ configure, summary, evaluate }) });
  setInterval(() => { tick().catch((err) => { error = String(err?.message || err); }); }, 1000);
})();
