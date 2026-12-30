// Talks to the open app and starts the card reader library in pretend mode, to see if it runs without Google's services.
const t = (await (await fetch('http://localhost:9333/json')).json()).find((x) => x.type === 'page');
const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r));
let n = 0; const wait = {}; ws.onmessage = (m) => { const j = JSON.parse(m.data); wait[j.id]?.(j); };
const run = (expression) => Promise.race([new Promise((r) => { const id = ++n; wait[id] = (j) => r(j.result?.result?.value ?? JSON.stringify(j.result)); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); }), new Promise((r) => setTimeout(() => r('no answer in 25 seconds'), 25000))]);
const call = (m, o) => run(`Capacitor.nativePromise('StripeTerminal','${m}',${JSON.stringify(o)}).then((r)=>'ok '+JSON.stringify(r||{}),(e)=>'failed: '+(e.message||e))`);
console.log('engine', await run('navigator.userAgent'));
console.log('screen', await run('innerWidth+"x"+innerHeight+" notice:"+!!document.querySelector("#oldtab")+" app:"+!!document.querySelector(".login")'));
console.log('start', await call('initialize', { isTest: true }));
console.log('search', await call('discoverReaders', { type: 'bluetooth', locationId: 'tml_check' }));
process.exit(0);
