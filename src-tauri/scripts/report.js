// A página do jogo manda ao deck o resumo da recompra (o recompra.js acompanha o socket do jogo: ouro, estoque,
// registro), o do auto hunt (autohunt.js), o do auto prey (autoprey.js) e se está na tela de login. Confere a cada
// segundo, mas só manda quando algo mudou, e no máximo a cada 15 s sem mudança: cada relatório custa a ida ao deck e o
// redesenho da barra.
(() => {
  if (window.top !== window || window.__deckReport) return;
  Object.defineProperty(window, '__deckReport', { value: true });

  const loginScreen = () => {
    const p = document.querySelector('#portal'), l = document.querySelector('#login');
    return !!p && !!l && !p.classList.contains('hidden') && !l.classList.contains('hidden');
  };

  const KEEPALIVE = 15000;
  let lastJson = '';
  let lastSent = 0;

  setInterval(() => {
    const invoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
    if (typeof invoke !== 'function') return;
    let s = null;
    try {
      s = window.__deckRecompra ? window.__deckRecompra.report() : null;
    } catch { }
    const report = {
      gold: s && s.connected ? s.gold : null,
      nick: (s && s.nick) || null,
      connected: !!(s && s.connected),
      login: loginScreen(),
      url: location.href,
      restock: s,
      autoHunt: (() => { try { return window.__deckAutoHunt ? window.__deckAutoHunt.summary() : null; } catch { return null; } })(),
      autoPrey: (() => { try { return window.__deckAutoPrey ? window.__deckAutoPrey.summary() : null; } catch { return null; } })(),
      sniper: (() => { try { return window.__deckSniper ? window.__deckSniper.summary() : null; } catch { return null; } })(),
      official: (() => { try { return window.__deckRecompra.official(); } catch { return null; } })(),
    };
    const json = JSON.stringify(report);
    const now = Date.now();
    if (json === lastJson && now - lastSent < KEEPALIVE) return;
    lastJson = json;
    lastSent = now;
    invoke('account_report', { report }).catch(() => { });
  }, 1000);
})();
