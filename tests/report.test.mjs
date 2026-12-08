// O report.js com um relógio falso: manda ao deck só quando algo muda, e a cada 15 s mesmo sem mudança.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SOURCE = fs.readFileSync(new URL("../src-tauri/scripts/report.js", import.meta.url), "utf8");

test("Só manda quando o relatório muda, com um aviso a cada 15 s", async () => {
  let clock = 1_800_000_000_000;
  let tickFn = null;
  const sent = [];
  let gold = 100;
  class FakeDate extends Date {
    static now() {
      return clock;
    }
  }
  const page = {
    Date: FakeDate,
    location: { href: "https://pokeidle.io/app" },
    document: { querySelector: () => null },
    setInterval: (f) => {
      tickFn = f;
    },
    __TAURI_INTERNALS__: { invoke: async (cmd, args) => sent.push({ cmd, report: args.report }) },
    __deckRecompra: { report: () => ({ connected: true, gold, nick: "teste", log: [] }), official: () => null },
  };
  page.window = page;
  page.top = page;
  vm.createContext(page);
  vm.runInContext(SOURCE, page);
  const run = (seconds) => {
    for (let i = 0; i < seconds; i++) {
      clock += 1000;
      tickFn();
    }
  };
  run(1);
  assert.equal(sent.length, 1, "o primeiro sempre vai");
  run(10);
  assert.equal(sent.length, 1, "sem mudança, não manda");
  gold = 150;
  run(1);
  assert.equal(sent.length, 2, "o ouro mudou");
  assert.equal(sent[1].report.gold, 150);
  run(14);
  assert.equal(sent.length, 2);
  run(1);
  assert.equal(sent.length, 3, "15 s sem mudança: manda de novo");
  assert.ok(sent.every((s) => s.cmd === "account_report"));
});
