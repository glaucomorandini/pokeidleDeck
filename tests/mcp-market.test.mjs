import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const script = (name) => fs.readFileSync(new URL('../src-tauri/scripts/' + name, import.meta.url), 'utf8');
const market = script('market.js');
const rules = script('server-data.js');
const sniperScript = script('sniper.js');

function harness({ realSniper = false } = {}) {
  let now = 100_000;
  let serial = 0;
  const timers = new Map();
  const sent = [], calls = [];
  const status = { configured: true, on: true, scanner: false, pending: 0 };
  class Clock extends Date { static now() { return now; } }
  class Socket {
    readyState = 1;
    listeners = [];
    addEventListener(type, fn) { if (type === 'message') this.listeners.push(fn); }
    send(data) { sent.push(JSON.parse(data)); }
    emit(data) { for (const fn of this.listeners) fn({ data: JSON.stringify(data) }); }
  }
  const page = {
    WebSocket: Socket, Date: Clock, URL, Promise, console,
    location: { href:'https://pokeidle.io/app', host:'pokeidle.io', origin:'https://pokeidle.io' },
    setTimeout: (fn, ms = 0) => { const id = ++serial; timers.set(id, {at:now+ms,fn}); return id; },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => 0,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    __TAURI_INTERNALS__: { invoke: async (cmd, args) => calls.push({cmd,args}) },
  };
  page.window = page;
  page.top = page;
  vm.createContext(page);
  if (realSniper) vm.runInContext(sniperScript,page);
  else page.__deckSniper = { summary: () => status };
  vm.runInContext(rules,page);
  vm.runInContext(market,page);
  const socket = new page.WebSocket('wss://pokeidle.io/ws');
  socket.emit({ t:'welcome', tabelaTipos:{GRASS:2}, estado:{nick:'privado',gold:999}, nick:'privado', token:'secret' });
  const flush = async () => { for(let i=0;i<5;i++) await new Promise(r=>setImmediate(r)); };
  const advance = async(ms) => {
    const end=now+ms;
    for (;;) {
      const next=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
      if(!next || next[1].at>end) break;
      now=next[1].at; timers.delete(next[0]); next[1].fn(); await flush();
    }
    now=end; await flush();
  };
  const reply = (overrides={}) => socket.emit({
    t:'market', aba:'pokemon', ordem:'baratos', pagina:0, moeda:'gold', total:1, porPagina:30,
    private:'not forwarded',
    linhas:[{id:42,preco:100,moeda:'gold',vendedor:'private',ficha:{nome:'Venusaur',speciesId:3,shiny:true,level:5000,ivs:{hp:32,secret:'no'},caughtBy:'private'}}],
    ...overrides,
  });
  return {page,socket,status,sent,calls,flush,advance,reply};
}
const filter = { tipo:'pokemon', ordem:'baratos', moeda:'gold', soShiny:true, elementos:['GRASS'], nivelMin:'2500' };

test('MCP sends only one read; filters and sanitized listing reach the caller', async () => {
  const g=harness();
  assert.equal(g.page.__deckMarket.ready(),true);
  const req=g.page.__deckMarket.list(filter);
  await g.flush();
  assert.equal(g.sent.length,1);
  assert.equal(g.sent[0].t,'market.listar');
  assert.equal(g.sent[0].nivelMin,'2500');
  assert.deepEqual(g.sent[0].elementos,['GRASS']);
  assert.equal(g.sent[0].soShiny,true);
  g.reply({pagina:1}); // a different page must not resolve
  g.reply({moeda:'orb'}); // another currency must not resolve
  g.reply();
  const result=JSON.parse(JSON.stringify(await req));
  assert.deepEqual(result,{total:1,pagina:0,porPagina:30,listings:[{id:42,preco:100,moeda:'gold',ficha:{nome:'Venusaur',speciesId:3,level:5000,shiny:true,ivs:{hp:32}}}]});
});

test('Sniper scanner and pending buyer are blocked; no query is sent', async () => {
  const g=harness();
  g.status.scanner=true;
  await assert.rejects(g.page.__deckMarket.list(filter), /busy with Sniper/);
  g.status.scanner=false; g.status.pending=1;
  await assert.rejects(g.page.__deckMarket.list(filter), /busy with Sniper/);
  g.status.pending=0; g.status.configured=false;
  await assert.rejects(g.page.__deckMarket.list(filter), /busy with Sniper/);
  assert.equal(g.sent.length,0);
});

test('manual market activity is neither blocked nor mistaken for an MCP reply', async () => {
  const g=harness();
  const req=g.page.__deckMarket.list(filter);
  const rejected=assert.rejects(req,/interrupted/);
  await g.flush();
  g.socket.send(JSON.stringify({ t:'market.listar', ordem:'recentes' }));
  await rejected;
  assert.equal(g.sent.length,2);
  assert.equal(g.sent[1].ordem,'recentes');
});

test('requests wait at least five seconds after ordinary market queries', async () => {
  const g=harness();
  g.socket.send(JSON.stringify({t:'market.listar',ordem:'recentes'}));
  const req=g.page.__deckMarket.list(filter);
  await g.flush();
  await g.advance(4999);
  assert.equal(g.sent.length,1);
  await g.advance(1);
  assert.equal(g.sent.length,2);
  g.reply();
  await req;
});

test('rules snapshot excludes account data and tokens', () => {
  const g=harness();
  const snapshot=JSON.parse(JSON.stringify(g.page.__deckServerData.snapshot()));
  assert.deepEqual(snapshot.values,{tabelaTipos:{GRASS:2}});
});

test('Sniper promoted mid-query cannot turn MCP listings into purchase orders', async () => {
  const g=harness({realSniper:true});
  const config={on:true,scanner:false,ownNicks:[],rules:[{id:'test',on:true,kind:'pokemon',maxGold:1000,qty:0}]};
  g.page.__deckSniper.configure(config);
  const req=g.page.__deckMarket.list(filter);
  const rejected=assert.rejects(req,/busy with Sniper/);
  await g.flush();
  g.page.__deckSniper.configure({...config,scanner:true});
  g.reply();
  await rejected;
  await g.flush();
  assert.equal(g.calls.filter(x=>x.cmd==='sniper_order').length,0);
  assert.equal(g.sent.filter(x=>x.t==='market.comprar').length,0);
});
