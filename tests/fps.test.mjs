// O fps.js com um monitor falso de 60 Hz e um relógio falso: quantos quadros o laço do jogo pinta por segundo com cada
// limite, e se o embrulho continua parecendo a função do navegador.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SOURCE = fs.readFileSync(new URL("../src-tauri/scripts/fps.js", import.meta.url), "utf8");
const VSYNC = 1000 / 60;

function page(fps) {
  let clock = 0;
  let timers = [];
  let frames = [];
  let nextNative = 1;
  const errors = [];
  // `bind` deixa as falsas com cara de nativas, como as do navegador.
  const nativeRequest = function (callback) {
    if (typeof callback !== "function") throw new TypeError("parameter 1 is not of type 'Function'");
    const id = nextNative++;
    frames.push({ id, callback });
    return id;
  }.bind(null);
  const nativeCancel = function (id) {
    frames = frames.filter((f) => f.id !== id);
  }.bind(null);
  const context = {
    requestAnimationFrame: nativeRequest,
    cancelAnimationFrame: nativeCancel,
    performance: { now: () => clock },
    setTimeout: (fn, wait = 0) => timers.push({ at: clock + Math.max(0, wait), fn }),
  };
  context.window = context;
  context.top = context;
  vm.createContext(context);
  vm.runInContext(SOURCE.replace("__DECK_FPS__", String(fps)), context);

  /** Anda o relógio até `until`, disparando os timers e, a cada batida do monitor, os quadros pedidos. */
  function advance(until) {
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const vsync = frames.length ? Math.floor(clock / VSYNC + 1e-9) * VSYNC + VSYNC : Infinity;
      const timer = timers.length ? timers[0].at : Infinity;
      const next = Math.min(vsync, timer);
      if (next > until) {
        clock = until;
        return;
      }
      clock = next;
      if (timer <= vsync) {
        const t = timers.shift();
        try {
          t.fn();
        } catch (err) {
          errors.push(err);
        }
      } else {
        const due = frames;
        frames = [];
        for (const f of due) f.callback(clock);
      }
    }
  }
  return { context, advance, errors };
}

function framesPerSecond(fps) {
  const { context, advance } = page(fps);
  let painted = 0;
  const loop = () => {
    painted++;
    context.requestAnimationFrame(loop);
  };
  context.requestAnimationFrame(loop);
  advance(1000);
  painted = 0;
  advance(3000);
  return painted / 2;
}

test("Sem limite, o laço pinta a cada batida do monitor", () => {
  assert.ok(Math.abs(framesPerSecond(0) - 60) <= 1, `${framesPerSecond(0)} por segundo`);
});

test("Com limite, pinta perto do limite e nunca acima", () => {
  for (const fps of [30, 20, 15, 10]) {
    const got = framesPerSecond(fps);
    assert.ok(got <= fps + 1 && got >= fps * 0.75, `limite ${fps}: ${got} por segundo`);
  }
});

test("Os pedidos do mesmo intervalo saem juntos, com o mesmo instante, e cancelar tira o pedido", () => {
  const { context, advance } = page(15);
  const seen = [];
  context.requestAnimationFrame((t) => seen.push(["a", t]));
  const id = context.requestAnimationFrame(() => seen.push(["b"]));
  context.requestAnimationFrame((t) => seen.push(["c", t]));
  context.cancelAnimationFrame(id);
  advance(200);
  assert.deepEqual(seen.map((s) => s[0]), ["a", "c"]);
  assert.equal(seen[0][1], seen[1][1]);
});

test("Um erro num pedido não impede os outros", () => {
  const { context, advance, errors } = page(30);
  let ran = false;
  context.requestAnimationFrame(() => {
    throw new Error("quebrou");
  });
  context.requestAnimationFrame(() => {
    ran = true;
  });
  advance(200);
  assert.ok(ran);
  assert.equal(errors[0]?.message, "quebrou", "o erro sobe depois, sem parar o quadro");
});

test("O limite muda na hora e o embrulho continua com cara de nativo", () => {
  const { context, advance } = page(0);
  let painted = 0;
  const loop = () => {
    painted++;
    context.requestAnimationFrame(loop);
  };
  context.requestAnimationFrame(loop);
  advance(1000);
  assert.equal(context.__deckFps.set(10), 10);
  painted = 0;
  advance(3000);
  assert.ok(painted / 2 <= 11, `${painted / 2} por segundo depois de mudar para 10`);
  const toString = Function.prototype.toString;
  assert.match(toString.call(context.requestAnimationFrame), /\[native code\]/);
  assert.match(toString.call(context.cancelAnimationFrame), /\[native code\]/);
  assert.throws(() => context.requestAnimationFrame(null), "sem função, o erro do navegador");
});
