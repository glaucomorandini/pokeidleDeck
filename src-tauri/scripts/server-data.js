// Guarda as regras do jogo que o servidor manda no `welcome` (tabela de tipos, hunts, constantes), para a ponte local
// do pokeidle-mcp. Só os campos de RULE_FIELDS ficam: são os mesmos para todo jogador. Nada da conta (nick, ouro,
// itens, time, chat) é guardado, e este script nunca manda nada: o deck lê `window.__deckServerData.snapshot()` só
// quando a ponte está ligada e alguém pediu.
(() => {
  if (window.top !== window || window.__deckServerData) return;

  const RULE_FIELDS = [
    'tabelaTipos', 'ampliacaoHunt', 'multHpSelvagem', 'multDanoSelvagem', 'multShinyStats', 'chanceShiny',
    'maxEquipe', 'captura', 'potencias', 'refino', 'hunts', 'bossesCatalogo', 'bossesJogaveis', 'chanceBossToken',
    'catalogoBolas', 'outlandTiers', 'economia', 'mega', 'pedrasEvolucao', 'tiposBoost', 'tmResearcher',
    'guildCusto', 'guildMaxTime', 'shinyLooks',
  ];

  let rules = null;
  let receivedAt = 0;

  const receive = (data) => {
    if (typeof data !== 'string' || !data.startsWith('{"t":"welcome"')) return;
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    const picked = {};
    for (const field of RULE_FIELDS) if (message[field] !== undefined) picked[field] = message[field];
    rules = picked;
    receivedAt = Date.now();
  };

  Object.defineProperty(window, '__deckServerData', {
    value: Object.freeze({
      snapshot: () => (rules ? { at: receivedAt, values: rules } : null),
    }),
  });

  const Native = window.WebSocket;
  if (typeof Native !== 'function') return;
  window.WebSocket = new Proxy(Native, {
    construct(target, args, newTarget) {
      const ws = Reflect.construct(target, args, newTarget);
      try {
        if (new URL(String(args[0]), location.href).host === location.host) {
          ws.addEventListener('message', (event) => receive(event.data));
        }
      } catch { }
      return ws;
    },
  });
})();
