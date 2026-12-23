// Limite de quadros: a cena do jogo (o canvas do mapa) se redesenha a cada quadro do monitor, 60 por segundo ou mais,
// em cada conta. Sem placa de vídeo (uma VDI, por exemplo) cada quadro é desenhado pelo processador. Com limite, os
// pedidos de quadro (`requestAnimationFrame`) esperam a vez e saem juntos num quadro só. O jogo mede o tempo entre
// um quadro e outro, então o mapa anda na mesma velocidade, só com menos quadros. As animações de CSS não passam por
// aqui. Os embrulhos são Proxy das funções do navegador: para quem olha, continuam nativas.
(() => {
  if (window.top !== window || window.__deckFps) return;
  const nativeRequest = window.requestAnimationFrame;
  const nativeCancel = window.cancelAnimationFrame;
  if (typeof nativeRequest !== 'function' || typeof nativeCancel !== 'function') return;
  // O quadro de verdade sai no próximo do monitor depois da espera: meio quadro de 60 Hz de folga para não pular um.
  const SLACK = 8;
  let fps = __DECK_FPS__;
  let queue = new Map();
  let nextId = 1;
  let waiting = 0;
  let frame = 0;
  let last = 0;

  function run(now) {
    frame = 0;
    last = now;
    const due = queue;
    queue = new Map();
    for (const callback of due.values()) {
      try {
        callback(now);
      } catch (err) {
        setTimeout(() => { throw err; });
      }
    }
  }

  function schedule() {
    if (waiting || frame) return;
    const wait = fps > 0 ? last + 1000 / fps - SLACK - performance.now() : 0;
    if (wait > 1) {
      waiting = setTimeout(() => {
        waiting = 0;
        frame = Reflect.apply(nativeRequest, window, [run]);
      }, wait);
    } else {
      frame = Reflect.apply(nativeRequest, window, [run]);
    }
  }

  window.requestAnimationFrame = new Proxy(nativeRequest, {
    apply(target, self, args) {
      // Sem função, o erro é o do próprio navegador.
      if (typeof args[0] !== 'function') return Reflect.apply(target, window, args);
      const id = nextId++;
      queue.set(id, args[0]);
      schedule();
      return id;
    },
  });
  window.cancelAnimationFrame = new Proxy(nativeCancel, {
    apply(target, self, args) {
      queue.delete(Number(args[0]));
    },
  });

  Object.defineProperty(window, '__deckFps', {
    value: Object.freeze({
      set(value) {
        fps = Math.max(0, Number(value) || 0);
        return fps;
      },
      get: () => fps,
    }),
  });
})();
