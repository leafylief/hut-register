// Requiem: the staff register app for The Hut Warehouse.
// Sell (tickets, drinks, classes) with a Stripe card reader or cash, run the guest list,
// check people in, and see the night's lineup, crew and money.
// Everything talks to the Hut system's /api/pos API, so it's the same people, tickets,
// tokens and reports as the website and the admin.
import qrcode from 'qrcode-generator';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { Haptics, ImpactStyle } from '@capacitor/haptics';
import { StripeTerminal, TerminalConnectTypes, TerminalEventsEnum } from '@capacitor-community/stripe-terminal';

const NATIVE = Capacitor.isNativePlatform();
// In a browser the register talks to the site it was opened from; the installed app starts on the test site.
// The installed app starts on the live site. The test site is picked by hand in Settings, System.
const OLD_SITE = 'https://thehutwarehouse.com', LIVE_SITE = 'https://requiemwarehouse.com';
// requiemwarehouse.com/testapp is the test register: it talks to the test server (through /testapi on this site),
// keeps its sign in and settings apart from the live register's, and uses the practice reader. No PIN there.
const TEST = !NATIVE && !!window.RQ_TEST;
const DEFAULT_SERVER = TEST ? location.origin + '/testapi' : !NATIVE && /^https:/.test(location.origin) ? location.origin : LIVE_SITE;
const $app = document.getElementById('app');

// ---------- state ----------
const S = {
  server: DEFAULT_SERVER, token: null, tab: 'sell', cat: 'tickets', catalog: null, eventId: null, bookings: [],
  cart: [], customer: null, reader: null, readerBusy: false, guests: [], guestQ: '', show: null, flyerBy: '',
  cartOpen: false, theme: 'dark', discount: null, info: null, flyerFor: null, flyerQty: 1, flyerAmt: null, money: null,
};
const money = (c) => (c < 0 ? '−$' : '$') + (Math.abs(c) / 100).toFixed(2);
// Pictures that ship with the app load from wherever this script came from. On a tablet the screens come from the
// site while the page itself is the installed copy, so a plain img/ path would look in the install, which may be older.
const IMG = new URL('img/', import.meta.url).href;
const short = (c) => '$' + (c % 100 ? (c / 100).toFixed(2) : c / 100);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const when = (iso, o = { weekday: 'short', hour: 'numeric', minute: '2-digit' }) => (iso ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/Denver', ...o }).format(new Date(iso)) : '');
const lw = (t) => (/\S{9}/.test(t) ? ' data-lw' : ''); // a word too long for its circle gets smaller letters
const tap = () => NATIVE && Haptics.impact({ style: ImpactStyle.Light }).catch(() => {});

// The test register keeps its own copy of every saved setting (sign in, theme, ...), apart from the live one's.
const PK = (k) => (TEST ? 'test.' + k : k);
// A tablet with full or blocked storage still works, it just doesn't remember.
async function saveP(k, v) { try { await Preferences.set({ key: PK(k), value: v == null ? '' : String(v) }); } catch {} }
async function loadP(k) { try { return (await Preferences.get({ key: PK(k) })).value || null; } catch { return null; } }

function toast(msg, bad = false) {
  document.querySelector('.toast')?.remove();
  const t = document.createElement('div'); t.className = 'toast' + (bad ? ' bad' : ''); t.textContent = msg;
  document.body.appendChild(t); setTimeout(() => t.remove(), bad ? 4500 : 2200);
}

// Who is in or out: the same little message, over the bar below the lists so no name is ever under it, and taps go through it.
// First names only. A ticket someone bought for a friend is kept as "Buyer +1", and a sale with no name keeps its label.
const first = (n) => { n = String(n || 'Walk up').trim(); if (/^(door sale|walk up)$/i.test(n)) return n; const f = n.split(/\s+/)[0], p = n.match(/\s(\+\d+)$/); return p ? `${f}'s ${p[1]}` : f; };
function inOut(msg) {
  toast(msg); const t = document.querySelector('.toast'), bar = document.querySelector('.glbar')?.getBoundingClientRect(); t.classList.add('said');
  if (bar?.height) t.style.bottom = Math.max(4, innerHeight - bar.bottom + (bar.height - t.offsetHeight) / 2) + 'px';
}

// ---------- api ----------
// A night that is really over (12 hours past its end) is read once per page and then left alone, until something is
// changed on this device or it is refreshed by hand.
let seen = new Set();
const over = () => !!(S.catalog?.events || []).find((e) => e.id === S.eventId)?.over;
// What is said when nothing comes back, whatever the reason underneath.
const DOWN = /D1_|SQLITE|exceeded|no such (table|column)|connection lost|overloaded|timed out/i;
const noAnswer = () => (navigator.onLine === false ? 'No internet right now. Check the wifi, then try again.' : "Can't reach the list right now. Try again in a minute.");
const stopIn = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; };
// A check in whose answer never came stays lit and is sent again until it lands; sending the same one twice changes nothing.
// Only a real no from the server puts the name back.
let waiting = 0;
const insist = async (send) => {
  let late = false, ok = false;
  try {
    for (let i = 0; ; i++) {
      try { const j = await Promise.race([send(12000), new Promise((_y, no) => setTimeout(() => no(new Error(noAnswer())), 13000))]); if (j?.lost) throw new Error(j.error); ok = true; return late ? { ...j, already: false } : j; }
      catch (e) {
        if (!S.token || (e.status && !e.data?.lost && (e.status < 500 || i > 4)) || i > 500) throw e;
        if (!late) { late = true; waiting++; toast('The internet is slow. Check ins stay marked and save by themselves.', true); }
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  } finally { if (late && !--waiting && ok) toast('Every check in is saved'); }
};
async function api(path, body, method, ms) {
  if (body && path !== 'login' && path !== 'door/guests') seen = new Set();
  const r = await fetch(S.server + '/api/pos/' + path, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(S.token && S.token !== 'session' ? { authorization: 'Bearer ' + S.token } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: ms ? stopIn(ms) : undefined,
  }).catch(() => { throw new Error(noAnswer()); });
  const j = await r.json().catch(() => ({ error: noAnswer(), lost: true }));
  if (!r.ok && DOWN.test(j.error)) j.error = noAnswer();
  if (r.status === 401 && path !== 'login') { S.token = null; await saveP('token', ''); render(); throw new Error('Signed out. Enter the PIN again.'); }
  if (!r.ok && j.error) throw Object.assign(new Error(/^unknown$/i.test(j.error) ? "The server doesn't know that one, so nothing was saved. Refresh and try again." : j.error), { status: r.status, data: j });
  return j;
}

// ---------- icons ----------
const I = {
  cal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>',
  cin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></svg>',
  drinks: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 3h10l-1.5 18h-7z"/><path d="M7.5 9h9"/></svg>',
  buy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7h18v4a2 2 0 0 0 0 4v4H3v-4a2 2 0 0 0 0-4z"/><path d="M14 7v12"/></svg>',
  sell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 8a2 2 0 0 0 0 4v4h18v-4a2 2 0 0 1 0-4V4H3z"/><path d="M15 4v2M15 9v2M15 14v2" stroke-dasharray="0"/></svg>',
  // Three stick figures dancing: two with an arm up, the middle one with both arms up.
  list: '<svg viewBox="0 0 25 22" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.0" cy="3.6" r="1.5"/><path d="M7.0 5.4 7.0 11.4 M7.0 7.2 4.2 6.2 3.2 3.4 M7.0 7.4 9.8 9 11.4 7 M7.0 11.4 5.0 15.6 5.6 20.4 M7.0 11.4 9.2 15.4 10.4 20"/><circle cx="17.4" cy="3.4" r="1.5"/><path d="M17.4 5.2 17.4 11.4 M17.4 7 14.4 5.4 14.0 2.2 M17.4 7.2 19.8 9.6 21.6 11 M17.4 11.4 16.8 16 17.2 20.6 M17.4 11.4 20.8 14.2 23.6 15.4"/></svg>',
  show: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg>',
  sales: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 2h12v20l-3-2-3 2-3-2-3 2z"/><path d="M9 7h6M9 11h6M9 15h4"/></svg>',
  money: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/></svg>',
  vibe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 21s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 11c0 5.6-7 10-7 10z"/></svg>',
  waiver: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 3h9l4 4v14H6z"/><path d="M9 17c1.5-2 2.5-2 3 0s2 2 3.5-.5"/><path d="M9 9h6"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z"/></svg>',
};
// Tooltips: the little how tos for the actions you can't see on each screen. With tooltips on, each one sits beside
// the thing it's about, with a ring around that thing. l: only Lief sees it.
const TIPS = {
  sell: [{ s: '.tcol [data-add]', t: 'Tap a flyer to sell that show' }, { s: '#famt', t: 'Slide to the price they want to pay' }, { s: '#famtCustom', t: 'Tap $ to type any amount' }, { s: '#fPlus', t: 'Change how many tickets with − and +' }, { s: '#charge', t: 'Charge sends the total to the card reader' }, { s: '[data-dchip]', t: 'Tap a discount again to take it off' }, { s: '#pastBtn2', t: 'You can see past shows\' ticket sales, but can\'t modify them' }],
  money: [{ s: '[data-pamt]', t: 'Tap $ on an artist to set what they get' }, { s: '[data-pp]', t: 'Then Pay, pick cash or square, and Pay again' }, { s: '[data-psq]', t: 'Square means still to send. Tap it once it\'s paid' }, { s: '[data-punpay]', t: 'Tap paid to unpay' }, { s: '#addPay', t: 'Add someone to pay who isn\'t on the line up' }, { s: '.row.pay[data-pdk]', t: 'Swipe a payout left to delete it', l: 1 }, { s: '.hedit', t: 'Fix an amount or what it was for' }, { s: '[data-refask]', t: 'A refund asks for a PIN first' }, { s: '[data-drow="all"]', t: 'Tap a line to see each drink, tap again to close it' }, { s: '[data-rev]', t: 'Tap a line to see what is in it. Under expenses, tap one to fill it in or add another' }, { s: '.page.money [data-fold]', t: 'Tap the top of a panel to fold it' }],
  list: [{ s: '[data-qg]', t: 'Pick a list, then type a name. Hold one for more details' }, { s: '[data-qg="sparkle"]', t: 'Stays on every guest list until they use their tickets' }, { s: '#addPlus', t: 'Gives the name a plus one, before or after typing' }, { s: '.tapin', t: 'Tap a name to check them in, tap again to take them out' }, { s: '.dsline', t: 'Everyone who paid at the door. Tap to see each sale' }, { s: '.gname', t: 'Hold a name to give them a plus one' }, { s: '.plusbtn', t: 'Tap a +1 when their guest is here, hold it to take it away' }, { s: '[data-glv]', t: 'Tap a circle to show only that, again for everything' }, { s: '.gl-guests [data-fold]', t: 'Tap the top of a list to fold it' }, { s: '.gl-friends [data-fold]', t: 'Hold the – on a list to delete names, tap anywhere else to stop', l: 1 }, { s: '.gl-friends [data-fold]', t: 'Only Lief can take off friends and crew', n: 1 }],
  show: [{ s: '.rolerow>[data-assignrole]', t: 'Tap several names to put more than one on a role' }, { s: '.setbtn', t: 'Tap an artist to change their set time' }],
  vibe: [{ s: '.etq', t: 'This is how we do' }],
  waiver: [],
  gear: [{ s: '[data-rmrole]', t: 'Tap a role twice to take it off the line up', l: 1 }, { s: '[data-ls]', t: 'How long before the tablet asks for a PIN' }],
  buy: [],
  cin: [],
  drinks: [{ s: '#editItems', t: 'Edit adds, renames or reprices drinks and snacks' }, { s: '.grid:not(.tcol) .itile[data-add]', t: 'Hold a drink and drag it to move it' }, { s: '#charge', t: 'Charge sends the total to the card reader' }],
};
// Pull to refresh works on every working screen (not the customer facing etiquette), so those tooltips end with it.
// It's about the whole page, so it sits as a line across the top (where you pull from) instead of beside one thing.
const PULL = { t: 'Pull down to refresh and get the newest version', foot: 1 };
const tipsNow = () => [...((S.tab === 'sell' && S.cat !== 'tickets' ? TIPS.drinks : TIPS[S.tab]) || []), ...(S.tab === 'vibe' ? [] : [PULL])].filter((x) => (canBook() ? !x.n : !x.l)).map((x) => (x.s === '#charge' && qrMode() ? { ...x, t: 'QR lets them pay for tickets on their own phone' } : x));
// What of a thing can be seen right now: its box, cut to every scrolling panel it sits in. Nothing when it is scrolled away or covered.
function tipSeen(el) {
  const r = el.getBoundingClientRect(); let l = r.left, t = r.top, R = r.right, b = r.bottom;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowY)) { const q = p.getBoundingClientRect(); l = Math.max(l, q.left); t = Math.max(t, q.top); R = Math.min(R, q.right); b = Math.min(b, q.bottom); } }
  l = Math.max(l, 0); t = Math.max(t, 0); R = Math.min(R, innerWidth); b = Math.min(b, innerHeight);
  if (R - l < Math.min(24, r.width * 0.6) || b - t < Math.min(24, r.height * 0.6) || !r.width) return null;
  const on = document.elementFromPoint((l + R) / 2, (t + b) / 2);
  return on && (el.contains(on) || on.contains(el)) ? { left: l, top: t, right: R, bottom: b, width: R - l, height: b - t } : null;
}
// The thing a tip points at: the first one sitting well inside the screen, so the tip has room around it.
const roomy = (r) => r.top > 70 && r.bottom < innerHeight - 190;
const anchorOf = (x) => { let first = null, n = 0; for (const el of document.querySelectorAll(x.s)) { const q = el.getBoundingClientRect(); if (!q.width || q.bottom < 0 || q.top > innerHeight) continue; const r = tipSeen(el); if (r && roomy(r)) return { el, r }; first = first || (r && { el, r }); if (++n > 40) break; } return first; };
let tipLive = [];
// Lays each tip next to its button: below, above, right or left, whichever spot is free of the other tips and rings
// and stays on screen. A tip whose button isn't on screen right now (nothing paid yet, say) doesn't show, and one with
// no free spot waits until scrolling makes room for it.
function placeTips() {
  document.querySelector('.tiplayer')?.remove(); tipLive = [];
  if (!S.tipsOpen || locked || document.querySelector('.veil')) return;
  const layer = document.createElement('div'); layer.className = 'tiplayer';
  const items = [];
  const foot = tipsNow().find((x) => x.foot); tipsNow().forEach((x) => { if (x.foot) return; const a = anchorOf(x); if (a) items.push({ x, ...a }); });
  document.body.appendChild(layer); if (foot) { const x = foot; layer.insertAdjacentHTML('beforeend', `<div class="tipfoot">${esc(x.t)}</div>`); }
  const taken = items.map(({ r }) => ({ l: r.left - 4, r: r.right + 4, t: r.top - 4, b: r.bottom + 4 }));
  // The refresh line sits across the top; nothing else may land on it.
  const ft = layer.querySelector('.tipfoot')?.getBoundingClientRect(); if (ft) taken.push({ l: ft.left - 6, r: ft.right + 6, t: ft.top - 6, b: ft.bottom + 6 });
  for (const e of document.querySelectorAll('.mini-cart')) { const q = e.getBoundingClientRect(); taken.push({ l: q.left, r: q.right, t: q.top, b: q.bottom }); }
  const hits = (a) => taken.some((p) => a.l < p.r && a.r > p.l && a.t < p.b && a.b > p.t);
  const top0 = 64 * TZ, bot0 = innerHeight - 64 * TZ, G = 10;
  for (const { x, el, r } of items) {
    layer.insertAdjacentHTML('beforeend', `<div class="tipring" style="left:${r.left - 4}px;top:${r.top - 4}px;width:${r.width + 8}px;height:${r.height + 8}px"></div><div class="tipbub">${esc(x.t)}</div>`);
    const b = layer.lastElementChild, ring = b.previousElementSibling, w = b.offsetWidth, h = b.offsetHeight;
    const cx = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)), cy = Math.max(top0, Math.min(bot0 - h, r.top + r.height / 2 - h / 2));
    const spots = [[cx, r.bottom + G], [cx, r.top - h - G], [r.right + G, cy], [r.left - w - G, cy]];
    const fits = ([l, t]) => l >= 8 && l + w <= innerWidth - 8 && t >= top0 && t + h <= bot0;
    let pick = spots.find((p) => fits(p) && !hits({ l: p[0], r: p[0] + w, t: p[1], b: p[1] + h }));
    // Nothing free right beside it: step down the screen below it until a free spot turns up.
    if (!pick) for (let t = r.bottom + G; t + h <= bot0 && !pick; t += 12) if (!hits({ l: cx, r: cx + w, t, b: t + h })) pick = [cx, t];
    if (!pick) { ring.remove(); b.remove(); continue; }
    b.style.left = pick[0] + 'px'; b.style.top = pick[1] + 'px'; taken.push({ l: pick[0] - 4, r: pick[0] + w + 4, t: pick[1] - 4, b: pick[1] + h + 4 });
    tipLive.push({ el, ring, b, r, x: pick[0], y: pick[1], h, w });
  }
}
// While anything scrolls, each tip moves with its button and goes when the button does. Once it stops they are laid out again for what is on screen then.
let tipRest = 0, tipTick = 0;
function tipsFollow() {
  if (!S.tipsOpen) return; clearTimeout(tipRest); tipRest = setTimeout(placeTips, 160);
  if (!tipTick) tipTick = requestAnimationFrame(() => { tipTick = 0; for (const p of tipLive) { const n = p.el.isConnected && tipSeen(p.el), y = n ? p.y + (p.r.top === n.top ? n.bottom - p.r.bottom : n.top - p.r.top) : 0, x = n ? p.x + n.left - p.r.left : 0, ok = n && y >= 60 && y + p.h <= innerHeight - 56 && x >= 0 && x + p.w <= innerWidth;
    p.b.style.visibility = p.ring.style.visibility = ok ? '' : 'hidden'; if (ok) { p.b.style.left = x + 'px'; p.b.style.top = y + 'px'; Object.assign(p.ring.style, { left: n.left - 4 + 'px', top: n.top - 4 + 'px', width: n.width + 8 + 'px', height: n.height + 8 + 'px' }); } } });
}
document.addEventListener('scroll', tipsFollow, { capture: true, passive: true }); addEventListener('resize', tipsFollow);
// The tour: a walk through every screen, one card at a time, with a light on the thing each card is about. It starts from
// Settings, and from the top of every screen for anyone who hasn't taken it yet. Nothing under it can be tapped while it runs, so nothing sells or changes. Each step: the tab it is on, what it
// points at (none: just the card), its title and words. c: which side of the register to show. cart: the sale has to be
// open to see it (on a phone). slide: only when the show's price does (true) or doesn't (false) slide. qr: the same for
// whether Charge is a QR code here.
const TOUR = {
  shows: [
    ['sell', '', 'Welcome to Requiem', 'A look around every screen. Nothing sells or changes while the tour is on.'],
    ['sell', '#evPick', 'The night', 'Everything on every screen belongs to this show. Tap it to switch to another one.'],
    ['sell', '.tabs', 'The screens', 'These take you around. The tour goes through them one by one.'],
    ['sell', '.fpanel .flycol', 'Tickets', 'This is the show being sold. Its date and door price are under the flyer.', { c: 'tickets' }],
    ['sell', '.tcol [data-add]', 'Other shows', 'When there is more than one, their flyers sit beside this one. Tap a flyer to sell that show instead.', { c: 'tickets' }],
    ['sell', '#pastBtn2', 'Past shows', 'You can see past shows\' ticket sales, but can\'t modify them.', { c: 'tickets' }],
    ['sell', '.stepper', 'Tickets', '− and + change how many tickets are in the sale.', { c: 'tickets' }],
    ['sell', '.fpanel .pextras', 'The price', 'Tap a discount to use it and tap it again to take it off.', { c: 'tickets', slide: false }],
    ['sell', '.slidebox', 'The price', 'Slide to the price they want to pay, or tap $ to type any amount.', { c: 'tickets', slide: true }],
    ['sell', '[data-cat="drinks"]', 'Drinks and snacks', 'The bar is up here. Tickets and drinks can go in the same sale.', { c: 'drinks' }],
    ['sell', '.itile[data-add]', 'Add a drink', 'Tap it once for each one.', { c: 'drinks' }],
    ['sell', '.drow', 'Move a drink', 'Hold a drink until it lifts, then drag it where you want it.', { c: 'drinks' }],
    ['sell', '#editItems', 'Edit the menu', 'Add, rename, reprice or hide drinks and snacks.', { c: 'drinks' }],
    ['sell', '.cart', 'The sale', 'What they are buying, with the tax and total. Clear empties it.', { c: 'drinks', cart: 1 }],
    ['sell', '#cash', 'Cash', 'Shows the cash total, which has no tax on it. Take the money, then tap Paid.', { c: 'drinks', cart: 1 }],
    ['sell', '#charge', 'Card', 'Turn the screen to them. They pick a tip, tap Confirm, then tap or insert their card on the reader.', { c: 'drinks', cart: 1, qr: false }],
    ['sell', '#charge', 'QR', 'Shows a QR code. They scan it and pay for their tickets on their own phone.', { c: 'drinks', cart: 1, qr: true }],
    ['money', '.card.drawer', 'Cash drawer', 'How much cash should be in the box right now. It follows every cash sale and cash payout.'],
    ['money', '.acts4', 'Moving cash', 'Put in the starting cash, add some, take some out, or count the drawer. A count says if it is over or short.'],
    ['money', '.dhist', 'Drawer history', 'Tap History to see every change and who made it. Edit fixes an amount or what it was for.'],
    ['money', '.dhist', 'Delete an entry', 'Tap Edit on it, then hold the – to delete it. Only you can.', { l: 1 }],
    ['money', '.card.tsales:not(.dsales):not(.rsales)', 'Ticket sales', 'How many tickets sold and how they were paid, plus who came in.'],
    ['money', '.dsales', 'Drink sales', 'Tap a line to see each drink. Tips are counted here too.'],
    ['money', '.rsales', 'Revenue', 'What came in, then tax, fees, payouts and expenses, down to what is left. Lines with a + open up.'],
    ['money', '[data-rev="exp"]', 'Expenses', 'Tap this to fill one in or add another.'],
    ['money', '.payouts', 'Payouts', 'Tap the $ to set what someone gets. Pay marks it paid in cash or on Square. Tap paid to undo it.'],
    ['money', '#payDjs', 'Pay all the artists', 'With more than one artist, this row sets one amount and pays them all together.'],
    ['money', '.row.pay[data-pdk]', 'Take someone off', 'Swipe their payout left, then tap delete. Only you can.', { l: 1 }],
    ['money', '[data-fold="payouts"]', 'Fold a panel', 'Tap the top of any panel to fold it down to one line. Tap it again to open it.'],
    ['money', '.salesfind', 'Transactions', 'Tap this to open it up and see every sale for the night. A refund asks for your PIN first. Only the master PIN can refund an old show.'],
    ['list', '.glpage .stat', 'Guest list', 'Tickets sold, people in the door, and names on the list. Tap a circle to see only those, tap again for everyone.'],
    ['list', '.tapin', 'Check someone in', 'Tap a name when they walk in and it gets crossed off. Tap again if it was a mistake.'],
    ['list', '.tapin', 'Or draw it', 'Drag your finger across a name to cross it off yourself. Drag again to add to it.'],
    ['list', '.plusbtn', 'Plus ones', 'Each +1 circle is one more person. Tap it when they are here.'],
    ['list', '.gl-guests .gname,.gl-friends .gname', 'Add a plus one', 'Hold a name to give them a +1. Hold it again for another.'],
    ['list', '[data-qg="sparkle"]', 'Sparkle', 'A sparkle name stays on every show\'s guest list until they use their free tickets. Each +1 is another ticket.'],
    ['list', '.plusbtn', 'Take one away', 'Hold a +1 circle and it goes away. Only Lief can take one off friends or crew.'],
    ['list', '.dsline', 'Door sales', 'Everyone who pays at the door is counted together on one line above the ticket names. Tap it to see each sale. Change takes people in that sale out or back in.'],
    ['list', '.glbar', 'Add a name', 'Type a name here to put it on the list. Tap +1 first if they are bringing someone.'],
    ['list', '[data-qg]', 'Add more than a name', 'Hold this to add their phone and more than one +1.'],
    ['list', '.gl-guests [data-fold]', 'Delete a name', 'Hold the top of a list until every name has a –. Tap the –, then Delete. Tap anywhere else when you are done. Only you can.', { l: 1 }],
    ['show', '.lineup3 .lcol:nth-child(1)', 'Line up', 'The artists for the night. Tap one to set their time or take them off.'],
    ['show', '.lineup3 .lcol:nth-child(2)', 'Crew', 'Who is on each job. Tap Assign to put one or more people on it. Tap a name there again to take it off.'],
    ['show', '.stafflist', 'Staff', 'Everyone\'s phone number.'],
    ['vibe', '.vibe', 'Etiquette', 'How we do. Guests see this on the pay screen too.'],
    ['waiver', '.page.waiver', 'Waiver', 'Hand them the tablet. They read it, fill it in and sign with a finger.'],
    ['gear', '.gdoor', 'Who is working', 'Your name goes on the cash counts and payouts. You can also switch who\'s using the iPad here as well as change your PIN.'],
    ['gear', '.lockrow', 'The PIN pad', 'How long the tablet can be asleep before it asks for a PIN again.'],
    ['gear', '.gconn', 'Connections', 'The internet and the card reader. A green dot is good, a red one is not. Find reader looks for it when it drops.'],
    ['gear', '.gsect', 'Sections', 'Switch between shows and classes here. Also the waiver, and tips in $ or %.'],
    ['gear', '.glook', 'Your look', 'Text size and colors. The colors are yours and follow your PIN.'],
    ['gear', '.rolechips', 'Roles', 'Tap a role twice to take it off the line up, or add a new one. Only you can.', { l: 1 }],
    ['gear', '#tipsBtn', 'Tooltips', 'Tap this on any screen for quick reminders. Pull down on a screen to refresh it.'],
    ['gear', '#tourBtn', 'That\'s everything', 'The tour is here whenever you want it again.'],
  ],
  classes: [
    ['buy', '', 'Welcome to Requiem', 'A look around every screen. Nothing sells or changes while the tour is on.'],
    ['buy', '.tabs', 'The screens', 'These take you around. The tour goes through them one by one.'],
    ['buy', '.stage .grid.narrow', 'Classes', 'Tap the class they want.'],
    ['buy', '.optchip', 'One class or a pack', 'Sell a single class or a pack of them.'],
    ['buy', '.fpanel .datechip', 'The date', 'For a single class, tap the date to put it in the sale.'],
    ['buy', '.cart', 'The sale', 'What they are buying, with the tax and total. Clear empties it.', { cart: 1 }],
    ['buy', '#cash', 'Cash', 'Shows the cash total, which has no tax on it. Take the money, then tap Paid.', { cart: 1 }],
    ['buy', '#charge', 'Card', 'Turn the screen to them. They tap Confirm, then tap or insert their card on the reader.', { cart: 1 }],
    ['cin', '.cihead', 'Check in', 'Pick the class and date. It counts who is booked, here and still to come.'],
    ['cin', '.cigrid', 'Who is booked', 'Tap a name when they walk in. Tap again if it was a mistake.'],
    ['cin', '#ciq', 'Walk ins', 'Look someone up to use a class from their pack or sell them a drop in. New person adds someone who has never been here.'],
    ['drinks', '.itile[data-add]', 'Drinks', 'Tap it once for each one. Hold a drink and drag it to move it.'],
    ['drinks', '#editItems', 'Edit the menu', 'Add, rename, reprice or hide drinks and snacks.'],
    ['sales', '.salesfind', 'Sales', 'Every class sale. A refund asks for a PIN first.'],
    ['cal', '.calwrap', 'Calendar', 'Every class coming up and how many are booked. Tap one to check people in.'],
    ['waiver', '.page.waiver', 'Waiver', 'Hand them the tablet. They read it, fill it in and sign with a finger.'],
  ],
};
TOUR.classes.push(...TOUR.shows.filter((x) => x[0] === 'gear'));
const tourSteps = () => { const on = new Set(tabsNow().map(([k]) => k)), it = selTicket(itemsFor('tickets')), slide = !!it && it.max_cents > it.price_cents; return TOUR[classMode() ? 'classes' : 'shows'].filter(([k, s, , , o]) => on.has(k) && (!tour?.pages?.size || (tour.pages.has(k) && s)) && (o?.slide ?? slide) === slide && (o?.qr ?? qrMode()) === qrMode() && (!o?.l || canBook()) && (s !== '.lockrow' || S.pinOn) && (s !== '.gsect' || !classOnly())); };
let tour = null; // the step showing (-1: picking pages), the pages picked (none: all of them) and what was on screen before the tour
function tourGo(i) {
  tour ||= { was: { tab: S.tab, cat: S.cat, cartOpen: S.cartOpen } };
  if (i < 0) { Object.assign(S, tour.was, { tipsOpen: false }); tour.i = -1; tour.pages ||= new Set(); render(); return tourDraw(true); }
  const steps = tourSteps(); if (i >= steps.length) return tourEnd();
  const [k, , , , o = {}] = steps[i], move = S.tab !== k; tour.i = i; S.tipsOpen = false;
  S.tab = k; if (o.c) S.cat = o.c; S.cartOpen = !!o.cart; render(); if (move) loadTab(); tourDraw(true);
}
function tourEnd(back = true) {
  document.querySelector('.tour')?.remove(); if (!tour) return;
  Object.assign(S, tour.was); tour = null; if (back) { render(); loadTab(true); }
}
// Lights up the step's thing and sets the card beside it, or over the bottom of it when it fills the screen. go: scroll to it first.
function tourDraw(go) {
  if (!tour || locked) return;
  const steps = tourSteps(), i = tour.i, pick = i < 0, [, sel, h, t] = pick ? [0, '', 'Tour', 'Pick the pages you want to see.'] : steps[i], G = 14;
  let box = document.querySelector('.tour');
  if (!box) { box = document.createElement('div'); box.className = 'tour'; box.innerHTML = '<div class="tourlit"></div><div class="tourcard" role="dialog" aria-live="polite"></div>'; document.body.appendChild(box); go = true; }
  const lit = box.firstElementChild, card = box.lastElementChild, last = !pick && i === steps.length - 1;
  if (go) {
    card.innerHTML = `${pick ? '' : `<small>${i + 1} of ${steps.length}</small>`}<h3>${esc(h)}</h3><p>${esc(t)}</p>${pick ? `<div class="tourpgs">${tabsNow().map(([k, l]) => `<button data-tp="${k}" class="${tour.pages.has(k) ? 'on' : ''}" aria-pressed="${tour.pages.has(k)}">${k === 'sell' ? 'Tickets and drinks' : l}</button>`).join('')}</div>` : ''}<div>${last ? '' : `<button data-t="x">${pick ? 'close' : 'end tour'}</button>`}${i > 0 || (!pick && tour.pages) ? '<button data-t="b">back</button>' : ''}<button data-t="n" class="on">${last ? 'done' : pick && !tour.pages.size ? 'see it all' : pick || (!i && !tour.pages) ? 'start' : 'next'}</button></div>`;
    card.querySelectorAll('[data-tp]').forEach((b) => b.onclick = () => { tap(); const k = b.dataset.tp; tour.pages.delete(k) || tour.pages.add(k); tourDraw(true); });
    card.querySelectorAll('[data-t]').forEach((b) => b.onclick = () => { tap(); b.dataset.t === 'x' ? tourEnd() : tourGo(tour.i + (b.dataset.t === 'b' ? -1 : 1)); });
  }
  const el = sel ? [...document.querySelectorAll(sel)].find((e) => e.getBoundingClientRect().width) : null;
  if (el && (go || tour.el !== sel + i)) { tour.el = sel + i; el.scrollIntoView({ block: el.offsetHeight > innerHeight * .6 ? 'start' : 'center', inline: 'nearest' }); }
  const r = el?.getBoundingClientRect(), W = innerWidth, H = innerHeight, w = card.offsetWidth, c = card.offsetHeight;
  box.classList.toggle('bare', !r);
  if (!r) return Object.assign(card.style, { left: (W - w) / 2 + 'px', top: (H - c) / 2 + 'px' });
  const L = Math.max(4, r.left - 6), T = Math.max(4, r.top - 6), R = Math.min(W - 4, r.right + 6), B = Math.min(H - 4, r.bottom + 6);
  Object.assign(lit.style, { left: L + 'px', top: T + 'px', width: R - L + 'px', height: B - T + 'px' });
  const x = Math.max(8, Math.min(W - w - 8, (L + R - w) / 2)), y = Math.max(8, Math.min(H - c - 8, (T + B - c) / 2));
  const [a, b] = [[x, B + G], [x, T - c - G], [R + G, y], [L - w - G, y]].find(([p, q]) => p >= 8 && p + w <= W - 8 && q >= 8 && q + c <= H - 8) || [x, H - c - 16];
  Object.assign(card.style, { left: a + 'px', top: b + 'px' });
}
addEventListener('resize', () => tourDraw());
const TABS = [['sell', 'Tickets'], ['money', 'Cash'], ['list', 'Guest list'], ['show', 'Line up'], ['vibe', 'Etiquette'], ['waiver', 'Waiver'], ['gear', 'Settings']];
// Extra tabs stay hidden until someone switches them on in Settings.
const EXTRA = [['waiver', 'Waiver']];
// Classes only (tickets off, classes on): the app becomes a class studio register.
const CTABS = [['buy', 'Purchase classes'], ['cin', 'Check in'], ['drinks', 'Drinks'], ['sales', 'Sales'], ['cal', 'Calendar'], ['waiver', 'Waiver'], ['gear', 'Settings']];
// The register runs either Shows (tickets) or Classes, picked in Settings, never both at once.
// Seth teaches classes and only works that side: no shows section for him.
const classOnly = () => /^seth\b/i.test(S.flyerBy || '');
const classMode = () => classOnly() || S.mode === 'classes';
// The waiver tab follows the Waiver switch in both shows and classes.
const tabsNow = () => (classMode() ? CTABS : TABS).filter(([k]) => tabOn(k));
const catOff = (k) => (classMode() ? k === 'tickets' : k === 'classes' || k === 'checkin');
const tabOn = (k) => !EXTRA.some(([x]) => x === k) || (S.extraTabs || []).includes(k);
const CATS = [['tickets', 'Tickets'], ['drinks', 'Drinks'], ['classes', 'Classes'], ['checkin', 'Check in'], ['snacks', 'Snacks'], ['merch', 'Merch']];

// ---------- render ----------
let simOk = TEST || undefined; // the test register always has its pretend reader, never the QR code
let simOff = false; // the pretend reader after Disconnect reader, until it is found again
const noReader = () => (NATIVE ? !S.reader : simOff);
// Android tablets (the Amazon Fire too) only let an app look for a card reader while location is allowed. Settings shows a
// button for it until it is; after a second "deny" the tablet stops asking, so then the sheet says where the switch is.
const DROID = NATIVE && /Android/.test(navigator.userAgent);
async function readLoc(ask) {
  if (!DROID) return;
  try { const was = S.loc, p = await StripeTerminal[ask ? 'requestPermissions' : 'checkPermissions']({ permissions: ['location'] }); S.loc = p?.location || ''; if (ask || was !== S.loc) { if (S.tab === 'gear' && !locked) render(); } } catch (e) { if (ask) toast(e.message || 'The tablet did not answer', true); }
}
async function allowLoc() {
  await readLoc(true);
  if (S.loc === 'granted') toast('Location is allowed'); else if (S.loc === 'denied') locSheet();
}
function locSheet(why = '') {
  sheet(`<h2>Location is off</h2><p style="color:var(--muted)">The card reader needs it. In the tablet's own Settings, search for location and turn it on, then search for Requiem, open Permissions and allow Location.</p>
    ${why ? `<p style="color:var(--muted);font-size:calc(13px*var(--tz,1))">${esc(why)}</p>` : ''}<div class="acts"><button class="btn main" data-x>Done</button></div>`, (v, close) => { v.querySelector('[data-x]').onclick = () => { close(); readLoc(); }; });
}
async function readBattery() {
  if (!NATIVE || !S.reader || S.reader.sim) return;
  try { const { reader } = await StripeTerminal.getConnectedReader(); if (S.reader && reader?.batteryLevel > 0 && reader.batteryLevel !== S.reader.battery) { S.reader.battery = reader.batteryLevel; if (S.tab === 'gear' && !document.querySelector('.veil') && Date.now() - lastTouch > 700) render(); } } catch {}
}
setInterval(readBattery, 60000);
// Each device gets its own practice reader, so two people testing at once don't share one.
const simDev = (() => { try { let d = localStorage.getItem('simdev'); if (!d) { d = Math.random().toString(36).slice(2, 12); localStorage.setItem('simdev', d); } return d; } catch { return 'web'; } })();
let lastTab = '';
function render() {
  if (penOn) { penLate = true; return; }
  if (S.tab !== 'list') { S.addTo = ''; S.addPlus = false; } if (S.tab !== 'money') S.histEd = null;
  if (S.delMode && (S.tab !== 'list' || S.glView === 'in' || S.glView === 'sales')) S.delMode = S.delAsk = null;
  window.__up = true; // tells the start page these screens started fine (see index.html)
  if (!S.token) return renderLogin();
  if (!tabsNow().some(([k]) => k === S.tab)) S.tab = tabsNow()[0][0];
  if (S.tab === 'buy') S.cat = 'classes';
  if (S.tab === 'drinks') S.cat = 'drinks';
  const evs = S.catalog?.events || [], curEv = evs.find((e) => e.id === S.eventId);
  if (!NATIVE && simOk === undefined && S.token) { simOk = null; api('sim/ok').then((r) => { simOk = !!r.ok; render(); }).catch(() => { simOk = false; render(); }); }
  // A redraw of the same tab keeps the page and the transactions list where they were scrolled.
  const same = lastTab === S.tab, pg = $app.querySelector('.main .page'), keep = pg && same ? pg.scrollTop : 0, keepS = same ? document.getElementById('saleRes')?.scrollTop || 0 : 0; lastTab = S.tab;
  $app.innerHTML = `
    <div class="top"><img src="${IMG}requiem-mark.svg" alt="Requiem" class="rqlogo">
      ${classMode() ? '<div class="ev" style="cursor:default"><span>Classes</span></div>' : `<button class="ev" id="evPick">`}${classMode() ? '' : `${curEv ? `${curEv.flyer ? `<img src="${esc(curEv.flyer)}" alt="">` : ''}<span><small>${esc(when(curEv.starts_at, { weekday: 'short', month: 'short', day: 'numeric' }))}</small>${esc(curEv.class_name || curEv.title)}</span>` : S.catalog ? '<span>Pick a night</span>' : '<span></span>'}</button>`}
      ${S.tab === 'gear' ? '<button id="reloadApp" class="tipsbtn hdrref">refresh app</button>' : NATIVE ? '' : '<button id="webRefresh" class="tipsbtn hdrref" aria-label="Refresh">refresh</button>'}${S.tab === 'gear' || S.tourNew ? `<button id="tourBtn" class="tipsbtn${S.tourNew ? ' on' : ''}">${S.tourNew ? 'take the tour' : 'tour'}</button>` : ''}<button id="tipsBtn" class="tipsbtn${S.tipsOpen ? ' on' : ''}" aria-label="Tooltips for this screen">tooltips</button></div>
    <div class="main">${S.noList && !S.catalog ? noListCard() : !S.catalog && !/^(gear|vibe|waiver)$/.test(S.tab) ? '<div class="nolist"><p>One moment…</p></div>' : VIEWS[S.tab]()}</div>
    <nav class="tabs">${tabsNow().map(([k, l]) => `<button data-tab="${k}" class="${S.tab === k ? 'on' : ''}">${I[k]}<span>${l}</span></button>`).join('')}</nav>`;
  if (keep) { const np = $app.querySelector('.main .page'); if (np) np.scrollTop = keep; }
  if (keepS) { const ns = document.getElementById('saleRes'); if (ns) ns.scrollTop = keepS; }
  wire(); inkFit();
  quoteCheck();
  if (S.tipsOpen) setTimeout(placeTips, 0); else document.querySelector('.tiplayer')?.remove();
  if (tour) setTimeout(tourDraw, 0);
}

// Signed in: keep the sign in, who it is, the tablet's mark, and that person's saved settings.
async function signedIn(j) {
  S.token = j.token; await saveP('token', j.token);
  S.pinOn = j.pin_on !== false; saveP('pinOn', S.pinOn ? '1' : '0'); S.lockSecs = j.lock_secs || 30;
  const was = S.flyerBy;
  // The master PIN belongs to nobody on the door list, so no name stays marked on the work that follows.
  if (j.master) { S.flyerBy = ''; S.tourNew = false; saveP('flyerBy', ''); }
  S.master = !!j.master; saveP('master', j.master ? '1' : '');
  if (j.name) {
    S.flyerBy = j.name; saveP('flyerBy', j.name);
    if (j.prefs) await saveP('prefs:' + j.name, JSON.stringify(j.prefs));
    await usePrefs();
    if (classOnly()) { S.cat = 'classes'; S.cart = []; }
    if (j.name !== was) { S.tab = tabsNow()[0][0]; S.cat = classMode() ? 'classes' : 'tickets'; } // a new person starts on Tickets (or Purchase classes)
  }
}
// In a browser on the live site there is no card reader (the M2 only pairs with the installed app), so the charge
// circle shows a QR code instead: the buyer scans it and pays for their ticket on their own phone, through the site.
const qrMode = () => !NATIVE && simOk === false;
async function ticketQr() {
  if (!S.eventId) return toast('Pick a show at the top first', true);
  const n = S.cart.filter(isTicket).reduce((a, x) => a + (x.qty || 1), 0), rest = S.cart.some((l) => !isTicket(l));
  // The code goes to the website's checkout, which sells tickets at the listed price and nothing else.
  if (rest && !n) return toast('The QR code only sells tickets. Take cash for this, or ring it up on Square.', true);
  let j; try { j = await api(`ticketlink?occ=${encodeURIComponent(S.eventId)}&qty=${n || 1}`); } catch (e) { return toast(e.message, true); }
  const q = qrcode(0, 'M'); q.addData(j.url); q.make();
  sheet(`<h2 style="text-align:center">Scan to buy ${j.qty > 1 ? j.qty + ' tickets' : 'a ticket'}</h2><div class="qrbox">${q.createSvgTag({ cellSize: 8, margin: 2, scalable: true })}</div>
    <p style="text-align:center;color:var(--muted);margin:calc(10px*var(--tz,1)) 0 0">${esc(j.name)} · ${money(j.price_cents)} each plus tax. Once they pay, they show up on the guest list to check in.${rest || S.discount ? ` ${[rest && 'drinks and snacks', S.discount && 'the discount'].filter(Boolean).join(' and ').replace(/^./, (c) => c.toUpperCase())} ${rest ? 'are' : 'is'} not in it.` : ''}</p>
    <div class="acts"><button class="btn main" data-x>Done</button></div>`, (v, close) => { v.querySelector('[data-x]').onclick = close; });
}
// Set a new master PIN: Lief only, confirmed with the one it replaces, then the new one typed twice (6 to 10 digits).
async function newMasterPin() {
  const mine = await askPin('The master PIN you have now'); if (mine == null) return;
  for (;;) {
    const a = await askPin('New master PIN', '6 to 10 digits'); if (a == null) return;
    if (!/^\d{6,10}$/.test(a)) { toast('The master PIN is 6 to 10 digits', true); continue; }
    const again = await askPin('Type it once more'); if (again == null) return;
    if (again !== a) { toast('Those two didn\'t match. Try again.', true); continue; }
    try { await api('pin/master', { pin: a, mine }); toast('The new master PIN is set'); } catch (e) { toast(e.message, true); }
    return;
  }
}
// Reset my own PIN: signed in as yourself, pick 4 new digits and type them twice.
async function myNewPin() {
  if (!myName()) return toast('Sign in with your own PIN first', true);
  for (;;) {
    const a = await askPin('Pick a new 4 digit PIN'); if (a == null) return;
    if (!/^\d{4}$/.test(a)) { toast('A PIN is 4 digits', true); continue; }
    const again = await askPin('Type it once more'); if (again == null) return;
    if (again !== a) { toast('Those two didn\'t match. Try again.', true); continue; }
    try { await api('pin/mine', { pin: a }); toast('Your new PIN is set'); } catch (e) { toast(e.message, true); }
    return;
  }
}
// The PIN pad. As the whole screen it is the sign in; as a cover (after the tablet sleeps or the app reopens)
// it sits over whatever was open and lifts when a PIN is right, so nothing in progress is lost.
// Signs in with what was typed ('' where PINs are off). Gives up after 15 seconds instead of sitting there.
async function signIn(pin) {
  const stop = new AbortController(), t = setTimeout(() => stop.abort(), 15000); let r, j;
  try { r = await fetch(S.server + '/api/pos/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin }), signal: stop.signal }); j = await r.json(); } catch {} finally { clearTimeout(t); }
  if (!j || r.status >= 500 || (!r.ok && DOWN.test(j.error))) throw Object.assign(new Error(noAnswer()), { down: true });
  if (!r.ok) throw Object.assign(new Error(j.error || noAnswer()), { lock: j.lock });
  await signedIn(j);
}
// After eight wrong PINs every pad is locked for 15 minutes and shows the lock out screen, which only the master PIN gets past.
// Each pad asks the server now and then, so the screen comes up on all of them and goes away on all of them by itself.
let testOut = 0; // the test register's own lock out, shown from Settings
function pinPad(host, done, said = '') {
  let pin = '', wrong = false, busy = false, say = said, again = !!said, out = TEST ? testOut : 0, full = false, drawn = '';
  const mins = () => Math.max(1, Math.ceil((out - Date.now()) / 60000)), look = () => (out ? `${mins()} ${full}` : ''), me = host.pad = {};
  const lockTo = (l) => { const was = !!out; out = l?.left ? Date.now() + l.left * 1000 : 0; full = !!l?.full; if (was !== !!out) { pin = ''; wrong = false; say = ''; again = false; } };
  const ask = async () => {
    if (host.pad !== me || !host.isConnected || !host.querySelector('.login')) return;
    if (!busy && !document.hidden) {
      let l = null; if (!TEST) try { const r = await fetch(S.server + '/api/pos/locked', { cache: 'no-store' }); if (r.ok) l = await r.json(); } catch {}
      if (host.pad !== me || !host.querySelector('.login')) return;
      if (l && !busy) lockTo(l); else if (out && out <= Date.now()) { testOut = 0; lockTo(null); }
      if (!busy && look() !== drawn) draw();
    }
    setTimeout(ask, out ? 5000 : 30000);
  };
  const draw = () => {
    host.innerHTML = `<div class="login"><div class="sheet" style="text-align:center">
      <img src="${IMG}requiem-mark.svg" alt="" style="height:calc(72px*var(--tz,1))"><h2 style="margin-top:calc(8px*var(--tz,1))">${out ? 'Locked out' : 'Requiem'}</h2><p style="color:var(--muted);margin:0">${out ? (full ? 'Too many tries' : 'Enter the master PIN') : TEST ? FAKE.pin || 'Test version' : 'Enter your PIN'}</p>
      <div class="pin">${Array.from({ length: Math.max(4, pin.length) }, (_, i) => `<span class="${i < pin.length ? 'f' : ''}"></span>`).join('')}</div>
      <div class="keys">${[1, 2, 3, 4, 5, 6, 7, 8, 9, '⌫', 0, '→'].map((k) => `<button data-k="${k}">${k}</button>`).join('')}</div>
      ${wrong ? '<button class="pcirc bad" id="wrongPin">Wrong PIN</button>' : ''}${say ? `<div class="pinsay" role="alert"><p>${esc(say)}</p>${again ? '<button class="btn main" id="pinAgain">Try again</button>' : ''}</div>` : ''}
      <p style="font-size:calc(12px*var(--tz,1));color:var(--muted);margin-top:calc(14px*var(--tz,1))">${out ? `${full || TEST ? 'Wait' : 'Or wait'} ${mins()} minute${mins() === 1 ? '' : 's'}` : esc(S.server.replace('https://', ''))}</p></div></div>`; drawn = look();
    if (out && full) host.querySelectorAll('.pin,.keys').forEach((x) => x.remove());
    // A wrong PIN shows a red circle; tapping it clears it.
    const wp = host.querySelector('#wrongPin'); if (wp) wp.onclick = () => { tap(); wrong = false; draw(); };
    const ag = host.querySelector('#pinAgain'); if (ag) ag.onclick = () => { if (TEST && !pin) { tap(); return done(); } if (pin) host.querySelector('[data-k="→"]').click(); else { tap(); say = ''; draw(); } };
    host.querySelectorAll('[data-k]').forEach((b) => b.onclick = async () => {
      if (busy) return; // still asking about the last one
      tap(); const k = b.dataset.k; if (k !== '→') { wrong = false; if (say) { say = ''; if (again) pin = ''; again = false; } }
      if (k === '⌫') pin = pin.slice(0, -1);
      else if (k === '→') {
        if (!pin) return;
        // The test register lets any 4 numbers in (or 6, for the master view), and they stay on this screen. The live site never runs with TEST on,
        // and everything the test register does goes to the test server, where PINs are switched off.
        if (TEST && out) { if (pin.length === 6) { testOut = 0; testMaster = true; return done(); } wrong = true; pin = ''; return draw(); }
        if (TEST) { if (pin.length === 4 || pin.length === 6) { testMaster = pin.length === 6; return done(); } toast('Any 4 numbers will do', true); pin = ''; return draw(); }
        busy = true; const slow = setTimeout(() => { if (busy) { say = 'Checking…'; again = false; draw(); } }, 1200);
        // A wrong PIN shows as a red circle on the pad until the next key; anything else (locked out, no answer) stays written
        // there. When nothing answered the PIN is kept, so Try again sends the same one.
        try { say = ''; await signIn(pin); return done(); }
        catch (e) { say = ''; again = !!e.down; if (e.lock) { const was = out; lockTo(e.lock); wrong = !!was && !full; } else if (/^wrong pin$/i.test(e.message)) wrong = true; else say = e.message; if (!again) pin = ''; }
        finally { busy = false; clearTimeout(slow); }
      } else if (pin.length < (TEST ? 6 : 10)) pin += k;
      draw();
    });
  };
  draw(); ask();
}
function renderLogin() { pinPad($app, boot); }
let testBusy = false; // clearing or refilling the test register's data right now
let testIn = false, testMaster = false; // the test register's PIN screen was passed since the page opened
const flagSaid = {}; // when the do not admit warning was last shown for a name
const quickQ = {}, quickRow = {}; // the last save sent for each name, and how the name stood before the saves still on their way
let quickN = 0, quickT = 0, quickGen = 0; // check ins still being saved, and the timer that reloads the list after the last one
let locked = false, pinPassed = false; // pinPassed: a PIN was typed on this cover since the app opened
function unlock() { locked = false; document.querySelector('.lockcover')?.remove(); render(); loadTab(true); keepUp(); }
function lock() { if (!locked && S.token && S.pinOn) cover(); }
function cover() {
  locked = true; document.activeElement?.blur?.(); S.tipsOpen = false; tourEnd(false); document.querySelector('.tiplayer')?.remove(); // the sign in pad gets no tooltips or tour
  const c = document.createElement('div'); c.className = 'lockcover'; document.body.appendChild(c);
  pinPad(c, () => { pinPassed = true; unlock(); });
}

// ---------- crew roles ----------
// The usual jobs on a show night. Roles added with Edit roles show up too.
const ROLES = ['Producer', 'Door', 'Security', 'Promotion'];
// Base roles plus any role someone added from the Line up tab.
// Every role on the list: the usual four plus any added, less any Lief took off in Settings. An added role stays.
const allRoles = () => { const off = (S.info?.roles_hidden || []).map((x) => x.toLowerCase()); return [...ROLES, ...Object.keys(S.info?.role_people || {}).filter((r) => !ROLES.some((x) => x.toLowerCase() === r.toLowerCase()))].filter((r) => !off.includes(r.toLowerCase())); };
// Names for a role: DJs from tonight's lineup (from the flyer), the rest from the role lists.
function lineupDJs() { return [...new Set((S.show?.lineup || []).flatMap((x) => String(x.dj || '').split(/\s+b2b\s+/i)).map((n) => n.replace(/\s*·.*$/, '').trim()).filter((n) => n && !/birthday|hang|doors/i.test(n)))]; }
// Wherever a staff member is picked they show by first name; two who share one get a last initial. Artists and
// anyone typed in by hand keep their whole name, and so does the staff list with phone numbers.
function firstOf(n, pool) {
  const all = pool || [...(S.info?.staff || []).map((p) => p.name), ...Object.values(S.info?.role_people || {}).flat()];
  const key = (x) => String(x).trim().toLowerCase(), parts = String(n).trim().split(/\s+/);
  if (parts.length < 2 || !all.some((x) => key(x) === key(n))) return n;
  const twin = all.some((x) => key(x) !== key(n) && key(x).split(/\s+/)[0] === parts[0].toLowerCase());
  return twin ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
}
// Staff offered when a role is assigned. Someone marked assign: false stays on the phone list but is left out here;
// typing their name into a role still adds them.
const offered = () => (S.info?.staff || []).filter((p) => p.assign !== false).map((p) => p.name);
function peopleFor(role) { const r = String(role || ''); if (/^(dj|artist)/i.test(r)) return lineupDJs(); const rp = S.info?.role_people || {}; const k = Object.keys(rp).find((x) => x.toLowerCase() === r.toLowerCase()); return k ? rp[k] : offered(); }
function crewRoles(sh) {
  const have = (sh?.roles || []).map((r) => ({ role: r.role, people: String(r.people || '').split(',').map((x) => x.trim()).filter(Boolean) }));
  have.splice(0, have.length, ...have.filter((h) => !/^djs?$/i.test(h.role)));
  const extra = allRoles().filter((r) => !have.some((h) => h.role.toLowerCase() === r.toLowerCase())).map((role) => ({ role, people: [] }));
  return [...have, ...extra].sort((a, b) => { const R = allRoles(), ia = R.indexOf(a.role), ib = R.indexOf(b.role); return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib); });
}
// Add role: pick a role (or name a new one), then pick who does it.
function addRoleSheet() {
  sheet(`<h2>Add role</h2><div class="prow">${allRoles().map((r) => `<button class="chip big" data-nr="${esc(r)}">${esc(r)}</button>`).join('')}<button class="chip big" id="nrNew">+ New role</button></div>
    <div id="nrBox" style="display:none"><label>New role</label><input id="nrN" placeholder="Like Sound, Bar or Lights" style="width:100%;padding:calc(12px*var(--tz,1));border:1px solid var(--line);border-radius:0;font-size:calc(16px*var(--tz,1))"></div>
    <div class="acts"><button class="btn o" data-x>Cancel</button><button class="btn main" data-ok style="display:none">Add</button></div>`, (v, close) => {
    v.querySelector('[data-x]').onclick = close;
    v.querySelectorAll('[data-nr]').forEach((b) => b.onclick = () => { close(); assignCrew(b.dataset.nr); });
    v.querySelector('#nrNew').onclick = () => { v.querySelector('#nrBox').style.display = ''; v.querySelector('#nrNew').classList.add('on'); v.querySelector('[data-ok]').style.display = ''; v.querySelector('#nrN').focus(); };
    v.querySelector('[data-ok]').onclick = async () => {
      const r = v.querySelector('#nrN').value.trim(); if (!r) return toast('Pick a role or type a new one', true);
      const name = r[0].toUpperCase() + r.slice(1);
      try { S.info = await api('roles', { role: name }); render(); } catch (e) { return toast(e.message, true); }
      close(); assignCrew(allRoles().find((x) => x.toLowerCase() === name.toLowerCase()) || name);
    };
  });
}
// Assign: tap Assign (or the name already there), then one tap on a person sets it and closes. No confirm step.
// Settings: add a name to the people who work the door.
function doorAddSheet() {
  // Everyone already on the door, then a line to add someone new. With PINs on, tapping a name puts the PIN pad up
  // so that person can sign in; with PINs off it just marks them as the one on the door.
  const names = peopleFor('Door');
  sheet(`<h2>The door</h2><div class="prow">${names.map((n) => `<button class="chip big${n === S.flyerBy ? ' on' : ''}" data-an="${esc(n)}"${lookOf(n)}>${esc(firstOf(n))}</button>`).join('')}</div>
    <input id="arO" placeholder="New person" enterkeyhint="done" style="width:100%;padding:calc(12px*var(--tz,1));border:1px solid var(--line);border-radius:0;font-size:calc(16px*var(--tz,1));margin-top:calc(8px*var(--tz,1))">
    <div class="acts"><button class="btn o" data-x>Cancel</button><button class="btn main" data-ok>Add</button></div>`, (v, close) => {
    const add = async (n) => { close(); try { S.info = await api('roles', { role: 'Door', add: n }); render(); toast(`${firstOf(n)} is on the door list`); } catch (e) { toast(e.message, true); } };
    v.querySelectorAll('[data-an]').forEach((b) => b.onclick = async () => { tap(); close(); if (S.pinOn) return b.dataset.an === S.flyerBy ? null : lock(); S.flyerBy = b.dataset.an; saveP('flyerBy', S.flyerBy); await usePrefs(); render(); });
    const o = v.querySelector('#arO'), go = () => (o.value.trim() ? add(o.value.trim()) : toast('Type a name', true));
    o.onkeydown = (e) => { if (e.key === 'Enter') go(); };
    v.querySelector('[data-ok]').onclick = () => { tap(); go(); }; v.querySelector('[data-x]').onclick = close;
  });
}
// Everyone on the role shows lit. Tap names to light or unlight as many as you like; the role saves when the sheet
// closes (done, or a tap outside it). A name typed under "someone else" is added lit.
function assignCrew(role) {
  const r0 = crewRoles(S.show).find((x) => x.role === role); if (!r0) return;
  const picked = new Set(r0.people);
  // The door offers only the people who work the door (Thomas and others on the staff list don't); other roles offer the whole staff.
  const names = [...new Set([...r0.people, ...peopleFor(role), ...(/^door/i.test(role) ? [] : offered())].filter(Boolean))];
  const chip = (n) => `<button class="chip big${picked.has(n) ? ' on' : ''}" data-an="${esc(n)}"${lw(firstOf(n))}>${esc(firstOf(n))}</button>`;
  const v = sheet(`<h2>${esc(role)}</h2><div class="prow" id="arP">${names.map(chip).join('')}</div>
    <input id="arO" placeholder="Someone else" enterkeyhint="done" style="width:100%;padding:calc(12px*var(--tz,1));border:1px solid var(--line);border-radius:0;font-size:calc(16px*var(--tz,1));margin-top:calc(8px*var(--tz,1))">
    <div class="acts"><button class="btn main" data-ok>Assign</button></div>`, (v, close) => {
    let saved = false;
    const finish = async () => {
      if (saved) return; saved = true; close();
      const list = crewRoles(S.show), r = list.find((x) => x.role === role); if (!r) return;
      const now = [...picked]; if (now.length === r.people.length && now.every((n) => r.people.includes(n))) return;
      r.people = [...r.people.filter((n) => picked.has(n)), ...now.filter((n) => !r.people.includes(n))];
      try { await saveRoles(list); } catch (e) { toast(e.message, true); }
    };
    const wire = (b) => b.onclick = () => { tap(); const n = b.dataset.an; if (picked.has(n)) picked.delete(n); else picked.add(n); b.classList.toggle('on', picked.has(n)); };
    v.querySelectorAll('[data-an]').forEach(wire);
    const o = v.querySelector('#arO');
    // The names are saved as one line per role with commas between, so a comma or colon can't be part of a name.
    const typed = () => {
      const n = o.value.replace(/[,:]/g, ' ').replace(/\s+/g, ' ').trim(); o.value = ''; if (!n) return; picked.add(n);
      if (!v.querySelector(`[data-an="${CSS.escape(n)}"]`)) { v.querySelector('#arP').insertAdjacentHTML('beforeend', chip(n)); wire(v.querySelector('#arP').lastElementChild); }
      else v.querySelector(`[data-an="${CSS.escape(n)}"]`).classList.add('on');
    };
    o.onkeydown = (e) => { if (e.key === 'Enter') typed(); };
    v.querySelector('[data-ok]').onclick = () => { tap(); typed(); finish(); };
    v.onclick = (e) => { if (e.target === v) { typed(); finish(); } };
  });
  return v;
}
// Line up and crew saves go out one after another, each built on the one before, so quick edits never undo each other.
let showN = 0, showQ = Promise.resolve();
async function saveShow(part, body) {
  const id = S.eventId, n = ++showN, was = S.show; S.show = { ...S.show, ...part }; render();
  const go = () => api('show/' + id, body), t = showQ.then(go, go); showQ = t.catch(() => {});
  try { const j = await t; if (S.eventId !== id || n !== showN) return; S.show = j; S.money = null; render(); }
  catch (e) { if (S.eventId === id && n === showN) { S.show = was; render(); } throw e; }
}
async function saveRoles(list) {
  const text = list.filter((r) => r.people.length).map((r) => `${r.role}: ${r.people.join(', ')}`).join('\n');
  await saveShow({ roles: list.filter((r) => r.people.length).map((r) => ({ role: r.role, people: r.people.join(', ') })) }, { roles: text || ' ' });
}

async function saveLineup(list) {
  const text = list.map((r) => [r.stage || 'Inside', r.time_label || '', r.dj].join(' | ')).join('\n');
  await saveShow({ lineup: list }, { lineup: text || ' ' });
}
// A set's time is picked on the tablet's own clock wheel, not typed. It is kept as a short label ("9p to 10:30p").
// setTimes reads a label back into the two clock fields; a label typed some other way reads as blank and is kept until a time is picked.
const setLabel = (hm) => { const [h, m] = hm.split(':').map(Number); return (h % 12 || 12) + (m ? ':' + String(m).padStart(2, '0') : '') + (h < 12 ? 'a' : 'p'); };
function setTimes(label) {
  const m = [...String(label || '').matchAll(/(\d{1,2})(?::(\d\d))?\s*([ap])m?\b/gi)].slice(0, 2);
  const one = (x) => (x ? String((Number(x[1]) % 12) + (x[3].toLowerCase() === 'p' ? 12 : 0)).padStart(2, '0') + ':' + (x[2] || '00') : '');
  return [one(m[0]), one(m[1])];
}
function setSheet(i) {
  const list = (S.show?.lineup || []).map((r) => ({ ...r })), cur = i == null ? { stage: list[list.length - 1]?.stage || 'Inside', time_label: '', dj: '' } : list[i];
  let stage = /^out/i.test(cur.stage || '') ? 'Outside' : 'Inside';
  const inp = 'width:100%;padding:calc(12px*var(--tz,1));border:1px solid var(--line);border-radius:0;font-size:calc(16px*var(--tz,1))';
  const tm = setTimes(cur.time_label);
  sheet(`<h2>${i == null ? 'Add an artist' : 'Edit artist'}</h2><label>Artist</label><input id="sd" value="${esc(cur.dj)}" style="${inp}"><label>Stage</label><div class="prow" id="ssR"></div><label>Time</label><div class="trow"><input id="st1" type="time" step="300" value="${tm[0]}" style="${inp}"><span>to</span><input id="st2" type="time" step="300" value="${tm[1]}" style="${inp}"></div>${cur.time_label && !tm[0] ? `<p class="sub" style="margin:calc(6px*var(--tz,1)) 0 0">Now: ${esc(cur.time_label)}. Pick a time to change it.</p>` : ''}
    <div class="acts">${i == null ? '' : '<button class="btn o" data-rm style="color:var(--bad)">Remove</button>'}<button class="btn o" data-x>Cancel</button><button class="btn main" data-ok>Save</button></div>`, (v, close) => {
    const drawSt = () => { v.querySelector('#ssR').innerHTML = ['Inside', 'Outside'].map((x) => `<button class="chip big${x === stage ? ' on' : ''}" data-ss="${x}">${x}</button>`).join(''); v.querySelectorAll('[data-ss]').forEach((b) => b.onclick = () => { stage = b.dataset.ss; drawSt(); }); };
    drawSt();
    v.querySelector('[data-x]').onclick = close;
    let sent = false;
    v.querySelector('[data-rm]')?.addEventListener('click', async () => { if (sent) return; sent = true; list.splice(i, 1); close(); try { await saveLineup(list); } catch (e) { toast(e.message, true); } });
    v.querySelector('[data-ok]').onclick = async () => {
      const t1 = v.querySelector('#st1').value, t2 = v.querySelector('#st2').value;
      const r = { dj: v.querySelector('#sd').value.trim().replace(/[|,]/g, ' '), stage, time_label: t1 ? setLabel(t1) + (t2 ? ' to ' + setLabel(t2) : '') : cur.time_label && !tm[0] ? cur.time_label : '' };
      if (!r.dj) return toast('Add a name', true);
      if (sent) return; sent = true;
      if (i == null) list.push(r); else list[i] = r; close(); try { await saveLineup(list); } catch (e) { toast(e.message, true); }
    };
  });
}
// ---------- sell ----------
const lineKey = (it, price) => it.product_id + ':' + (price ?? '');
function cartTotals() {
  const bp = S.catalog?.rate_bp || 81875, d = S.discount;
  let left = d?.type === 'off' ? d.value : 0, gross = 0, sub = 0, tax = 0;
  for (const l of S.cart) {
    const before = l.unit * l.qty; gross += before;
    let after = before;
    if (d?.type === 'pct') after = Math.round(before * (1 - d.value / 100));
    else if (d) { const cut = Math.min(left, before); after = before - cut; left -= cut; }
    sub += after; tax += l.taxable ? Math.round((after * bp) / 1e6) : 0;
  }
  const count = S.cart.reduce((a, l) => a + l.qty, 0), q = S.quote;
  // Free Pilates classes: the server worked out the numbers for this cart and person, so show those.
  if (q?.intro && q.key === quoteKey()) return { gross, off: gross - q.subtotal_cents, sub: q.subtotal_cents, tax: q.tax_cents, total: q.subtotal_cents + q.tax_cents, count, intro: q.intro };
  return { gross, off: gross - sub, sub, tax, total: sub + tax, count };
}
// A person's first 3 Pilates drop ins are free. The server decides; this asks it whenever the cart or the person changes.
const quoteKey = () => (S.customer && S.cart.length ? JSON.stringify([S.cart.map((l) => [l.product_id, l.qty, l.unit]), S.customer.id || [S.customer.name, S.customer.phone, S.customer.email], S.discount?.id, S.discount?.value]) : '');
let quoteBusy = '';
async function quoteCheck() {
  const k = quoteKey();
  if (!k) { S.quote = null; return; }
  if (S.quote?.key === k || quoteBusy === k) return;
  quoteBusy = k;
  try { const j = await api('quote', orderBody('card')); if (quoteKey() === k) { const had = S.quote?.intro; S.quote = { key: k, ...j }; if (j.intro || had) render(); } } catch {} finally { quoteBusy = ''; }
}
const discLabel = (d) => (d.type === 'pct' ? `${+d.value}% off` : `${money(d.value)} off`);
// Tickets in the sale are counted with − and + beside the show, so their line in the sale has none.
// Everything sold here is sold at the door, whatever the ticket was called when it was rung up (Lief, Dec 29 2026).
const atDoor = (n) => String(n || '').replace(/\bonline (tickets?)\b/gi, 'Door $1');
const isTicket = (l) => S.catalog?.items?.find((i) => i.product_id === l.product_id)?.kind === 'ticket';
// Cash or charge with nothing in the sale, on a show: a little note, and the ticket − + light up.
const nudgeOk = () => !!document.getElementById('fPlus') || (S.cat === 'tickets' && !(S.catalog?.events || []).find((e) => e.id === S.eventId && e.past));
function nudgeTickets() { nudge(document.getElementById('fPlus')?.closest('.stepper'), 'Add more than 0 tickets'); }
// Points at what needs doing: a short note, the page darkens around it, and it lights up. Any tap clears it.
function nudge(el, msg) {
  if (!el) return toast(msg, true);
  toast(msg);
  el.scrollIntoView?.({ block: 'nearest' });
  el.classList.remove('nudge'); void el.offsetWidth; el.classList.add('nudge');
  document.querySelector('.nudgeveil')?.remove();
  const r = el.getBoundingClientRect(), v = document.createElement('div'); v.className = 'nudgeveil';
  v.style.cssText = `--x:${r.left - 8}px;--y:${r.top - 8}px;--w:${r.width + 16}px;--h:${r.height + 16}px`;
  document.body.appendChild(v);
  const off = () => { v.remove(); el.classList.remove('nudge'); document.removeEventListener('pointerdown', off, true); };
  setTimeout(() => document.addEventListener('pointerdown', off, true), 50);
  setTimeout(off, 8000);
}
function itemsFor(cat) {
  const items = (S.catalog?.items || []).filter((i) => i.category === cat);
  // Tickets stay in date order; picking one never moves it.
  if (cat === 'tickets') return items.sort((a, b) => String(a.starts_at || '').localeCompare(String(b.starts_at || '')));
  return items;
}
function tile(it) {
  const inCart = S.cart.filter((l) => l.product_id === it.product_id).reduce((a, l) => a + l.qty, 0);
  const ini = it.name.replace(/[^A-Za-z0-9 ]/g, '').split(' ').filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  const price = it.max_cents ? `${short(it.price_cents)} to ${short(it.max_cents)}` : short(it.price_cents);
  const label = it.event && it.kind !== 'pack' ? it.name.replace(it.event + ' · ', '') : it.name;
  const pic = it.image || it.flyer;
  // A drink or snack: the photo in a circle with its name and price under it, where they can be read.
  // With no photo yet the circle says the name instead.
  if (it.kind === 'item' || it.kind === 'snack') return `<button class="itile" data-add="${it.product_id}"><span class="tile${pic ? '' : ' nopic'}">${pic ? `<img src="${esc(pic)}" alt="" loading="lazy">` : `<i>${esc(label)}</i>`}${inCart ? `<span class="qty">${inCart}</span>` : ''}</span>${pic ? `<b>${esc(label)}</b>` : ''}<small>${price}</small></button>`;
  return `<button class="tile${S.flyerFor === it.product_id ? ' sel' : ''}" data-add="${it.product_id}" ${pic ? '' : ` style="background:${color(it.name)}"`}>
    ${pic ? `<img src="${esc(pic)}" alt="" loading="lazy">` : `<span class="ini">${esc(ini)}</span>`}
    ${it.starts_at && !(pic && it.event && it.kind === 'ticket') ? `<span class="when">${esc(when(it.starts_at, { weekday: 'short', month: 'numeric', day: 'numeric' }))}</span>` : ''}
    ${inCart ? `<span class="qty">${inCart}</span>` : ''}
    ${it.kind === 'pack' && it.token_qty ? `<span class="shade"><div class="nm packn">${it.token_qty}</div><div class="pr">${price} · ${short(Math.round(it.price_cents / it.token_qty))} each</div></span>`
      // A ticket tile with a flyer is just the flyer: no date or price on it.
      : pic && it.event && it.kind === 'ticket' ? ''
      : `<span class="shade"><div class="nm">${esc(it.event && it.kind === 'ticket' ? it.event : label)}</div><div class="pr">${it.event && it.kind === 'ticket' ? esc(label) + ' · ' : ''}${price}</div></span>`}</button>`;
}
// Classes: one flyer per class (all its days together). Options: 1 class, then 5, 10 or 20 pack.
// 1 class means pick a date.
function classStage(items) {
  const byTitle = new Map();
  for (const it of items.filter((i) => i.class_key)) {
    const t = it.class_name.split(' · ')[0];
    if (!byTitle.has(t)) byTitle.set(t, { title: t, image: it.image, dates: [] });
    byTitle.get(t).dates.push(it);
  }
  const groups = [...byTitle.values()]; groups.forEach((g) => g.dates.sort((a, b) => a.starts_at.localeCompare(b.starts_at)));
  const packs = items.filter((i) => i.kind === 'pack' && i.token_qty).sort((a, b) => a.token_qty - b.token_qty);
  const evTitle = (S.catalog?.events || []).find((e) => e.id === S.eventId)?.class_name?.split(' · ')[0];
  const cur = groups.find((g) => g.title === S.classFor) || groups.find((g) => g.title === evTitle) || groups[0];
  // Buttons use the teacher's photo (the class's drop in item), never the flyer.
  groups.forEach((g) => { g.photo = g.dates.find((d) => d.photo)?.photo || g.image; });
  const tiles = groups.map((g) => `<button class="tile${cur && cur.title === g.title ? ' sel' : ''}" data-class="${esc(g.title)}">${g.photo || g.image ? `<img src="${esc(g.photo || g.image)}" alt="" loading="lazy">` : ''}
    <span class="shade"><div class="nm">${esc(g.title)}</div></span></button>`).join('');
  if (!cur) return `<div class="grid">${packs.map(tile).join('') || '<div class="empty">No classes coming up.</div>'}</div>`;
  const inSale = (pid) => S.cart.filter((l) => l.product_id === pid).reduce((a, l) => a + l.qty, 0);
  const one = packs.find((p) => p.token_qty === 1), drop = cur.dates.find((d) => d.price_cents) || cur.dates[0];
  const opt = S.classOpt || 'one';
  const opts = [['one', '1 class', drop ? money(drop.price_cents || one?.price_cents || 0) : ''], ...packs.filter((p) => p.token_qty > 1).map((p) => [p.product_id, `${p.token_qty} pack`, `${money(p.price_cents)} · ${short(Math.round(p.price_cents / p.token_qty))} each`])];
  const optRow = opts.map(([k, l, sub]) => { const n = k === 'one' ? 0 : inSale(k);
    return `<button class="optchip${opt === k ? ' on' : ''}" data-copt="${esc(k)}"><b>${l}</b><small>${sub}${n ? ` · ${n} in sale` : ''}</small></button>`; }).join('');
  const dates = cur.dates.map((d) => { const n = inSale(d.product_id);
    return `<button class="datechip${n ? ' on' : ''}" data-cdate="${d.product_id}"><b>${esc(when(d.starts_at, { month: 'numeric', day: 'numeric' }))}</b><small>${d.price_cents ? money(d.price_cents) : 'Free'}${n ? ' · ' + n + ' in sale' : ''}</small></button>`; }).join('');
  const oneBody = `<p class="fwhen">Pick a date</p><div class="dates" style="margin:calc(6px*var(--tz,1)) 0 calc(12px*var(--tz,1))">${dates}</div>`;
  const packBody = opt !== 'one' ? `<div class="dates" style="margin:calc(6px*var(--tz,1)) 0 calc(12px*var(--tz,1))"><button class="btn main" data-cpack="${esc(opt)}" style="padding:calc(16px*var(--tz,1)) calc(26px*var(--tz,1));font-size:calc(17px*var(--tz,1))">Add the ${esc(opts.find((o) => o[0] === opt)?.[1] || 'pack')}</button></div>` : '';
  S.curClass = cur;
  // Same layout as tickets: flyer on top, then the name, then the choices.
  // The picked class shows in the panel; only the other classes stay on the left to swap in.
  return `<div class="stage">${tiles ? `<div class="grid narrow">${tiles}</div>` : ''}<section class="fpanel noflyer">
    <div class="hrow"><h2>${esc(cur.title)}</h2></div>
    <div class="dates" style="margin:calc(4px*var(--tz,1)) 0 calc(6px*var(--tz,1))">${optRow}</div>
    ${opt === 'one' ? oneBody : packBody}
    ${bookFor()}</section></div>`;
}
// Who the class is booked for: search someone on file or add them new. It rides on the sale.
function bookFor() {
  const c = S.customer;
  return `<div class="card bookfor"><div class="hrow"><h3>Book for</h3>${c ? '<button class="btn o sm" id="bfClear" style="margin-left:auto">Change</button>' : ''}</div>
    ${c ? `<div class="bfwho"><b>${esc(c.name || c.phone || c.email)}</b><small>${esc([c.phone, c.email].filter(Boolean).join(' · '))}${c.balance != null ? ` · ${c.balance} token${c.balance === 1 ? '' : 's'}` : ''}</small></div>`
    : `<input id="bfq" class="search" placeholder="Search name, phone or email" autocomplete="off" style="width:100%"><div id="bfres"></div>
      <div class="bfnew"><input id="bfn" placeholder="Name"><input id="bfp" placeholder="Phone" data-num="tel" inputmode="none"><input id="bfe" placeholder="Email" inputmode="email"><button class="chip" id="bfk">in the know</button><button class="btn main" id="bfAdd">Add</button></div>`}</div>`;
}
function wireBookFor() {
  const on = (sel, fn) => document.querySelectorAll(sel).forEach((el) => (el.onclick = (e) => { tap(); fn(el, e); }));
  on('#bfClear', () => { S.customer = null; render(); });
  // "in the know" is their yes to the email list; it only lights up, nothing redraws while they type.
  on('#bfk', (b) => b.classList.toggle('on'));
  on('#bfAdd', () => {
    const c = { name: document.getElementById('bfn').value.trim(), phone: document.getElementById('bfp').value.trim(), email: document.getElementById('bfe').value.trim(), news: document.getElementById('bfk').classList.contains('on') };
    if (!c.name || c.phone.replace(/\D/g, '').length < 10 || !/^\S+@\S+\.\S+$/.test(c.email)) return nudge(document.getElementById(!c.name ? 'bfn' : c.phone.replace(/\D/g, '').length < 10 ? 'bfp' : 'bfe'), 'Add their name, a 10 digit phone and an email');
    S.customer = c; render();
  });
  const q = document.getElementById('bfq'); if (!q) return;
  let t; q.oninput = () => { clearTimeout(t); t = setTimeout(async () => {
    const box = document.getElementById('bfres'); if (!box) return;
    if (q.value.trim().length < 2) return (box.innerHTML = '');
    const j = await api('door/search', { q: q.value }).catch(() => ({ results: [] }));
    box.innerHTML = j.results.map((c) => `<button class="row tapin" data-bf="${c.id}" style="width:100%;text-align:left"><div class="n"><b>${esc(c.name || '(no name)')}</b><small>${esc(c.phone || c.email || '')} · ${c.balance} token${c.balance === 1 ? '' : 's'}</small>${c.flagged ? '<span class="tag bad">do not admit</span>' : ''}</div></button>`).join('') || '<p style="color:var(--muted)">No one found. Add them below.</p>';
    box.querySelectorAll('[data-bf]').forEach((b) => b.onclick = () => { S.customer = j.results.find((c) => c.id === b.dataset.bf); render(); });
  }, 250); };
}
function addClassDate(pid) {
  const it = S.catalog.items.find((i) => i.product_id === pid); if (!it) return;
  const k = lineKey(it, null), ex = S.cart.find((l) => l.key === k);
  if (ex) ex.qty++; else S.cart.push({ key: k, product_id: it.product_id, name: when(it.starts_at, { weekday: 'short', month: 'short', day: 'numeric' }), event: it.class_name, unit: it.price_cents, qty: 1, taxable: it.taxable, price_cents: null });
  render(); toast('Added');
}
function color(s) { const c = ['#1f5f4f', '#8f5371', '#2d6f8f', '#7a5a2f', '#4a5d8f', '#6d3f5c', '#2f7d62', '#9a4a3a']; let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return c[h % c.length]; }

// The review bar is a highlighter stroke: a new one when it shows up or its count changes.
let barInk = null;
// What the review bar calls the sale: tickets alone are door sales, anything else is items.
const saleWords = (n) => (S.cart.every(isTicket) ? `${n > 1 ? n + ' ' : ''}door sale` : `${n} item`) + (n === 1 ? '' : 's');
const barMark = (n) => (barInk?.n === n ? barInk : barInk = { n, k: inkSeed() }).k;
const VIEWS = {
  buy() { return VIEWS.sell(); },
  drinks() { return VIEWS.sell(); },
  cin() { return `<div class="reg">${checkinStage()}</div>`; },
  cal() { return calView(); },
  sell() {
    const t = cartTotals(); if (!S.cart.length || S.cartOpen) barInk = null;
    const items = itemsFor(S.cat);
    return `<div class="reg"><div class="left">
      ${S.tab === 'buy' || S.tab === 'drinks' ? '' : `<div class="cats">${CATS.filter(([k]) => !catOff(k)).filter(([k]) => k === 'tickets' || k === 'drinks' || k === 'snacks' || k === 'classes' || k === 'checkin' || (S.catalog?.items || []).some((i) => i.category === k)).map(([k, l]) => `<button data-cat="${k}" class="${S.cat === k ? 'on' : ''}">${l}</button>`).join('')}</div>`}
      ${S.cat === 'checkin' ? checkinStage() : S.cat === 'classes' ? classStage(items) : S.cat === 'tickets' && items.length ? ticketStage(items)
        : S.cat === 'drinks' ? drinkRows(items)
        : `<div class="grid">${items.map(tile).join('')}${['snacks', 'merch'].includes(S.cat) ? EDIT_ITEMS : items.length ? '' : '<div class="empty">Nothing here yet.</div>'}</div>`}</div>
      <aside class="cart ${S.cartOpen ? 'open' : ''}"><h3>Current sale ${S.cartOpen ? '<button id="closeCart" style="float:right;font-size:calc(15px*var(--tz,1));color:var(--muted);margin-left:calc(10px*var(--tz,1))">Close</button>' : ''}</h3>
        <div class="lines">${S.cart.map((l, i) => `<div class="line"><div class="n${isTicket(l) ? ' isin' : ''}">${isTicket(l) ? swipe(l.name, { id: l.mark ||= 'm' + inkSeed(), checked_in_at: 1, stroke: '' }) : esc(l.name)}${l.event ? `<small>${esc(l.event)}</small>` : ''}</div>
          ${isTicket(l) ? `<div class="q"><b>${l.qty > 1 ? l.qty + ' ×' : ''}</b></div>` : `<div class="q"><button data-dec="${i}">−</button><b>${l.qty}</b><button data-inc="${i}">+</button></div>`}<div class="a">${money(l.unit * l.qty)}</div></div>`).join('')}</div>
        ${['drinks', 'snacks', 'merch'].includes(S.cat) && S.cart.length ? `<div class="cdisc cartdisc">${discChips()}</div>` : ''}
        ${S.customer ? `<div class="who"><span>👤 ${esc(S.customer.name || S.customer.phone || S.customer.email)}</span><button id="clearWho" style="color:var(--plum);font-weight:600">Remove</button></div>` : ''}
            <div class="tot">${t.off ? `<div><span>${esc([t.intro ? `Free class${t.intro === 1 ? '' : 'es'} (first 3)` : '', S.discount?.name].filter(Boolean).join(' + '))}</span><span>−${money(t.off)}</span></div>` : ''}<div><span>GRT</span><span>${money(t.tax)}</span></div><div class="big"><span>Total</span><span>${money(t.total)}</span></div></div>
        <div class="pay"><button class="btn o redclear" id="clear" ${S.cart.length ? '' : 'disabled'}>Clear</button><button class="btn o${S.cart.length ? '' : ' dim'}" id="cash" ${S.cart.length || nudgeOk() ? '' : 'disabled'}>Cash${S.cart.length ? `<small style="display:block;font-size:calc(12px*var(--tz,1));opacity:.75">${money(t.off ? Math.floor(t.sub / 100) * 100 : t.sub)}</small>` : ''}</button><button class="btn main${S.cart.length || qrMode() ? '' : ' dim'}" id="charge" ${qrMode() || S.cart.length || nudgeOk() ? '' : 'disabled'}>${qrMode() ? 'QR' : S.cart.length ? 'Charge ' + money(t.total) : 'Charge'}</button></div>
      </aside></div>
      ${S.cart.length && !S.cartOpen ? `<button class="btn main mini-cart" id="openCart"><b class="isin"><span class="mk" data-k="${barMark(t.count)}" data-ink=""><span class="mt">${saleWords(t.count)} · Review ${money(t.total)}</span></span></b></button>` : ''}`;
  },

  list() {
    const abc = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' });
    const paid = [...S.guests.filter((g) => g.grp === 'tickets').map((g) => ({ ...g, via: g.paid_via || 'cash', kind: 'g' })),
      ...S.bookings.map((b) => ({ id: b.id, name: b.name || 'Walk up', via: viaOf(b), plus: 0, plus_in: 0, checked_in_at: b.checked_in_at, amount_cents: b.amount_cents, kind: 'b', qty: b.qty, sale: b.sale, with: b.with, ...('stroke' in b ? { stroke: b.stroke } : {}) }))].sort(abc);
    // Extra tickets with no name of their own stand by the buyer as +1 circles. Each is still its own ticket, counted and checked in by itself.
    const byId = new Map(paid.map((p) => [p.id, p])), solo = paid.filter((p) => { const h = p.with && byId.get(p.with); if (h) (h.extra ||= []).push(p); return !h; });
    const list = S.guests.filter((g) => g.grp !== 'tickets').sort(abc);
    const heads = list.reduce((n, g) => n + 1 + g.plus, 0);
    const inn = S.guests.reduce((n, g) => n + (g.checked_in_at ? 1 : 0) + (g.plus_in || 0), 0) + S.bookings.filter((b) => b.checked_in_at).length;
    const extra = ticketRows().find((r) => r.est), byVia = {}; paid.forEach((p) => { const k = payLabel(p.via); byVia[k] = (byVia[k] || 0) + 1; });
    const pOrder = (S.permanent || []).map((p) => p.name.toLowerCase()), rank = (x) => { const i = pOrder.indexOf(x.name.toLowerCase()); return i < 0 ? 999 : i; };
    // The bar at the bottom only narrows the Guests column; the other lists stay whole.
    const crewRows = list.filter((x) => x.grp === 'permanent' || x.grp === 'crew').sort((a, b) => rank(a) - rank(b)).map((x) => guestRow(x)).join('');
    // Each column's title carries how many are in out of how many are on it (plus ones counted).
    const cnt = (a) => { const all = a.reduce((n, g) => n + 1 + (g.plus || 0), 0), here = a.reduce((n, g) => n + (g.checked_in_at ? 1 : 0) + (g.plus_in || 0), 0); return `<small class="glcnt">${all ? here + ' / ' + all : 0}</small>`; };
    // The bar at the bottom adds names: guests, friends and crew say which list the next name goes on, +1 gives it a plus one.
    const bar = `<div class="glbar${canBook() ? ' four' : ''}"><input class="search" id="gq" type="search" enterkeyhint="go" autocomplete="off" placeholder="${addHint()}" value="${esc(S.guestQ)}">${ADDTO().map((g) => `<button class="btn${addTo() === g ? ' main' : ''}" data-qg="${g}">${g}</button>`).join('')}<button class="btn${S.addPlus ? ' main' : ''}" id="addPlus">+1</button></div>`;
    return `<div class="showcols"><div class="page glpage">
      <div class="stat"><button class="card salesbtn${S.glView === 'sales' ? ' on' : ''}" data-glv="sales"><b>${extra ? '~' : ''}${paid.length + (extra?.qty || 0)}</b>ticket sales</button><button class="card salesbtn${S.glView === 'in' ? ' on' : ''}" data-glv="in"><b>${inn}</b>in the door</button><button class="card salesbtn${S.glView === 'list' ? ' on' : ''}" data-glv="list"><b>${heads}</b>on the guest list</button></div>${sqWarn()}
      ${S.glView === 'sales' ? `<div class="card salescard"><div class="hrow"><h3>Ticket sales</h3><span class="vias"><button class="via viab${!S.viaF ? ' on' : ''}" data-viaf="">All ${paid.length}</button>${Object.entries(byVia).map(([k, n]) => `<button class="via viab${S.viaF === k ? ' on' : ''}" data-viaf="${k}">${k} ${n}</button>`).join('')}</span></div>
        <div class="rowgrid">${doorLine()}${solo.filter((p) => !p.sale && (!S.viaF || payLabel(p.via) === S.viaF)).map(paidRow).join('') || (paid.length ? '' : `<p style="color:var(--muted)">No tickets sold yet.</p>`)}</div></div>${bar}</div></div>`
      : S.glView === 'in' ? `<div class="card"><div class="hrow"><h3>In the door</h3></div>
        <div class="rowgrid">${[doorLine(), ...S.guests.filter((g) => g.checked_in_at || g.plus_in).sort(abc).map((g) => guestRow(g)), ...solo.filter((p) => (p.checked_in_at || p.extra?.some((x) => x.checked_in_at)) && p.kind === 'b' && !p.sale).map(paidRow)].join('') || '<p style="color:var(--muted)">no one is dancing...yet...</p>'}</div></div>${bar}</div></div>`
      // Three stacks: tickets on their own, guests, and friends with crew under them. Narrow screens put the last two under each other.
      : `<div class="glcols${S.glView === 'list' ? ' three' : ''}">${((c) => `${c.tickets ? `<div class="glc a">${c.tickets}</div>` : ''}<div class="glc b">${c.guests}</div><div class="glc c">${c.friends}${c.crew}</div>`)(Object.fromEntries([['tickets', 'Tickets'], ['guests', 'Guests'], ['crew', 'Requiem crew'], ['friends', 'Friends']].filter(([k]) => k !== 'tickets' || S.glView !== 'list').map(([k, l]) => [k, (() => {
        const of = k === 'tickets' ? paid : list.filter((x) => (k === 'crew' ? x.grp === 'permanent' || x.grp === 'crew' : x.grp === k));
        const rows = k === 'crew' ? crewRows : k === 'tickets' ? doorLine() + solo.filter((x) => !x.sale).map(paidRow).join('') : of.map((x) => guestRow(x)).join('');
        return `<div class="card gl-${k}${shut('gl' + k)}${S.delMode === k ? ' delmode' : ''}"><div class="hrow"><h3 data-fold="gl${k}">${l}${cnt(of)}</h3></div><div class="glnames${k === 'tickets' && solo.filter((x) => !x.sale).length > 12 ? ' many' : ''}">${rows || `<p style="color:var(--muted)">${k === 'tickets' ? 'No tickets sold yet.' : k === 'crew' ? 'No crew yet.' : 'No one yet.'}</p>`}</div></div>`; })()])))}</div>${bar}</div></div>`}`;
  },

  show() {
    const sh = S.show;
    if (!sh) return `<div class="page"><h2>Show</h2><p style="color:var(--muted)">Loading…</p></div>`;
    const stages = [...new Set(sh.lineup.map((s) => s.stage))];
    return `<div class="showcols"><div class="page lineup3"><div class="lcol"><div class="hrow"><h2>Artists</h2></div><div class="stages">${stages.length ? stages.map((st) => `<div class="card"><div class="grp">${esc(st)}</div>${sh.lineup.map((s, i) => s.stage === st ? `<button class="set setbtn" data-set="${i}"><span class="t">${esc(s.time_label)}</span><span>${esc(s.dj)}</span><span class="ed">Edit</span></button>` : '').join('')}</div>`).join('') : '<div class="card" style="color:var(--muted)">No artists for this night yet.</div>'}</div>${canBook() ? '<button class="btn main" id="addSet">Add artist</button>' : ''}</div>
      <div class="lcol"><div class="hrow"><h2>Crew</h2></div><div class="card">${crewRoles(sh).map((r) => `<div class="rolerow"><div class="rleft"><span class="rname">${esc(r.role)}</span>${r.people.length ? `<span class="rppl">${r.people.map((n) => `<button class="rwho" data-assignrole="${esc(r.role)}">${esc(firstOf(n))}</button>`).join('')}</span>` : ''}</div><button class="btn o sm" data-assignrole="${esc(r.role)}">Assign</button></div>`).join('')}</div>
        <button class="btn main" id="assignBtn">Add role</button>
    </div>
      <div class="lcol"><div class="hrow"><h2>Staff</h2></div>
      <div class="card stafflist">${(S.info?.staff || []).map((p) => `<div class="row staff"><div class="n"><b>${esc(p.name)}</b>${p.role && !/^door$/i.test(p.role) ? `<small>${esc(p.role)}</small>` : ''}</div>${p.phone ? `<span class="tel">${esc(p.phone)}</span>` : '<span style="color:var(--muted)">no number</span>'}</div>`).join('') || '<span style="color:var(--muted)">No staff list yet.</span>'}</div></div></div></div>`;
  },

  // Classes mode has no Cash tab, so the same sale finder gets its own tab there.
  sales() { return `<div class="page sales">${salesCard()}<p class="sub">A card refund goes back to the card it was paid with. A cash refund comes out of the drawer.</p></div>`; },

  // Two columns that stack on their own, so nothing on one side ever waits for the height of the other.
  money() {
    const m = S.money;
    if (!m) return `<div class="page"><h2>Cash</h2><p style="color:var(--muted)">${S.eventId ? 'Loading…' : 'Pick the night at the top first.'}</p></div>`;
    const d = m.drawer, diff = d.last_count?.expected != null ? d.last_count.cents - d.last_count.expected : null; // as it stood when it was counted
    const line = (label, v, sign = '') => `<div class="mline"><span>${label}</span><span>${sign}${money(v)}</span></div>`;
    return `<div class="showcols"><div class="page money"><div class="mcol">
      <div class="card drawer${shut('drawer')}"><h2 data-fold="drawer">Cash drawer${sum1(d.expected ? money(d.expected) + ' in the box' : 0)}</h2>
        <div class="big">${money(d.expected)}</div><p class="sub">should be in the box</p>
        ${line('To pay', m.owed)}${line('Paid', m.paid)}${line('Starting cash', d.start)}${line(`Cash sales (${d.sales.count})`, d.sales.cents, '+ ')}${d.added ? line('Cash added', d.added, '+ ') : ''}${d.removed ? line('Cash taken out', d.removed, '− ') : ''}${d.paid_cash ? line('Paid out in cash', d.paid_cash, '− ') : ''}${m.square?.cash.c ? `<div class="mline sqcash"><span>Cash taken on Square, not counted here</span><span>${money(m.square.cash.c)}</span></div>` : ''}
        ${d.last_count ? `<div class="mline count"><span>Last count ${esc(when(d.last_count.at, { hour: 'numeric', minute: '2-digit' }))}${d.last_count.by ? ' · ' + esc(d.last_count.by) : ''}</span><span>${money(d.last_count.cents)} ${diff == null ? '' : diff === 0 ? '✓' : `(${diff > 0 ? 'over' : 'short'} ${money(Math.abs(diff))})`}</span></div>` : ''}
        <div class="acts4"><button class="btn o" data-dk="start">Starting cash</button><button class="btn o" data-dk="in">Add cash</button><button class="btn o" data-dk="out">Take out cash</button><button class="btn main" data-dk="count">Count drawer</button></div>
        ${drawerHist(d)}
      </div>
      ${m.revenue && padWide() ? drinkTotals(m) : ticketTotals()}</div>${m.revenue ? `<div class="mcol sums">${padWide() ? ticketTotals() : drinkTotals(m)}${revTotals(m)}</div>` : ''}<div class="mcol"><div class="card payouts${shut('payouts')}"><h2 data-fold="payouts">Payouts${sum1(m.owed + m.paid ? money(m.owed + m.paid) + ' total · ' + money(m.owed) + ' to pay' : 0)}</h2>
        ${payRows(m)}
        ${djsToPay(m).length > 1 ? `<div class="row pay"><div class="n"><b>All artists</b></div><button class="pamt${allAmt(m) == null ? ' unset' : ''}" id="setDjs">${allPct(m) != null ? `${+allPct(m)}%` : allAmt(m) == null ? '$' : inCirc(allAmt(m))}</button><button class="toggle paybtn${S.payOpen === 'all' ? ' open' : ''}" id="payDjs">Pay</button></div>${S.payOpen === 'all' ? payDrawer() : ''}` : ''}
        <button class="row pay addrow" id="addPay"><div class="n"><b>New person</b></div><span class="pamt unset">+</span></button></div>${salesCard()}</div></div></div>`;
  },

  vibe() {
    const list = S.info?.etiquette;
    return `<div class="page vibe vibe2"><div><h2>Dance floor etiquette</h2>
      ${list ? `<ul class="etq">${list.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : '<p style="color:var(--muted)">Loading…</p>'}${S.info?.etiquette_footer ? `<p class="etqfoot">${esc(S.info.etiquette_footer)}</p>` : ''}</div>
    </div>`;
  },

  waiver() {
    const w = S.info?.waiver;
    if (!w) return `<div class="page"><h2>Waiver</h2><p style="color:var(--muted)">Loading…</p></div>`;
    return `<div class="page waiver"><h2>Waiver</h2>
      ${S.info?.etiquette?.length ? `<div class="card wetq"><h3>Dance floor etiquette</h3><ul class="etq">${S.info.etiquette.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>${S.info?.etiquette_footer ? `<p class="etqfoot">${esc(S.info.etiquette_footer)}</p>` : ''}</div>` : ''}
      <div class="card wtext">${esc(w).replace(/\n/g, '<br>')}</div>
      <div class="card"><label>Full name</label><input id="wn" autocomplete="off">
        <div style="display:flex;gap:calc(8px*var(--tz,1))"><div style="flex:1"><label>Phone</label><input id="wp" data-num="tel" inputmode="none" autocomplete="off"></div><div style="flex:1"><label>Email</label><input id="we" inputmode="email" autocomplete="off"></div></div>
        <label style="display:flex;gap:calc(10px*var(--tz,1));align-items:center;margin-top:calc(14px*var(--tz,1));font-size:calc(16px*var(--tz,1));color:var(--ink)"><input type="checkbox" id="wa" style="width:calc(26px*var(--tz,1));height:calc(26px*var(--tz,1));flex:none"> I have read this waiver and agree to it.</label>
        <label>Sign here</label><canvas id="wsig" class="sigpad"></canvas>
        <div class="acts"><button class="btn o" id="wclear">Clear</button><button class="btn main" id="wsign">Sign</button></div></div></div>`;
  },

  gear() {
    const names = [...peopleFor('Door')];
    if (S.flyerBy && !names.includes(S.flyerBy)) names.unshift(S.flyerBy);
    const n = S.net || {};
    return `<div class="page gear"><h2>Settings</h2>
      <div class="card gdoor"><div class="grp">Working the door</div>
        ${S.pinOn ? '' : `<div style="display:flex;gap:calc(8px*var(--tz,1));flex-wrap:wrap">${names.map((nm) => `<button class="chip${S.flyerBy === nm ? ' on' : ''}" data-door="${esc(nm)}"${lookOf(nm)}>${esc(firstOf(nm))}</button>`).join('') || '<span style="color:var(--muted)">Add staff in Line up first.</span>'}</div>`}
        ${S.pinOn && S.flyerBy ? `<div class="whoc"><span class="chip on"${lookOf(S.flyerBy)}>${esc(firstOf(S.flyerBy))}</span></div>` : ''}
        <p style="color:var(--muted);margin:calc(8px*var(--tz,1)) 0 0">${S.flyerBy ? `Signed in. All cash counts and payouts are marked as <b style="color:var(--ink)">${esc(firstOf(S.flyerBy))}</b>.` : S.pinOn ? 'Signed in with the master PIN.' : 'Tap your name.'}</p>
        <div class="gbtns">${S.pinOn ? '<button class="btn o" id="lockNow">Switch person</button>' : ''}<button class="btn o" id="doorAdd">Assign</button>${S.pinOn ? '<button class="btn o" id="pinSheet">PINs</button>' : ''}${TEST ? `<button class="btn o" id="seeOut">Lock out screen</button><button class="btn ${S.testAsk === 'clear' ? 'bad' : 'o'}" data-tdata="clear">${S.testAsk === 'clear' ? 'Clear it?' : 'Clear all data'}</button><button class="btn ${S.testAsk === 'restore' ? 'bad' : 'o'}" data-tdata="restore">${S.testAsk === 'restore' ? 'Restore?' : 'Restore test data'}</button>` : ''}</div>
        ${S.pinOn ? `<div class="grp" style="margin-top:calc(12px*var(--tz,1))">Ask for a PIN after</div><div class="prow lockrow">${[[30, '30 sec'], [120, '2 min'], [600, '10 min'], [3600, '1 hour'], [10800, '3 hours']].map(([n, l]) => `<button class="chip${S.lockSecs === n ? ' on' : ''}" data-ls="${n}">${l}</button>`).join('')}</div>` : ''}</div>
      <div class="card gconn"><div class="grp">Connections</div>
        <p><span class="netdot ${n.ok ? 'on' : n.ok === false ? 'off' : ''}"></span>${n.ok ? `Online · the register answers in ${n.ms} ms${n.type ? ` · ${esc(n.type)}` : ''}` : n.ok === false ? 'Offline. Check the wifi on the iPad.' : 'Checking…'}</p>
        <p>${NATIVE || simOk ? `<span class="netdot ${noReader() ? 'off' : 'on'}"></span>` : ''}${S.reader ? `<b>${esc(S.reader.label)}</b> · battery <b>${S.reader.battery > 0 ? Math.round(Math.min(1, S.reader.battery) * 100) + '%' : 'not reported yet'}</b>${S.reader.charging ? ' · charging' : ''}` : NATIVE || simOff ? 'No reader connected.' : simOk ? '<b>Pretend reader</b> connected.' : 'Card readers connect from the installed app on the iPad or Android tablet.'}</p>
        ${S.sq?.on ? `<p><span class="netdot ${sqLate() ? 'off' : 'on'}"></span>${esc(sqSays(S.sq))}</p>` : ''}
        <div class="gbtns"><button class="btn o sm" id="pingNow">Refresh</button>${NATIVE ? `${DROID && S.loc && S.loc !== 'granted' ? '<button class="btn o" id="allowLoc">Allow location</button>' : ''}<button class="btn o" id="findReader">Find reader</button>${S.server.includes('requiem-test') ? `<button class="btn o" id="simReader">Test reader</button>` : ''}` : simOff ? '<button class="btn o" id="findReader">Find reader</button>' : ''}${NATIVE || simOk ? `<button class="btn ${noReader() ? 'o' : 'bad'}" id="dropReader">Disconnect reader</button>` : ''}</div>
        ${S.reader && (S.reader.sw || (S.readerUpdate != null && S.readerTo)) ? `<p style="font-size:calc(12px*var(--tz,1));color:var(--muted)">${S.reader.sw ? `reader software ${esc(S.reader.sw)}` : ''}${S.readerUpdate != null && S.readerTo ? ` · updating to ${esc(S.readerTo)}` : ''}</p>` : ''}
        <p style="font-size:calc(12px*var(--tz,1));color:var(--muted)">${NATIVE ? (window.__remote ? `Screens updated ${esc(when(new Date(window.__remote * 1000).toISOString(), { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}` : 'Using the built in screens') : `Requiem ${esc(typeof __VERSION__ !== 'undefined' ? __VERSION__ : '')}`}</p>${NATIVE && /Android/.test(navigator.userAgent) ? `<p style="font-size:calc(12px*var(--tz,1));color:var(--muted)">Android web engine ${esc((navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] || '?')}</p>` : ''}</div>
      <div class="card gsect"${classOnly() ? ' hidden' : ''}><div class="grp">Sections</div><div style="display:flex;gap:calc(8px*var(--tz,1));flex-wrap:wrap">${[['shows', 'Shows'], ['classes', 'Classes']].map(([k, l]) => `<button class="chip${(S.mode || 'shows') === k ? ' on' : ''}" data-mode="${k}">${(S.mode || 'shows') === k ? '✓ ' : ''}${l}</button>`).join('')}<span style="width:100%;height:0"></span>${EXTRA.map(([k, l]) => `<button class="chip ${(S.extraTabs || []).includes(k) ? 'on' : ''}" data-xtab="${k}">${(S.extraTabs || []).includes(k) ? '✓ ' : ''}${l}</button>`).join('')}${[['usd', '$'], ['pct', '%']].map(([k, l]) => `<button class="chip${(S.tipMode || 'usd') === k ? ' on' : ''}" data-tipm="${k}">${(S.tipMode || 'usd') === k ? '✓ ' : ''}Tips in ${l}</button>`).join('')}</div></div>
      <div class="card glook">${sizeRow()}<div class="grp">Look</div>${[1, 0].map((d) => `<div class="lkrow">${THEMES.filter((t) => t[2] === d).map((t) => `<button class="chip ${S.theme === t[0] ? 'on' : ''}" data-theme="${t[0]}" style="--sw:${t[4]};--sf:${t[5]}">${d ? 'dark' : 'light'}<br>${t[1]}</button>`).join('')}</div>`).join('')}${canBook() ? `<div class="grp" style="margin-top:calc(6px*var(--tz,1))">Roles</div><div class="rolechips">${allRoles().map((r) => `<button class="chip${S.roleAsk === r ? ' ask' : ''}" data-rmrole="${esc(r)}"${lw(r)}>${S.roleAsk === r ? 'remove?' : esc(r)}</button>`).join('')}<button class="chip addrole${S.roleAdd ? ' on' : ''}" id="roleAdd">add role</button></div>${S.roleAdd ? '<div class="rolein"><input id="roleNew" placeholder="Like Sound or Bar" enterkeyhint="done"><button class="chip" id="roleSave">add</button></div>' : ''}` : ''}</div>
</div>`;
  },
};

const PAY = { cash: 'Cash', pos: 'Card', card: 'Card', keyed: 'Card', online: 'Online', venmo: 'Venmo', zelle: 'Zelle', token: 'Tokens', comp: 'Comp', square: 'Square', squarecash: 'Square cash' };
// Ticket sales for the night on the Cash tab: online vs in person, by payment, guests and who's in.
// Transactions: one search bar on the Cash tab. Classes show past sales with nothing typed.
const BRAND = { visa: 'Visa', mastercard: 'Mastercard', amex: 'Amex', discover: 'Discover', diners: 'Diners', jcb: 'JCB', unionpay: 'UnionPay', eftpos_au: 'eftpos', interac: 'Interac' };
const WALLET = { apple_pay: 'Apple Pay', google_pay: 'Google Pay', samsung_pay: 'Samsung Pay' };
// A website purchase: how many of its tickets a refund takes off the list, and whether anyone on it is already in.
function webSays(r) {
  const n = r.ids.length, l = (S.bookings || []).filter((b) => r.ids.includes(b.id)), i = l.length ? l.filter((b) => b.checked_in_at).length : r.in;
  return { n: n === 1 ? '1 ticket' : n + ' tickets', in: !i ? '' : n === 1 ? 'Already in.' : i === n ? `All ${n} are already in.` : `${i} of the ${n} ${i === 1 ? 'is' : 'are'} already in.` };
}
// The refund question comes into view inside the list itself. The page around it stays where it is.
function refSee(box) { const r = box.querySelector('.refrow:has(.refq)')?.getBoundingClientRect(), b = box.getBoundingClientRect(); if (r) box.scrollTop += r.bottom > b.bottom ? Math.min(r.bottom - b.bottom, r.top - b.top) : r.top < b.top ? r.top - b.top : 0; }
// Whose sale it is and how much goes back, for the PIN pad.
const refSays = (r) => { const w = r.web && webSays(r); return esc([r.name, w && w.n, money(r.web ? r.back : r.total_cents) + (r.method === 'cash' ? ' in cash' : ' to the card')].filter(Boolean).join(' · ')) + (w && w.in ? `<br><b>${w.in}</b>` : ''); };
function saleRows() {
  const rows = S.sales;
  if (rows == null) return `<p class="sub">${S.salesOff ? "Can't reach the sales right now." : 'Looking…'}</p>`;
  if (!rows.length) return '<p class="sub">No sales yet.</p>';
  return rows.map((r) => `<div class="row refrow${r.status === 'refunded' ? ' gone' : ''}"><div class="n"><b>${r.name ? esc(r.name) + ' · ' : ''}${money(r.total_cents)} · ${r.square || r.web ? PAY[r.method] : r.method === 'cash' ? 'Cash' : r.card ? `${BRAND[r.card.brand] || 'Card'} ${esc(r.card.last4)}${r.card.wallet ? ' · ' + (WALLET[r.card.wallet] || 'phone') : ''}` : 'Card'}</b><small>${esc(when(r.at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))} · ${esc(r.web ? r.items : atDoor(r.items))}${r.tip_cents ? ' · tip ' + money(r.tip_cents) : ''}${r.part ? ' · ' + money(r.part) + ' refunded' : ''}${r.manual ? ' · marked by hand' : ''}</small>${r.web && S.refundAsk === r.order_id ? (({ n, in: i }) => `<small class="refsay">${n} ${n === '1 ticket' ? 'comes' : 'come'} off the list.${i ? ` <b>${i}</b>` : ''}</small>`)(webSays(r)) : ''}</div>
    ${r.status === 'refunded' ? '<span class="tag">Refunded</span>' : r.square ? (r.manual ? over() ? '' : `<button class="btn o sm" data-sqoff="${r.order_id}">${S.refundAsk === r.order_id ? 'Yes, remove' : 'Remove'}</button>` : '<span class="tag">Refund on Square</span>') : r.web && !r.can ? '<span class="tag">No card on file</span>' : r.pack ? '<span class="tag">Refund on the admin page</span>' : S.refundAsk === r.order_id ? `<span class="refq">Refund ${money(r.web ? r.back : r.total_cents)}${r.method === 'cash' ? ' in cash' : ' to the card'}?</span><button class="btn bad sm" data-refgo="${r.order_id}">Yes, refund</button><button class="btn o sm" data-refno>No</button>` : `<button class="btn o sm" data-refask="${r.order_id}">Refund</button>`}</div>`).join('');
}
// Tap the card to open it over the whole page and read down the list.
function salesCard() {
  return `<div class="card salesfind${S.salesOpen ? ' open' : ''}${shut('sales')}"><div class="sftop"><h2 data-fold="sales">Transactions${txSum()}</h2></div><div id="saleRes">${saleRows()}</div></div>`;
}
// A PIN pad in a sheet. Gives back the digits typed, or null if it was closed.
// Every pad starts at four dots, so nothing hints at a longer PIN; a fifth and sixth dot appear only as they are typed.
function askPin(title, note = '') {
  return new Promise((ok) => {
    let pin = '';
    const veil = sheet(`<h2 style="text-align:center">${esc(title)}</h2>${note ? `<p style="color:var(--muted);text-align:center;margin:0 0 calc(8px*var(--tz,1))">${note}</p>` : ''}<div class="pin"></div><div class="keys">${[1, 2, 3, 4, 5, 6, 7, 8, 9, '⌫', 0, '→'].map((k) => `<button data-k="${k}">${k}</button>`).join('')}</div>`, (v, close) => {
      const dots = () => { v.querySelector('.pin').innerHTML = Array.from({ length: Math.max(4, pin.length) }, (_, i) => `<span class="${i < pin.length ? 'f' : ''}"></span>`).join(''); };
      v.querySelectorAll('[data-k]').forEach((b) => b.onclick = () => {
        tap(); const k = b.dataset.k;
        if (k === '⌫') pin = pin.slice(0, -1);
        else if (k === '→') { if (!pin) return; close(); return ok(pin); }
        else if (pin.length < 10) pin += k;
        dots();
      });
      dots();
    });
    // Tapping outside closes the pad with nothing typed.
    veil.onclick = (e) => { if (e.target === veil) { veil.remove(); ok(null); } };
  });
}
let saleSeq = 0;
// Which side a sale belongs to: the classes side, or the show picked at the top.
const saleScope = () => (classMode() ? 'class' : S.eventId ? 'show:' + S.eventId : '');
async function loadSales() {
  const seq = ++saleSeq, box = () => document.getElementById('saleRes');
  // The classes side lists class sales only; a show lists its own tickets and the drinks sold at it.
  const scope = saleScope();
  try { const j = await api('sales?' + (classMode() ? 'all=1' : '') + (scope ? '&scope=' + encodeURIComponent(scope) : '')); if (seq !== saleSeq) return; S.sales = j.sales; S.salesFor = scope; S.salesOff = false; }
  // With no answer the list that's up stays up. With none up yet, the box says so instead of "No sales yet."
  catch (e) { if (seq !== saleSeq) return; if (S.salesFor !== scope) S.sales = null; if (!S.sales) { S.salesOff = true; toast(e.message, true); } }
  if (box()) box().innerHTML = saleRows();
}
// Every panel folds from a tap anywhere across its top (the title row), not only on the
// title's words. Buttons up there keep their own jobs. Transactions, when it's spread open, closes back down first.
function foldHead(e) {
  const t = e.target; if (!(t instanceof Element)) return null;
  const card = t.closest('.card'), f = card?.querySelector('[data-fold]'); if (!f) return null;
  if (t.closest('button,input,select,textarea,a,summary') && !t.closest('[data-fold]')) return null;
  const bottom = f.getBoundingClientRect().bottom;
  return e.clientY <= bottom + 6 ? f : null;
}
document.addEventListener('click', (e) => {
  const f = foldHead(e); if (!f) return;
  const k = f.dataset.fold; tap();
  if (k === 'sales' && S.salesOpen) S.salesOpen = false; else S.fold = { ...(S.fold || {}), [k]: !S.fold?.[k] };
  render();
});
// The refund buttons only redraw the list.
function wireSales() {
  const card = document.querySelector('.salesfind');
  if (card) card.onclick = (e) => {
    if (S.salesOpen || foldHead(e) || e.target.closest('input,button')) return;
    tap(); S.salesOpen = true; render();
  };
  const box = document.getElementById('saleRes');
  if (box) box.onclick = async (e) => {
    const b = e.target.closest('button'); if (!b) return; tap();
    if (b.dataset.sqoff) { const id = b.dataset.sqoff; if (S.refundAsk !== id) { S.refundAsk = id; box.innerHTML = saleRows(); return; } b.disabled = true; S.refundAsk = null; try { await api('square/unmanual', { order_id: id }); } catch (err) { toast(err.message, true); } await loadSales(); await loadGuests(true).catch(() => {}); const sh = S.eventId, m = await api('money/' + sh).catch(() => null); if (m && S.eventId === sh && S.tab === 'money') { S.money = m; render(); } return; }
    if (b.dataset.refask) { S.refundAsk = b.dataset.refask; box.innerHTML = saleRows(); refSee(box); }
    else if ('refno' in b.dataset) { S.refundAsk = null; box.innerHTML = saleRows(); }
    else if (b.dataset.refgo) {
      // A PIN again before any money goes back: the person's own, or the master. An old show takes the master.
      if (box.busy) return; box.busy = true; const row = S.sales?.find((x) => x.order_id === b.dataset.refgo), pin = await askPin(over() ? 'Master PIN to refund' : 'Your PIN to refund', row ? refSays(row) : ''); box.busy = false; if (pin == null) return;
      if (TEST && !/^(\d{4}|\d{6})$/.test(pin)) return toast('Wrong PIN. Nothing was refunded.', true); // the test takes any 4 or 6 numbers
      if (TEST && over() && pin.length !== 6) return toast('Only the master PIN can refund an old show. Nothing was refunded.', true);
      b.disabled = true;
      try { const r = await api('refund', { order_id: b.dataset.refgo, pin }); toast(r.method === 'cash' ? `Hand back ${money(r.total_cents)} in cash` : `Refunded ${money(r.total_cents)} to the card`); }
      catch (err) { toast(err.message === noAnswer() ? 'No answer. Check this sale again before another try.' : err.message, true); }
      S.refundAsk = null; await loadSales();
      if (S.tab === 'money' && S.eventId) { try { const id = S.eventId, m = await api('money/' + id); if (S.eventId === id) { S.money = m; await loadGuests(); render(); } } catch {} }
    }
  };
}
// Cash page boxes fold down to their title: tap the title to close or open one.
const shut = (k) => (S.fold?.[k] ? ' shut' : '');
// A folded box keeps one line beside its title: the number that box is for.
const sum1 = (t) => `<small class="foldsum">${t}</small>`;
// For transactions: how many sales the list holds and what they add up to (refunds left out).
const txSum = () => { if (!S.sales) return ''; const r = S.sales.filter((x) => x.status !== 'refunded'); return sum1(r.length ? r.length + (r.length === 1 ? ' sale' : ' sales') + ' · ' + money(r.reduce((a, x) => a + (x.total_cents || 0) - (x.tip_cents || 0), 0)) : 0); }; // tips aside, this is the same money as total revenue
// A payout change shows on the row at once and saves behind it. Saves go out one at a time in the order they were
// tapped, and the list from the server is taken once the last one is back. A row still being added has no id yet,
// so it can't be tapped until then.
// A name that has just been marked paid gets its stroke drawn across, like someone checked in. It is only a mark: the shape comes
// from the name and the moment it was paid, so it is the same everywhere until it's unpaid.
// A name is highlighted once it's paid, and as soon as it's put down for Square; that stroke stays the same once it's paid there.
const payInked = (p) => p.paid_at || p.method === 'square';
const payMark = (p) => p.name + (p.method === 'square' ? p.id : p.paid_at);
let payHold = 0; // the server's list waits for a stroke that is still running
function payDraw(p) {
  const k = inkHash(payMark(p)) % 1e6, m = document.querySelector(`.row.pay.paid .mk[data-k="${k}"]`), el = m?.closest('.n'), t = m?.lastElementChild; if (!t?.offsetWidth) return;
  const nw = Math.round(t.offsetWidth / inkZ(t) * 2), s = `t${inkW(nw + 200)},${k},${nw}`, pal = inkPalette().id;
  inkLast[k + '|' + pal + '|'] = k + '|' + pal + '||' + s; el.classList.remove('isin'); inkPut(el, { checked_in_at: 1, stroke: s }); el.removeAttribute('aria-pressed'); payHold = performance.now() + 450;
}
const payWait = (j) => new Promise((r) => setTimeout(() => r(j), Math.max(0, payHold - performance.now())));
let payQ = Promise.resolve(), payN = 0, payWas = null; // payWas: the list as it stood before the saves still on their way
function paySave(path, body, paint) {
  if (!payN) payWas = structuredClone(S.money); const show = S.eventId, had = new Set(S.money.payouts.filter(payInked).map(payMark)); paint(); const m = S.money, un = m.payouts.filter((p) => !p.paid_at), sum = (l) => l.reduce((a, p) => a + (p.amount_cents || 0), 0);
  m.owed = sum(un); m.paid = sum(m.payouts) - m.owed; render(); m.payouts.filter((p) => payInked(p) && !had.has(payMark(p))).forEach(payDraw); payN++;
  const back = (j) => { if (--payN || !j || S.eventId !== show) return; S.money = j; if (S.tab === 'money') render(); };
  payQ = payQ.then(() => api(path, body)).then(payWait).then(back, (e) => { toast(e instanceof TypeError ? 'No connection, so that was not saved' : e.message, true); return api('money/' + show).then(back, () => back(payWas)); });
}
// Changes every artist still to pay on screen right away (line up artists not on the list yet join it), while the
// change saves behind it.
function artistsNow(change) {
  const m = S.money, dj = (r) => /^(dj|artist)/i.test(r || '');
  m.suggest.filter((x) => dj(x.role) && !x.open).forEach((x) => m.payouts.push({ id: '', name: x.name, role: 'Artist', amount_cents: 0, amount_set: 0, sort: 1e6 }));
  m.suggest = m.suggest.filter((x) => !(dj(x.role) && !x.open));
  m.payouts.filter((p) => dj(p.role) && !p.paid_at && p.method !== 'square').forEach(change);
}
// DJs on the night who aren't paid yet: on the payout list unpaid, or on the line up and not on the list yet.
function djsToPay(m) {
  const dj = (r) => /^(dj|artist)/i.test(r || '');
  return [...m.payouts.filter((p) => dj(p.role) && !p.paid_at && p.method !== 'square').map((p) => p.name), ...m.suggest.filter((x) => dj(x.role) && !x.open).map((x) => x.name)];
}
// The amount every artist still to pay shares, if they all have the same one (null when any is unset or they differ).
// The percent every artist still to pay shares, if they're all on the same split (null otherwise).
function allPct(m) {
  if (m.suggest.some((x) => /^(dj|artist)/i.test(x.role || '') && !x.open)) return null;
  const l = m.payouts.filter((p) => /^(dj|artist)/i.test(p.role || '') && !p.paid_at && p.method !== 'square');
  const a = [...new Set(l.map((p) => p.pct))]; return l.length && a.length === 1 && a[0] != null ? a[0] : null;
}
function allAmt(m) {
  if (m.suggest.some((x) => /^(dj|artist)/i.test(x.role || '') && !x.open)) return null;
  const l = m.payouts.filter((p) => /^(dj|artist)/i.test(p.role || '') && !p.paid_at && p.method !== 'square');
  if (l.some(unsetAmt)) return null;
  const a = [...new Set(l.map((p) => p.amount_cents || 0))];
  return a.length === 1 ? a[0] : null;
}
// A payout nobody has given an amount yet shows the bare $. An amount someone set, $0 included, shows as money.
const unsetAmt = (p) => !p.amount_cents && !p.amount_set && (!p.paid_at || !['cash', 'square'].includes(p.method));
// A percentage split is worth its percent of the show's ticket money (the server's figure, or the guest list's).
const splitWorth = (pc) => Math.round((S.money?.split_base ?? ticketCents()) * pc / 100);
// What a payout's $ circle reads: a split still to pay shows its percent; anything else its dollars.
// A thousand dollars or more gets its comma, drops empty cents and goes a size down when it's long, so it fits the circle.
const inCirc = (c) => { if (Math.abs(c) < 100000) return money(c); const t = '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0 }); return t.length > 7 ? `<span class="lng">${t}</span>` : t; };
const amtLabel = (p) => (p.pct != null && !p.paid_at && p.method !== 'square' ? `${+p.pct}%` : inCirc(p.amount_cents));
// The payout list in one steady order: artists in line up order, then the door, then every other role, with a
// person keeping their place whether or not they have an amount or have been paid yet.
function payRows(m) {
  const rank = (r) => (/^(dj|artist)/i.test(r || '') ? 0 : /^door/i.test(r || '') ? 1 : 2), order = m.order || [];
  const at = (name, fallback) => { const k = order.indexOf(String(name).toLowerCase()); return k < 0 ? fallback : k; };
  // Lief swiped this row left: a red delete circle stands in for its $ and pay circles until it's tapped or she taps away.
  const del = (key) => `<button class="btn delgo" data-pdel="${key}">Delete</button>`;
  const payBtns = (p) => `<button class="pamt${unsetAmt(p) ? ' unset' : ''}" data-pamt="${p.id}">${unsetAmt(p) ? '$' : amtLabel(p)}</button>
          ${p.paid_at ? `<button class="toggle on${S.unpayAsk === p.id ? ' ask' : ''}" data-punpay="${p.id}">${S.unpayAsk === p.id ? 'Unpay?' : 'Paid'}</button>` : p.method === 'square' ? `<button class="toggle sqtodo" data-psq="${p.id}">Square</button>` : `<button class="toggle paybtn${S.payOpen === 'p:' + p.id ? ' open' : ''}" data-pp="${p.id}">Pay</button>`}`;
  const rows = [
    ...m.payouts.map((p) => ({ r: rank(p.role), k: at(p.name, 1e6 + (p.sort || 0)), h: `<div class="row pay ${payInked(p) ? 'paid' : ''}" data-pdk="${p.id}"><div class="n${payInked(p) ? ' isin' : ''}"><b>${payInked(p) ? swipe(p.name, { id: payMark(p), checked_in_at: 1, stroke: '' }) : esc(p.name)}</b><small>${esc(roleName(p.role || ''))}${!p.paid_at && p.method === 'square' ? ' · ACH payment pending' : ''}${p.paid_at ? ` · ${esc(paidIn(p.method))} ${esc(when(p.paid_at, { hour: 'numeric', minute: '2-digit' }))}` : ''}</small></div>
          ${S.payDel === p.id ? del(p.id) : payBtns(p)}</div>${S.payOpen === 'p:' + p.id ? payDrawer() : ''}` })),
    // A role nobody is on yet (open) shows as the role; tapping its name picks who.
    ...m.suggest.map((x, i) => ({ r: rank(x.role), k: at(x.name, -1), h: `<div class="row pay"${x.open ? '' : ` data-pdk="s:${i}"`}><div class="n"${x.open ? ` data-vopen="${i}"` : ''}><b>${esc(roleName(x.open ? x.role : x.name))}</b><small>${x.open ? 'unassigned' : esc(roleName(x.role))}</small></div>${S.payDel === 's:' + i ? del('s:' + i) : `<button class="pamt unset" data-vamt="${i}" aria-label="Set the amount">$</button><button class="toggle paybtn" data-pv="${i}">Pay</button>`}</div>` })),
  ];
  return rows.sort((a, b) => a.r - b.r || a.k - b.k).map((x) => x.h).join('');
}
// What went in and out of the drawer. Each entry has an edit circle: the amount and what it was for open right under it. Cash taken out
// that is an expense is changed on the expense itself, so both sides follow. Sales and payouts are changed where they live.
const histOf = (id) => S.money?.drawer.entries.find((e) => e.id === id), histNote = (e) => (e.kind === 'out' && e.note === 'To the safe' ? 'To the safe' : { start: 'Starting cash', in: 'Added', out: 'Taken out', count: 'Counted' }[e.kind]);
function drawerHist(d) {
  if (S.histEd && !d.entries.some((e) => e.id === S.histEd.id)) S.histEd = null;
  const h = S.histEd; if (!d.entries.length) return '';
  return `<details class="dhist"${S.histOpen ? ' open' : ''}><summary>History</summary>${d.entries.map((e) => { const on = h?.id === e.id, name = histNote(e);
    return `<div class="row dhrow"><div class="n"><b>${name} ${money(e.cents)}</b><small>${[esc(when(e.at, { hour: 'numeric', minute: '2-digit' })), esc(e.by || ''), e.tix ? 'ticket sales' : '', e.note !== name ? esc(e.note || '') : '', e.edited ? 'edited' : ''].filter(Boolean).join(' · ')}</small></div>${on ? '' : `<button class="toggle hedit" data-hed="${esc(e.id)}">Edit</button>`}</div>${on ? `<div class="hform"><div class="assplit extwo"><input id="hna" data-num="decimal" inputmode="none" placeholder="Amount" aria-label="Amount" value="${esc(h.a)}"><input id="hnn" maxlength="${e.id.startsWith('exp_') ? 40 : 120}" placeholder="What for" aria-label="What for" autocomplete="off" value="${esc(h.n)}"></div>${e.kind === 'in' ? tixBox(h.t) : ''}<div class="hacts">${canBook() ? (h.del ? '<button class="btn delgo" data-hgo>Delete</button>' : '<button class="delmark" data-hdel aria-label="Hold to delete this entry">–</button>') : ''}<button class="btn o" data-hx>Cancel</button><button class="btn main" data-hs>Save</button></div></div>` : ''}`; }).join('')}</details>`;
}
function histWire() {
  const dh = document.querySelector('.dhist'); if (!dh) return; let hold = 0, sent = false;
  const open = (e) => { S.histEd = { id: e.id, a: (e.cents / 100).toFixed(2), n: e.note || '', t: !!e.tix, was: { cents: e.cents, note: e.note || '' } }; }, h = S.histEd, q = (s) => dh.querySelector(s);
  dh.ontoggle = () => { S.histOpen = dh.open; if (!dh.open) S.histEd = null; };
  dh.querySelectorAll('[data-hed]').forEach((b) => b.onclick = () => { const e = histOf(b.dataset.hed); if (!e) return; tap(); S.histOpen = true; open(e); render(); const f = document.querySelector('.hform'); f?.scrollIntoView({ block: 'nearest' }); });
  if (!h || !q('.hform')) return;
  q('#hna').oninput = (e) => { h.a = e.target.value; }; q('#hnn').oninput = (e) => { h.n = e.target.value; }; const tx = q('.tixbox input'); if (tx) tx.onchange = () => { tap(); h.t = tx.checked; };
  q('[data-hx]').onclick = () => { tap(); S.histEd = null; render(); };
  const send = async (body, say) => {
    if (sent) return; sent = true; tap(); const ev = S.eventId;
    try { const j = await api((h.id.startsWith('exp_') ? 'expense/' : 'drawer/') + h.id, { ...body, was: h.was, by: myName() }); if (S.eventId === ev) { S.money = j; S.histEd = null; render(); } toast(say); }
    catch (er) {
      sent = false; const say2 = er.status ? er.message : 'No answer. Check the amount, and save it again if it is still the old one.';
      try { const j = await api('money/' + ev); if (S.eventId === ev) { S.money = j; const e = histOf(h.id); if (e) open(e); else S.histEd = null; render(); } } catch {} toast(say2, true);
    }
  };
  q('[data-hs]').onclick = () => {
    const e = histOf(h.id), c = h.a.trim() ? dollars(h.a) : NaN, n = h.n.trim(); if (!e) return;
    if (!(c >= 0) || (!c && (e.kind === 'in' || e.kind === 'out'))) return toast('Type an amount', true);
    send(h.id.startsWith('exp_') ? { cents: c, name: n || e.note } : { cents: c, note: n, ...(e.kind === 'in' ? { tix: h.t } : {}) }, 'Saved');
  };
  const del = q('[data-hdel]'); if (del) { del.onpointerdown = () => { clearTimeout(hold); hold = setTimeout(() => { tap(); h.del = 1; h.delAt = Date.now(); render(); }, 500); }; del.onpointerup = del.onpointerleave = del.onpointercancel = () => clearTimeout(hold); del.onclick = () => toast('Hold the – to delete it'); }
  const go = q('[data-hgo]'); if (go) go.onclick = () => { if (Date.now() - h.delAt > 450) send({ remove: true }, 'Deleted'); };
}
// Every ticket on the night by how it was paid. Cash put in the drawer as ticket sales comes with no number of tickets, so that is worked out
// from the night's average ticket price, and every count it is part of wears a ~.
function ticketRows() {
  const rows = rungTickets(), c = (S.money && S.tab !== 'list' ? S.money.drawer.sales.tix : S.tixCash) || 0, paid = rows.filter((r) => r.cents), n = paid.reduce((a, r) => a + r.qty, 0);
  return c ? [{ via: 'cash', cents: c, est: true, qty: n ? Math.max(1, Math.round((c * n) / paid.reduce((a, r) => a + r.cents, 0))) : 0 }, ...rows] : rows;
}
const about = (o) => (o.est ? '~' : '') + o.n;
const rungTickets = () => [...(S.guests || []).filter((x) => x.grp === 'tickets').map((x) => ({ via: x.paid_via || 'cash', qty: 1, cents: x.amount_cents || 0 })), ...(S.bookings || []).map((x) => ({ via: viaOf(x), qty: x.qty || 1, cents: x.amount_cents || 0 }))];
// The same tickets as the lines under revenue: online, cash, card at the door, Square with its cash, then anything else.
function ticketWays() {
  const by = new Map(), first = ['Online', 'Cash', 'Card at the door', 'Square'];
  for (const r of ticketRows()) { const p = payLabel(r.via), k = p === 'Card' ? 'Card at the door' : p === 'Square cash' ? 'Square' : p, w = by.get(k) || { n: 0, c: 0 }; w.n += r.qty; w.c += r.cents; w.est ||= r.est; by.set(k, w); }
  const at = (k) => (first.indexOf(k) + 1 || 9); return [...by].filter(([, w]) => w.n || w.c).sort((a, b) => at(a[0]) - at(b[0]));
}
// An iPad held sideways has drink sales under the drawer and ticket sales over revenue. Everything else has them the other way around.
// ---------- text size ----------
// Seven small steps, kept on this device. The whole stylesheet is written again with every size multiplied, so rows, circles and spaces grow with
// the words and each layout stays the one made for that much room. The lines that tell a phone from a tablet (700 wide, 500 tall) stay put.
const SIZES = [.92, 1, 1.08, 1.16, 1.24, 1.32, 1.4]; let TZ = 1, tzStep = 1, tzRaw = null, tzNow = 1;
const tzShort = () => Math.min(screen.width || innerWidth, screen.height || innerHeight);
// The biggest step this screen has room for: about 295 across on a phone, 600 on an iPad, a small laptop's page on a computer.
const tzMost = () => { const s = tzShort(), touch = IPAD || /iPhone|iPod|Android/.test(navigator.userAgent), top = touch ? s / (s < 700 ? 295 : 600) : Math.min(innerWidth < 700 ? innerWidth / 295 : innerWidth / 900, innerWidth < 700 ? 9 : innerHeight / 500); let i = SIZES.length - 1; while (i > 1 && SIZES[i] > top + .002) i--; return i; };
const tzCss = (css, z) => css.replace(/@media[^{]*\{|(\d*\.?\d+)px/g, (m, n) => (n === undefined ? m.replace(/(\d+(?:\.\d+)?)px/g, (q, k) => (/^(500|501|700|701)$/.test(k) ? q : +(k * z).toFixed(2) + 'px')) : +n <= 1.5 ? m : +(n * z).toFixed(2) + 'px'));
function sizeSet() {
  const el = document.getElementById('rqcss'); if (!el) return; tzRaw ??= el.textContent; const step = Math.min(tzStep, tzMost()), z = SIZES[step]; tzNow = step; if (z === TZ) return;
  TZ = z; el.textContent = z === 1 ? tzRaw : tzCss(tzRaw, z); document.documentElement.style.setProperty('--tz', z); inkDone.clear(); padAsk();
}
async function sizeLoad() { const v = parseInt(await loadP('size').catch(() => ''), 10); tzStep = v >= 0 && v < SIZES.length ? v : IPAD && tzShort() >= 700 ? 2 : 1; sizeSet(); }
const sizeRow = () => (document.getElementById('rqcss') ? `<div class="grp">Text size</div><div class="tzrow"><button class="btn o" id="tzLess" aria-label="Smaller text"${tzNow <= 0 ? ' disabled' : ''}>–</button><div class="tzat"><span class="tzdots">${SIZES.slice(0, tzMost() + 1).map((_, i) => `<i class="${i === tzNow ? 'on' : ''}"></i>`).join('')}</span><small>${tzNow + 1} of ${tzMost() + 1}</small></div><button class="btn o" id="tzMore" aria-label="Bigger text"${tzNow >= tzMost() ? ' disabled' : ''}>+</button></div>` : '');
// The control stays under the finger while the page around it grows or shrinks.
function sizeStep(by) {
  tap(); tzStep = Math.max(0, Math.min(tzMost(), tzNow + by)); saveP('size', tzStep); const at = document.querySelector('.tzrow')?.getBoundingClientRect().top; sizeSet(); render();
  const r = document.querySelector('.tzrow'), pg = r?.closest('.page'); if (pg && at != null) pg.scrollTop += r.getBoundingClientRect().top - at;
}
addEventListener('resize', () => { if (tzRaw === null) return; const was = TZ; sizeSet(); if (was !== TZ && S.token && !locked && !/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '')) render(); });
const IPAD = NATIVE || (/iPad|Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1); let padSide = null;
if (IPAD) document.documentElement.classList.add('ipad');
const padWide = () => IPAD && !!padSide?.matches, padTurn = () => { if (S.tab === 'money' && S.token) render(); };
// The same line the stylesheet draws, so it moves with the text size too.
function padAsk() { if (!IPAD) return; padSide?.removeEventListener?.('change', padTurn); padSide = matchMedia(`(min-width:${1000 * TZ}px) and (orientation:landscape)`); padSide.addEventListener?.('change', padTurn); }
function ticketTotals() {
  // Counts only: cash, online, door sales, guests who came in, total dancers, all ticket sales. The names live on the guest list.
  const g = S.guests || [], rows = ticketRows();
  const sets = { all: () => true, cash: (r) => payLabel(r.via) === 'Cash', online: (r) => payLabel(r.via) === 'Online', sq: (r) => r.via === 'square', sqc: (r) => r.via === 'squarecash', door: (r) => !['Cash', 'Online', 'Square', 'Square cash'].includes(payLabel(r.via)) }, q = S.money?.square, free = (k) => { const n = rows.filter((r) => sets[k](r) && !r.cents).reduce((x, r) => x + r.qty, 0); return n ? `${n} with no amount` : ''; };
  const sum = (k) => rows.filter(sets[k]).reduce((a, r) => ({ n: a.n + r.qty, c: a.c + r.cents, est: a.est || r.est }), { n: 0, c: 0 });
  const guests = g.filter((x) => x.grp !== 'tickets').reduce((n, x) => n + (x.checked_in_at ? 1 : 0) + (x.plus_in || 0), 0);
  const all = sum('all');
  // One plain line per count, like the drawer: label on the left, how many and how much on the right.
  const box = (label, o, key, note) => `<div class="tsl${key ? ' key' : ''}"><span>${label}${note ? `<small>${note}</small>` : ''}</span><span>${o.c ? `<small>${money(o.c)}</small>` : ''}<b>${about(o)}</b></span></div>`;
  return `<div class="card tsales${shut('tsales')}"><h2 data-fold="tsales">Ticket sales${sum1(all.n ? about(all) + (all.n === 1 ? ' ticket' : ' tickets') + (all.c ? ' · ' + money(all.c) : '') : 0)}</h2>
    <div class="tslist">${box('Cash', sum('cash'), false, free('cash'))}${box('Online sales', sum('online'), false, free('online'))}${box('Door sales', sum('door'), false, free('door'))}${!q && sum('sq').n ? box('Square', sum('sq')) : ''}${q && (q.on || q.items.length || sum('sq').n) ? `<button class="tsl sqline${sqLate() ? ' late' : ''}" data-sq><span>Square</span><span>${sum('sq').c ? `<small>${money(sum('sq').c)}</small>` : ''}<b>${sum('sq').n}</b></span></button>` : ''}${sum('sqc').n ? box('Square cash', sum('sqc')) : ''}${box('Guests', { n: guests, c: 0 })}${box('All ticket sales', all, true)}${box('Total dancers', { n: all.n + guests, c: 0, est: all.est }, true)}</div></div>`;
}
// Drinks sold at the show, on the register and on Square: how they were paid, the total, then every drink with the most sold first.
// All the night's tips sit here on a line of their own, ticket sales' tips too. They are in no total.
const noDrinks = '<div class="tsl each"><span>No drinks sold yet</span></div>';
const tsLine = (label, o, cls = '') => `<div class="tsl${cls}"><span>${esc(label)}</span><span>${o.c ? `<small>${money(o.c)}</small>` : ''}<b>${o.n}</b></span></div>`;
function drinkTotals(m) {
  const v = m.revenue, b = v.bar, n = b.cash.n + b.card.n + b.square.n;
  // A way of paying (or all of them) opens into the drinks sold that way, right under it. One is open at a time.
  // With nothing sold it still opens, and says so.
  const row = (k, label, o) => {
    const open = S.barOpen === k, l = o.n && b.items[0]?.way ? (k === 'all' ? b.items : b.items.map((x) => ({ name: x.name, ...x.way[k] })).filter((x) => x.n || x.c).sort((x, y) => y.n - x.n || y.c - x.c)) : [], cls = k === 'all' ? ' key' : '';
    if (!l.length && o.n) return tsLine(label, o, cls);
    return `<button class="tsl dkline${cls}" data-drow="${k}" aria-expanded="${open}"><span>${label}<i>${open ? '–' : '+'}</i></span><span>${o.c ? `<small>${money(o.c)}</small>` : ''}<b>${o.n}</b></span></button>${open ? l.map((x) => tsLine(x.name, x, ' each')).join('') || noDrinks : ''}`;
  };
  return `<div class="card tsales dsales${shut('dsales')}"><h2 data-fold="dsales">Drink sales${sum1(n ? n + (n === 1 ? ' drink' : ' drinks') + ' · ' + money(v.drinks) : 0)}</h2>
    <div class="tslist">${row('cash', 'Cash', b.cash)}${row('card', 'Card', b.card)}${m.square?.on || b.square.n ? row('square', 'Square', b.square) : ''}${row('all', 'All drink sales', { n, c: v.drinks })}${tsLine('Tips', v.tips || { n: 0, c: 0 })}</div></div>`;
}
// What the warehouse keeps: what's left of the revenue after tax and card fees, less every payout (paid yet or not) and expense.
const keeps = (m) => m.revenue.left - m.owed - m.paid - (m.spent || 0);
// What the night took in, then the tax, the card fees and the payouts out of it. It adds up to the cent.
function revTotals(m) {
  const v = m.revenue, line = (label, c, minus, cls = '', note = '') => `<div class="tsl${cls}"><span>${label}${note ? `<small>${note}</small>` : ''}</span><span><b>${minus && c ? '− ' : ''}${money(c)}</b></span></div>`;
  // Payouts: everything set for the show, paid yet or not. An artist with no amount set isn't in it.
  const out = m.owed + m.paid, left = keeps(m);
  // Tickets, drinks, fees, payouts and expenses are one line each and open into what they are made of, one at a time.
  const row = (k, label, c, rows, note = '', minus = 1) => { const open = S.revOpen === k; return !rows.length ? line(label, c, minus, '', note) : `<button class="tsl dkline" data-rev="${k}" aria-expanded="${open}"><span>${label}<i>${open ? '–' : '+'}</i>${note ? `<small>${note}</small>` : ''}</span><span><b>${minus && c ? '− ' : ''}${money(c)}</b></span></button>${open ? rows.join('') : ''}`; };
  const each = (label, c, note, n) => `<div class="tsl each"><span>${label}${note ? `<small>${note}</small>` : ''}</span><span>${n ? `<small>${n}</small>` : ''}<b>${money(c)}</b></span></div>`, late = (n) => (n ? `${n} not in yet` : '');
  const fees = [['Stripe', v.fees.stripe], ['Square', v.fees.square]], sumOf = (k) => fees.reduce((a, [, f]) => a + f[k], 0), who = m.payouts.filter((p) => p.amount_cents || !unsetAmt(p));
  const ways = ticketWays().map(([n, w]) => each(n, w.c, '', w.n && about(w))), poured = (v.bar?.items || []).filter((x) => x.c || x.n).map((x) => each(esc(x.name), x.c, '', x.n)); if (!poured.length && !v.drinks) poured.push(noDrinks);
  const costs = [...exRows().map((x) => `<button class="tsl each sqline" data-exp="${x.id}"><span>${esc(x.name)}</span><span>${x.cents ? `<b>${money(x.cents)}</b>` : '<small>$</small>'}</span></button>`), '<button class="tsl each sqline" data-exp=""><span>Add another</span><span><b>+</b></span></button>'];
  return `<div class="card tsales rsales${shut('rsales')}"><h2 data-fold="rsales">Revenue${sum1(v.total ? money(v.total) : 0)}</h2>
    <div class="tslist">${row('tix', 'Ticket sales', v.tickets, ways.length > 1 ? ways : [], '', 0)}${row('bar', 'Drink sales', v.drinks, poured, '', 0)}${v.snacks ? line('Snacks', v.snacks) : ''}${v.other ? line('Other sales', v.other) : ''}${v.surcharge ? line('Square surcharge', v.surcharge) : ''}${v.refunds ? line('Refunds', v.refunds, 1) : ''}${line('Revenue', v.total, 0, ' key')}${line('Sales tax', v.tax, 1)}${row('fees', 'Fees', sumOf('c'), fees.map(([n, f]) => each(n, f.c, late(f.wait))), late(sumOf('wait')))}${row('pay', 'Payouts', out, who.length > 1 ? who.map((p) => each(esc(p.name), p.amount_cents)) : [])}${row('exp', 'Expenses', m.spent || 0, costs)}${line('The warehouse keeps', Math.abs(left), left < 0, ' key')}</div></div>`;
}
// The site books its own ticket sales as 'card' and the register books card sales as 'pos', so on a ticket 'card' means bought online.
const viaOf = (b) => (b.method === 'card' ? 'online' : b.method);
const payLabel = (v) => PAY[v] || (v ? v[0].toUpperCase() + v.slice(1) : 'Cash');
// ---------- the highlighter behind a checked in name ----------
// The marker Lief approved on Dec 29, drawn on canvas. It works in its own units, 2 to a pixel for a 17 pixel name, 100 tall with the
// middle of the name at 50 and the start of the name at 52, so a drawing lands in the same spot on every screen. Every pass flips
// what is under it: bare paper takes ink, ink comes off and leaves its edges and thin upright lines. Slow or held spots leave darker lines.
// All chance comes from the seed kept with the drawing, so the same points always give the same picture, here and on every other device.
// Ink stops 30 to 46 short of either end of the canvas, never twice in the same spot, so a worn tip always has room and passes never line up into a wall.
const IH = 100, IO = 52, IE = 30, inkEdge = (x, W) => x < IE + 17 || x > W - IE - 17;
const inkHash = (s) => { let h = 7; for (const c of String(s)) h = (Math.imul(h, 33) + c.charCodeAt(0)) >>> 0; return (h ^ (h >>> 13)) >>> 0; };
const inkRnd = (a) => () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
function inkCuts(r) { const n = 9 + Math.floor(r() * 5), c = [-1]; for (let i = 1; i < n; i++) c.push(-1 + 2 * (i + (r() - .5) * .7) / n); c.push(1); return c; }
function inkTip(c, x, y, h, sl, dir, cut, lens, back) { c.beginPath(); c.moveTo(x - dir * back + sl, y - h); for (let i = 0; i < lens.length; i++) { c.lineTo(x + dir * lens[i] - sl * cut[i], y + h * cut[i] + .2); c.lineTo(x + dir * (lens[i] + ((i * 7) % 5 - 2) * .45) - sl * cut[i + 1], y + h * cut[i + 1]); } c.lineTo(x - dir * back - sl, y + h); c.closePath(); }
// The look's own marker color, and the darker shade of it that slow spots leave.
let inkWas = '', inkPal = null;
function inkPalette() {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--mk').trim() || '#4a83e0'; if (v === inkWas) return inkPal; inkWas = v;
  const t = document.createElement('canvas').getContext('2d'); t.fillStyle = v; t.fillRect(0, 0, 1, 1); const [r, g, b] = t.getImageData(0, 0, 1, 1).data;
  const dark = r === 74 && g === 131 && b === 224 ? [33, 78, 172] : [r * .47, g * .6, b * .72].map((n) => Math.round(n + (Math.min(r, g, b) - n) * .08));
  const pal = (id, [r, g, b], dark) => ({ id, rgb: [r, g, b], COL: `rgb(${r},${g},${b})`, rgba: (o) => `rgba(${r},${g},${b},${o.toFixed(2)})`, deep: (o) => `rgba(${dark},${o.toFixed(2)})`, coat: (k) => `rgb(${[r, g, b].map((n) => Math.round(n * (n / 255) ** k))})` });
  return inkPal = pal(v, [r, g, b], dark);
}
function inkHeap(c, F, ym, d, L, sd, back, coat, HH = 15.6, SL = 3.2) {
    const R = inkRnd(sd % 1e9), wd = 3 + 37 * L ** 1.3, cw = wd * .45, un = F.map(([x, y]) => (x + SL * (y - ym) / HH) * d), mid = un.reduce((s, v) => s + v, 0) / un.length, y0 = F[0][1], y1 = F[F.length - 1][1], X = (v, y) => v * d - SL * (y - ym) / HH, floor = mid - Math.min(wd + 12, back + 4);
    c.save(); c.beginPath(); F.forEach(([x, y]) => c.lineTo(x, y)); c.lineTo(X(floor, y1), y1); c.lineTo(X(floor, y0), y0); c.closePath(); c.clip();
    c.fillStyle = coat(1.25); c.beginPath(); F.forEach(([x, y]) => c.lineTo(x, y)); for (let i = F.length - 1, z = 0; i >= 0; i--) { if (i % 3 === 0) z = (R() - .5) * (1 + 4 * L); c.lineTo(X(un[i] + Math.min(0, mid - un[i]) * Math.min(1, L * 2.2) - cw + z, F[i][1]), F[i][1]); } c.closePath(); c.fill();
    for (let i = 0; i < 7; i++) { const v = mid - cw - (wd - cw) * ((i + .3 + R() * .7) / 7) ** 1.15, t = (1 - i / 8) * (.5 + 1.5 * R()) * Math.min(1.4, wd / 18), t2 = t * (.4 + R()), a = y0 + R() ** 2 * 9, b = y1 - R() ** 2 * 9; if (wd < 7) continue; c.beginPath(); c.moveTo(X(v, a) - t, a); c.lineTo(X(v, a) + t, a); c.lineTo(X(v, b) + t2, b); c.lineTo(X(v, b) - t2, b); c.closePath(); c.fill(); }
    c.beginPath(); F.forEach(([x, y]) => c.lineTo(x, y)); c.lineWidth = 1.6 + 5 * L; c.strokeStyle = coat(2.2); c.stroke(); c.restore();
  }
function Ink(W, H, ln, ex, seed, pal, buf) {
  const { COL, rgba, deep, coat } = pal; let s = seed >>> 0; const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  const N = W * H, w = buf ? buf.w.subarray(0, N).fill(0) : new Uint8Array(N), on = buf ? buf.on.subarray(0, N).fill(0) : new Uint16Array(N), was = buf ? buf.was.subarray(0, N).fill(0) : new Uint8Array(N), HH = 15.6, SL = 3.2, lat = []; for (let i = 0; i < 4096; i++) lat.push(rnd());
  const nz = (x, y) => { const a = Math.floor(x), b = Math.floor(y), u = x - a, v = y - b, U = u * u * (3 - 2 * u), V = v * v * (3 - 2 * v), L = (i, j) => lat[(i & 127) + (j & 31) * 128]; return (L(a, b) * (1 - U) + L(a + 1, b) * U) * (1 - V) + (L(a, b + 1) * (1 - U) + L(a + 1, b + 1) * U) * V; };
  let raw = [], q = [], dir = 0, ext = 0, ey = 0, id = 0, sx = 0, js = [], inking = true, exi = 0, load = 0, len = 0, rd = 0, rx = null, from = 0, turns = [], te = 0, be = 0, ew = .8, eo = 0, k = 0;
  const worn = (max) => { const o = [], n = 8 + (rnd() * 5 | 0); let v = max * (.3 + rnd() * .4), r = 0; for (let i = 0; i < n; i++) { v = Math.max(0, Math.min(max, v + (rnd() - .5) * max * .95)); const e = i === n - 1 ? 40 : (i + 1 + (rnd() - .5) * .7) / n * 33, g = (rnd() - .5) * 2; for (; r < e; r++) o[r] = v + g * (r - e) / 6; } return o; };
  function tip(x, yy, d) { const j = worn(inkEdge(x, W) ? 21 : 14); for (let r = 0; r < 32; r++) { const y = Math.round(yy - HH + r); if (y < 0 || y >= H) continue; const s0 = x + SL * (H / 2 - y) / HH; for (let c = -3; c <= j[r]; c++) { const X = Math.round(s0 + d * c); if (X >= 0 && X < W) w[y * W + X] = 1; } }
    turns.shift(); const at = raw[exi]; if (at) heap(ex, Array.from({ length: 32 }, (_, r) => { const y = yy - HH + Math.min(r, 2 * HH); return [x + SL * (H / 2 - y) / HH + d * j[r], y]; }), H / 2, d, full(at), seed + exi * 31, inking ? Math.abs(x - sx) : 3); }
  // The ink a point has in front of the tip: a slow stroke pushes a lot of it along, a flick next to none, a long one a little more.
  const full = (r) => Math.min(1, (r.L || 0) + (r.h || 0) * .35);
  // That ink where the tip stops, turns or still is: solid along the ragged front, whose outer line is the darkest, then uneven upright streaks behind it.
  const heap = (...o) => inkHeap(...o, coat);
  const pass = (d, x) => { sx = x; js = worn(12); dir = d; id++; te = rnd() * 300; be = rnd() * 300; k = rnd() * 3 - 1.2; ew = .74 + rnd() * .14; eo = (rnd() - .5) * 4; };
  const top = (x) => HH + (nz(x / 70 + te, 3) - .5) * .7 + k * .1, bot = (x) => HH + (nz(x / 60 + be, 12) - .5) * .7 - k * .1;
  function box(c, a, b, m) { c.beginPath(); c.moveTo(a[0] + SL, a[1] - HH - m); c.lineTo(b[0] + SL, b[1] - HH - m); c.lineTo(b[0] - SL, b[1] + HH + m); c.lineTo(a[0] - SL, a[1] + HH + m); c.closePath(); }
  function cut(c, a, b, m) { box(c, a, b, m); c.globalCompositeOperation = 'destination-out'; c.fillStyle = '#000'; c.fill(); c.globalCompositeOperation = 'source-over'; }
  function up1(c, yt, yb) { if (rnd() < .06) return; const j = (rnd() - .5) * 1.6, l1 = SL + (rnd() - .5) * 1.5, l2 = SL + (rnd() - .5) * 1.5, a = .55 + rnd() * .5, b = .55 + rnd() * .5, f = rnd(), x1 = c[0] + j + l1, y1 = c[1] - yt, x2 = c[0] + j - l2, y2 = c[1] + yb, g = ln.createLinearGradient(x1, y1, x2, y2), k1 = .76 + rnd() * .24; g.addColorStop(0, rgba(f < .13 ? .12 : k1)); g.addColorStop(.35 + rnd() * .3, rgba(k1)); g.addColorStop(1, rgba(f > .87 ? .12 : k1 * .95)); ln.beginPath(); ln.moveTo(x1 - a, y1); ln.lineTo(x1 + a, y1); ln.lineTo(x2 + b, y2); ln.lineTo(x2 - b, y2); ln.closePath(); ln.fillStyle = g; ln.fill(); }
  function rim(a, b) { for (const [e, o] of [[-1, te], [1, be]]) { const f = (x) => e < 0 ? -top(x) : bot(x), v = .25 + .75 * Math.min(1, Math.max(0, (nz(b[0] / 26 + o, 29) - .25) * 2.2)); ln.beginPath(); ln.moveTo(a[0] - e * SL, a[1] + f(a[0])); ln.lineTo(b[0] - e * SL, b[1] + f(b[0])); ln.lineWidth = 1.3; ln.strokeStyle = rgba(v); ln.stroke(); } }
  function seg(a, b) {
    if (Math.abs(b[0] - a[0]) < .01) return; const d = b[0] > a[0] ? 1 : -1;
    if (!dir) { pass(d, a[0] - d * 20); ext = b[0]; ey = b[1]; exi = q.length; } else if ((b[0] - ext) * dir > 0) { ext = b[0]; ey = b[1]; exi = q.length; } else if ((ext - b[0]) * dir > 8) { tip(ext, ey, dir); pass(-dir, ext); ext = b[0]; ey = b[1]; exi = q.length; }
    const l = d > 0 ? a : b, r = d > 0 ? b : a; let all = 0, rub = 0;
    for (let y = Math.max(0, Math.floor(Math.min(a[1], b[1]) - HH - 4)); y <= Math.min(H - 1, Math.ceil(Math.max(a[1], b[1]) + HH + 4)); y++) { const sh = SL * (H / 2 - y) / HH, x0 = Math.max(0, Math.ceil(l[0] + sh)), x1 = Math.min(W, Math.ceil(r[0] + sh)); for (let x = x0; x < x1; x++) { const t = (x - sh - l[0]) / (r[0] - l[0]), yc = l[1] + (r[1] - l[1]) * t; if (y < yc - top(x) || y > yc + bot(x)) continue; const i = y * W + x; all++; if (on[i] === id) continue; on[i] = id; if (w[i] && (x - sh - sx) * dir < js[Math.max(0, Math.min(31, y - yc + HH | 0))]) continue; if (!w[i]) { w[i] = 1; continue; } rub++; if (y < yc + eo - HH * ew + (nz(x / 50 + te, 40) - .5) * 4 || y > yc + eo + HH * ew + (nz(x / 44 + be, 44) - .5) * 4) continue; w[i] = 0; was[i] = 1; } }
    inking = rub < all * .12; cut(ln, a, b, 1); cut(ex, a, b, 4); if (inking) { box(ln, a, b, 0); ln.fillStyle = COL; ln.fill(); ln.lineWidth = .8; ln.strokeStyle = COL; ln.stroke(); return true; }
    rim(a, b); const yt = top(b[0]), yb = bot(b[0]); up1(b, yt, yb); if (Math.abs(b[0] - a[0]) > 13) up1([a[0] + (b[0] - a[0]) * (.35 + rnd() * .3), (a[1] + b[1]) / 2], yt, yb); if (rnd() < .25) up1([b[0] - d * (3 + rnd() * 4), b[1]], yt, yb); return false;
  }
  function pool(c, p, wd, o, f) { const l = SL + f * .9, h = HH + .4; c.beginPath(); c.moveTo(p[0] + l - wd, p[1] - h); c.lineTo(p[0] + l + wd * .8, p[1] - h); c.lineTo(p[0] - l + wd, p[1] + h); c.lineTo(p[0] - l - wd * .7, p[1] + h); c.closePath(); c.fillStyle = deep(o); c.fill(); }
  function mark(c, i) { const r = raw[i], p = q[i] || r; if (r.h) { pool(c, p, 4 + r.h * 3.5, .24 + r.h * .12, -r.f); pool(c, p, 2.2 + r.h * 2.4, .36 + r.h * .2, r.f); pool(c, [p[0] - 1.5, p[1]], 1 + r.h, .35, -r.f); } else if (r.sl) { pool(c, p, 2 + r.sl * 2.6, .14 + r.sl * .12, -r.f); pool(c, p, .9 + r.sl * 1.2, .42 + r.sl * .33, r.f); } }
  const avg = (i) => { let x = 0, y = 0, c = 0; for (let j = Math.max(0, i - 2); j <= Math.min(raw.length - 1, i + 2); j++) { x += raw[j][0]; y += raw[j][1]; c++; } return [x / c, y / c]; };
  const push = (z) => { const n = q.length, clean = seg(q[n - 1], z); q.push(z); if (clean) mark(ex, n - 1); };
  // The faint film a rubbed out spot keeps.
  const film = (i) => 8 + nz(i % W / 40, (i / W | 0) / 22) * 16;
  return {
    film, w, was, nz, heap, full, down(p) { raw = [p.slice()]; raw[0].f = 0; q = [p]; dir = rd = load = len = 0; rx = raw[0]; from = p[0]; turns = []; inking = !w[Math.round(p[1]) * W + Math.round(p[0])]; },
    // dt is how long the finger took from the last point, in milliseconds. A tap's own stroke has none, so it is never slow.
    move(p, dt) { const l = raw[raw.length - 1], D = Math.hypot(p[0] - l[0], p[1] - l[1]); if (D < 5) return false; const v = D / Math.max(1, dt || 0); const r = p.slice(); r.f = rnd() * 2 - 1; if (dt !== undefined && v < .55 && rnd() < .62) r.sl = Math.min(1, (.55 - v) * 2.8) * (.55 + rnd() * .45); raw.push(r); len += D;
      load += ((dt === undefined ? .45 : 1 / (1 + (v / .7) ** 1.5)) - load) * (1 - Math.exp(-D / 90)); r.L = load * (1 + .12 * Math.min(1, len / 600));
      const x = p[0]; if (!rd) { if (Math.abs(x - from) > 8) { rd = Math.sign(x - from); rx = r; } } else if ((x - rx[0]) * rd > 0) rx = r; else if ((rx[0] - x) * rd > 8) { turns.push([rx, rd, rx[0] - from, raw.length]); from = rx[0]; rd = -rd; rx = r; load *= .35; } while (q.length - 1 < raw.length - 3) push(avg(q.length)); return true; },
    hold(h) { const r = raw[raw.length - 1]; return r.h = Math.max(r.h || 0, h); },
    flush() { const e = raw[raw.length - 1]; while (q.length < raw.length) push(q.length === raw.length - 1 ? e : avg(q.length)); },
    get inking() { return inking; }, pending(c) { if (inking) for (let i = Math.max(1, q.length - 1); i < raw.length; i++) mark(c, i); }, get run() { return Math.abs(raw[raw.length - 1][0] - from); },
    // Where the tip turned a moment ago, while the ink left there is not yet part of the drawing.
    corners() { turns = turns.filter((t) => raw.length - t[3] < 8); const e = raw[raw.length - 1]; return rd && (rx[0] - e[0]) * rd > 2 ? [...turns, [rx, rd, rx[0] - from]] : turns; }, ends() { return [raw[0], q[q.length - 1], raw[raw.length - 1], q, raw]; },
  };
}
// One name's drawing in the making: A holds the flat ink, B the lines, E the dark spots and C the tip that still moves.
function inkHand(W, seed, pal, [A, B, E, C], buf) {
  const m = Ink(W, IH, B, E, seed, pal, buf), im = A.createImageData(W, IH), px = new Uint32Array(im.data.buffer), [r, g, b] = pal.rgb, base = (b << 16 | g << 8 | r) >>> 0;
  let n = -1, s1 = 0, cs = [], ct = [], sl0 = [], sq = 0, dist = 0;
  const paint = () => { const { w, was } = m; for (let i = 0; i < px.length; i++) px[i] = w[i] ? base + 4278190080 : was[i] ? base + (m.film(i) | 0) * 16777216 : 0; A.putImageData(im, 0, 0); };
  const dirs = () => { const [a, , e, , raw] = m.ends(), f = raw[Math.min(raw.length - 1, 3)], z = raw[Math.max(0, raw.length - 3)]; return [f[0] >= a[0] ? 1 : -1, e[0] >= z[0] ? 1 : -1]; };
  const mouth = (x, y, d, cut, lens) => lens.flatMap((v, i) => [[x + d * v - 3.2 * cut[i], y + 15.6 * cut[i]], [x + d * (v + ((i * 7) % 5 - 2) * .45) - 3.2 * cut[i + 1], y + 15.6 * cut[i + 1]]]);
  const now0 = () => ct.slice(1).map((_, i) => .6 + m.nz(i * .83 + sq, dist / 34 + sq) * 5.2);
  // How the end is worn once it stops, by how fast it was going (spd), where that is (x) and how long the line is (D).
  const aim = (spd, x, D, ink) => { const was = dist; dist = D; const f = now0(), R = inkRnd((seed * 1373 + n * 7919 + 7) % 1e9), own = ink ? 4 + Math.min(19, spd * 13) : 3 + Math.min(8, spd * 6), reach = inkEdge(x, W) ? Math.min(20, own + 9) : own; dist = was; let v = reach * (.3 + R() * .4); return f.map((o) => { v = Math.max(0, Math.min(reach, v + (R() - .5) * reach * 1.1)); return o * .6 + v; }); };
  function draw(c, lens, live, tip) {
    const [a, b, e0, q, raw] = m.ends(), e = tip || e0; if (raw.length < 2) return; const [d0, d1] = dirs(), grow = Math.min(1, dist / 60), s0 = sl0.map((v) => v * grow), K = live ? c : E; inkTip(c, a[0], a[1], 15.6, 3.2, -d0, cs, s0, 4); c.fillStyle = pal.COL; c.fill(); m.heap(K, mouth(a[0], a[1], -d0, cs, s0), a[1], -d0, .07, s1, 4);
    if (live) { c.beginPath(); c.moveTo(b[0] + 3.2, b[1] - 15.6); c.lineTo(e[0] + 3.2, e[1] - 15.6); c.lineTo(e[0] - 3.2, e[1] + 15.6); c.lineTo(b[0] - 3.2, b[1] + 15.6); c.closePath(); if (m.inking) { c.fillStyle = pal.COL; c.fill(); } c.lineWidth = 1.3; c.strokeStyle = pal.COL; c.stroke();
      for (const [p, d, far] of m.corners()) { inkTip(c, p[0], p[1], 15.6, 3.2, d, ct, lens, 4); c.fillStyle = pal.COL; c.fill(); m.heap(c, mouth(p[0], p[1], d, ct, lens), p[1], d, m.full(p), s1 + 9, m.inking ? Math.abs(far) : 3); } }
    inkTip(c, e[0], e[1], 15.6, 3.2, d1, ct, lens, 4); c.fillStyle = pal.COL; c.fill(); if (live) m.pending(c); m.heap(K, mouth(e[0], e[1], d1, ct, lens), e[1], d1, m.full(raw[raw.length - 1]), s1 + 5, m.inking ? m.run : 3);
  }
  return {
    m, paint, get dist() { return dist; }, set dist(v) { dist = v; },
    down(p) { n++; s1 = (seed * 977 + n * 104729 + 1) % 1e9; const R = inkRnd(s1); cs = inkCuts(R); ct = inkCuts(R); sq = R() * 90; dist = 0; let v = 4; sl0 = cs.slice(1).map(() => v = Math.max(0, Math.min(10, v + (R() - .5) * 9))); m.down(p); },
    // A tap knows where it ends, so its tip takes the shape it will stop in (to) over the last stretch, k of the way there.
    aim, live(k = 0, to, tip) { const l = now0(); C.clearRect(0, 0, W, IH); draw(C, k ? l.map((v, i) => v + (to[i] - v) * k) : l, true, tip); paint(); },
    // The line is over: only the ragged edge still settles, by shape. Gives back a function that draws it that far in (0 to 1); at 1 it is part of the drawing.
    done(spd) {
      const from = now0(); m.flush(); if (m.ends()[4].length < 2) return () => {}; const to = aim(spd, m.ends()[2][0], dist, m.inking);
      return (u) => { C.clearRect(0, 0, W, IH); if (u >= 1) draw(B, to, false); else draw(C, from.map((x, i) => x + (to[i] - x) * (1 - (1 - u) ** (1 + i % 3))), true); };
    },
  };
}
// Kept with the check in as lines with | between them. tW,seed,w is the stroke a tap draws across a name w wide; nW,seed,speed,length;x,y;dx,dy,ms;dx,dy,ms,held... is
// one somebody drew. W is how wide the drawing can be. Lines saved before this marker (r, and width,seed;x,y...) still load.
const inkW = (w) => Math.max(160, Math.min(900, Math.round(w)));
const inkTapPts = (seed, w, W) => { const R = inkRnd(seed * 31 + 5), rev = R() < .5, l = IO - 3 - R() * 15, e = Math.min(W - IE - 3 - R() * 9, IO + w + 8 + R() * 26), x0 = rev ? e : l, x1 = rev ? l : e, y0 = 46 + R() * 8, dy = (R() - .5) * 13, bow = (R() - .5) * 8, N = Math.max(16, Math.round((w + 28) / 14)); return Array.from({ length: N + 1 }, (_, i) => { const u = i / N; return [Math.round(x0 + (x1 - x0) * u), Math.round(y0 + dy * (u - .5) + bow * 4 * u * (1 - u))]; }); };
function inkRead(str, k, nw) {
  const tap = { seed: k % 1e6, w: nw, W: inkW(nw + 200), pts: inkTapPts(k % 1e6, nw, inkW(nw + 200)), spd: .8 };
  const out = String(str || '').split('|').map((one) => {
    if (one === 'r') return tap; const p = one.replace(/^[tn]/, '').split(';').map((c) => c.split(',').map(Number));
    if (one[0] === 't') { const [W, seed, w] = p[0]; return { W, seed, w, pts: inkTapPts(seed, w, W), spd: .8 }; }
    if (one[0] === 'n') { const [W, seed, spd, dist] = p[0]; let [x, y] = p[1]; return { W, seed, spd: spd / 100, dist, pts: [[x, y], ...p.slice(2).map(([dx, dy, dt, h]) => [x += dx, y += dy, dt, h && h / 20])] }; }
    if (!/^\d+,\d+(;-?\d+,-?\d+)+$/.test(one)) return null; const W = inkW(p[0][0] / 5 + 200), pts = p.slice(1).map(([x, y]) => [Math.max(IE, Math.min(W - IE, Math.round(x / 5 + IO))), Math.max(17, Math.min(83, Math.round(y / 5 + 50)))]); return pts.length > 1 ? { W, seed: p[0][1], pts, spd: .8 } : null;
  }).filter(Boolean);
  return out.length ? out : [tap];
}
function inkPlay(hand, one) { const [a, ...r] = one.pts; hand.down(a.slice(0, 2)); let D = 0, l = a; for (const p of r) { D += Math.hypot(p[0] - l[0], p[1] - l[1]); l = p; if (hand.m.move([p[0], p[1]], p[2]) && p[3]) hand.m.hold(p[3]); } hand.dist = one.dist ?? Math.round(D); hand.done(one.spd)(1); }
const inkCanvas = (W) => { const c = document.createElement('canvas'); c.width = W; c.height = IH; return c.getContext('2d'); };
let inkDesk = null; // one set of canvases and buffers that every finished drawing is made on
function inkFlat(strokes, pal) {
  const W = strokes[0].W; inkDesk ||= { c: [0, 1, 2, 3].map(() => inkCanvas(900)), buf: { w: new Uint8Array(9e4), on: new Uint16Array(9e4), was: new Uint8Array(9e4) } };
  for (const c of inkDesk.c) c.clearRect(0, 0, 900, IH); const hand = inkHand(W, strokes[0].seed, pal, inkDesk.c, inkDesk.buf); strokes.forEach((s) => inkPlay(hand, s)); hand.paint(); return inkPress(inkDesk.c, strokes, W);
}
// The layers pressed into one small canvas, cut to the drawing.
function inkPress(cs, strokes, W) {
  const xs = strokes.flatMap((s) => s.pts.map((p) => p[0])), x0 = Math.max(0, Math.min(...xs) - 34), x1 = Math.min(W, Math.max(...xs) + 34), c = inkCanvas(Math.max(1, x1 - x0)); for (const l of cs.slice(0, 3)) c.drawImage(l.canvas, -x0, 0); c.canvas.className = 'ink'; c.canvas.x0 = x0; c.canvas.setAttribute('aria-hidden', 'true'); return c.canvas;
}
// Drawings are remembered on this tablet too, so one shows again here even if it couldn't be saved with the check in.
let INK = {}; try { INK = JSON.parse(localStorage.getItem(PK('ink')) || '{}'); } catch {}
const inkKeep = (id, s) => { if (!s && !INK[id]) return; delete INK[id]; if (s) INK[id] = s; if (S.inkSync) return; for (let most = 400; most > 10; most /= 2) { const k = Object.keys(INK); for (const x of k.slice(0, Math.max(0, k.length - most))) delete INK[x]; try { localStorage.setItem(PK('ink'), JSON.stringify(INK)); return; } catch {} } };
const inkOf = (x) => ('stroke' in x ? x.stroke : INK[x.id]) || '';
const swipe = (nm, x) => `<span class="mk" data-k="${inkHash(x.id || nm) % 1e6}" data-ink="${x.checked_in_at ? esc(inkOf(x)) : ''}"><span class="mt">${esc(nm)}</span></span>${FAKE.rip.includes(nm) ? '<i class="rip">RIP</i>' : ''}`;
// Where a drawing sits: sized by the name's own letters. On the review bar it is a third taller, so it covers the letters from top to tail.
const inkZ = (t) => (parseFloat(getComputedStyle(t).fontSize) || 17) / 17 * (t.closest('.mini-cart') ? 1.35 : 1);
// The review words are one and a half times a name. Only a line too long for the phone gets smaller, and both ends of the stroke stay on the screen.
function barFit() { const b = document.querySelector('.mini-cart'), t = b?.querySelector('.mt'), m = t?.parentElement; if (!t || !b.clientWidth) return; t.style.fontSize = ''; const f = parseFloat(getComputedStyle(t).fontSize) || 26; t.style.fontSize = Math.floor(Math.min(f, b.clientWidth / (t.offsetWidth / f + 3.1)) * 10) / 10 + 'px'; const nw = Math.round(t.offsetWidth / inkZ(t) * 2); m.dataset.ink = `t${inkW(IO + nw + 46)},${+m.dataset.k},${nw}`; }
const inkSit = (c, z, at = '') => { c.style.cssText = `${at}left:${(c.x0 - IO) / 2 * z}px;margin-top:${-25 * z}px;width:${(c.wide || c.width) / 2 * z}px;height:${50 * z}px`; };
const inkDone = new Map(); // finished drawings by name and line, newest last, so a redraw of the page puts them straight back
function inkSet(m, c, z) { m.querySelector('.ink:not(.pen)')?.remove(); if (c) { inkSit(c, z, 'position:absolute;top:50%;right:auto;bottom:auto;'); m.style.position = 'relative'; m.prepend(c); } }
const inkStore = (key, c) => { inkDone.delete(key); inkDone.set(key, c); if (inkDone.size > 160) { const [k, o] = inkDone.entries().next().value; if (!o.isConnected) { inkDone.delete(k); o.width = 0; } else { inkDone.delete(k); inkDone.set(k, o); } } };
const inkLast = {}; // the last drawing of a mark that takes its shape from the name's width, so a redraw of the page finds it again
const inkOld = (s) => !s || /(^|\|)r(\||$)/.test(s); // needs the width of the name to be drawn
// The stroke behind the review words: a wide brush tip drawn for its own size at the screen's own sharpness, never a small drawing blown up. Its ends are
// hairs that curve to a point, some long and some short, with a little more ink where the stroke stopped.
function inkBarDraw(seed, nw, z, pal, res = Math.max(2, Math.min(4, window.devicePixelRatio || 1))) {
  const R = inkRnd((seed * 7717 + 13) % 1e9), W = inkW(IO + nw + 46), pts = inkTapPts(seed, nw, W), rev = pts[0][0] > pts[1][0], p = z / 2, xs = pts.map((q) => q[0]), l = Math.min(...xs), r = Math.max(...xs), h = 15.6 * p, sl = 3.2 * p;
  const x0 = Math.max(0, l - 24), wide = Math.min(W, r + 24) - x0, c = document.createElement('canvas'); c.width = Math.ceil(wide * p * res); c.height = Math.ceil(IH * p * res); c.className = 'ink'; c.x0 = x0; c.wide = wide; c.setAttribute('aria-hidden', 'true');
  const g = c.getContext('2d'); g.scale(res, res); g.fillStyle = pal.COL;
  const wave = () => { const a = Array.from({ length: 64 }, () => R() * 2 - 1); return (t) => { const i = Math.floor(t), u = t - i, s = u * u * (3 - 2 * u), at = (j) => a[((j % 64) + 64) % 64]; return at(i) * (1 - s) + at(i + 1) * s; }; };
  const line = [...pts].sort((a, b) => a[0] - b[0]), mid = (x) => { const u = Math.max(0, Math.min(1, (x / p + x0 - l) / (r - l))) * (line.length - 1), i = Math.min(line.length - 2, Math.floor(u)); return (line[i][1] + (line[i + 1][1] - line[i][1]) * (u - i)) * p; };
  const top = wave(), low = wave(), up = (x) => mid(x) - h + top(x / 52) * .5, dn = (x) => mid(x) + h + low(x / 47) * .5;
  // Where the solid ink of an end stops at each height v, from -1 at the top to 1 at the bottom.
  const end = (d, x, last) => { const n = wave(), lean = (R() - .5) * 2; return { d, x, last, y: mid(x), at: (v) => x - sl * v + d * (lean * v + n(v * 1.6 + 9) * 1.3 - 1.4 * Math.abs(v) ** 7) }; };
  const A = end(-1, (l - x0 - 2) * p, rev), B = end(1, (r - x0 + 2) * p, !rev), path = [], N = 22;
  for (let x = A.at(-1) + 2; x < B.at(-1) - 2; x += 6) path.push([x, up(x)]); for (let i = 0; i <= N; i++) { const v = -1 + 2 * i / N; path.push([B.at(v), B.y + v * h]); }
  for (let x = B.at(1) - 2; x > A.at(1) + 2; x -= 6) path.push([x, dn(x)]); for (let i = 0; i <= N; i++) { const v = 1 - 2 * i / N; path.push([A.at(v), A.y + v * h]); }
  g.beginPath(); path.forEach((q, i) => { const n = path[(i + 1) % path.length], m = [(q[0] + n[0]) / 2, (q[1] + n[1]) / 2]; i ? g.quadraticCurveTo(q[0], q[1], m[0], m[1]) : g.moveTo(m[0], m[1]); }); g.quadraticCurveTo(path[0][0], path[0][1], (path[0][0] + path[1][0]) / 2, (path[0][1] + path[1][1]) / 2); g.closePath(); g.fill();
  // One hair from the edge e at height v: w thick where it starts, len long, curving to a point.
  const hair = (e, v, w, len, tilt, d) => { const y = e.y + v * h, x = e.at(v) - d * 2.5, t = w / 2; g.beginPath(); g.moveTo(x, y - t); g.bezierCurveTo(x + d * (len * .4 + 2.5), y - t, x + d * (len * .75 + 2.5), y + tilt * .6 - t * .35, x + d * (len + 2.5), y + tilt); g.bezierCurveTo(x + d * (len * .75 + 2.5), y + tilt * .6 + t * .35, x + d * (len * .4 + 2.5), y + t, x, y + t); g.closePath(); g.fill(); };
  for (const e of [A, B]) {
    const n = wave(), L = e.last ? 9.8 : 7.2; g.fillStyle = pal.COL;
    for (let y = -h + 1.6; y < h - 1.4;) { const w = 1.3 + R() * 1.8, v = y / h, far = (.1 + .9 * Math.max(0, .5 + n(v * 2.6 + 5) * .8)) * (1 - .5 * Math.abs(v) ** 5); hair(e, v, w * 1.7, Math.max(1, L * far * (.5 + R() * .65)), (R() - .5) * 1.4, e.d); y += w * .66; }
    // The ink pushed to the end: a little darker there, gone a few pixels in.
    const k = e.last ? .5 : .22, [q, w] = [pal.coat(1.5).replace('rgb', 'rgba').replace(')', ''), e.last ? 11 : 7]; g.save(); g.globalCompositeOperation = 'source-atop'; g.transform(1, 0, -sl / h, 1, sl / h * e.y, 0);
    const s = g.createLinearGradient(e.x + e.d * L * .7, 0, e.x - e.d * w, 0); for (const [o, a] of [[0, 1], [.3, .8], [.6, .34], [1, 0]]) s.addColorStop(o, `${q},${(k * a).toFixed(3)})`); g.fillStyle = s; g.fillRect(e.d > 0 ? e.x - w : e.x - 24, e.y - h - 6, w + 24, 2 * h + 12); g.restore();
    // A few hairs ran dry and leave a thin gap that closes further in.
    g.save(); g.globalCompositeOperation = 'destination-out'; for (let i = 0, m = 2 + Math.floor(R() * 2); i < m; i++) { g.fillStyle = `rgba(0,0,0,${(.5 + R() * .4).toFixed(2)})`; hair({ at: (v) => e.at(v) + e.d * L * 1.2, y: e.y }, -.8 + 1.6 * (i + R()) / m, .7 + R() * .7, L * 1.2 + 2 + R() * 7, (R() - .5) * 1.8, -e.d); } g.restore();
  }
  return c;
}
function inkShow(m, w) {
  const t = m.lastElementChild, z = inkZ(t), pal = inkPalette(), nw = Math.round(w / z * 2), key = m.dataset.k + '|' + pal.id + '|' + (inkOld(m.dataset.ink) ? nw : '') + '|' + m.dataset.ink; if (m.dataset.was === key && m.querySelector('.ink:not(.pen)')) return;
  let c = inkDone.get(key); if (!c || !c.width) c = m.closest('.mini-cart') ? inkBarDraw(+m.dataset.k, nw, z, pal) : inkFlat(inkRead(m.dataset.ink, +m.dataset.k, nw), pal); inkStore(key, c); m.dataset.was = key; inkSet(m, c, z); if (inkOld(m.dataset.ink)) inkLast[m.dataset.k + '|' + pal.id + '|' + m.dataset.ink] = key;
}
// Only names on the screen, or about to be, are drawn: a list of hundreds costs no more than the ones in view.
let inkQ = new Set(), inkGo = 0, inkEyes = null;
const inkSlice = () => { inkGo = 0; const t0 = performance.now(); for (const m of inkQ) { inkQ.delete(m); if (m.isConnected && m.inkSeen && m.closest('.isin')) { const w = m.lastElementChild.offsetWidth; if (w) inkShow(m, w); } if (performance.now() - t0 > 7) break; } if (inkQ.size) inkGo = requestAnimationFrame(inkSlice); };
const inkWant = (m) => { inkQ.add(m); inkGo ||= requestAnimationFrame(inkSlice); };
function inkWatch(root) { const top = root?.querySelector?.('.glpage,.page,.reg') || null; inkEyes?.disconnect(); inkEyes = new IntersectionObserver((es) => { for (const e of es) { const m = e.target; m.inkSeen = e.isIntersecting; if (e.isIntersecting) { if (m.closest('.isin')) inkWant(m); } else if (!m.classList.contains('live')) { m.querySelector('.ink:not(.pen)')?.remove(); delete m.dataset.was; } } }, { root: top?.scrollHeight > top?.clientHeight ? top : null, rootMargin: '300px 0px' }); }
// A long name on the guest list or in Payouts gets smaller instead of losing its end.
function payFit(root) { const cut = []; for (const t of root.querySelectorAll('.payouts .row.pay .mt,.gname .mt')) { if (t.style.fontSize) t.style.fontSize = ''; if (t.scrollWidth > t.clientWidth + 1) cut.push([t, t.clientWidth / t.scrollWidth]); } for (const [t, k] of cut) t.style.fontSize = Math.floor(Math.max(.7, k) * (parseFloat(getComputedStyle(t).fontSize) || 14) * 10 - 1) / 10 + 'px'; }
// After the page is drawn, or its marks have changed: drawings already made go straight back in, the rest follow as they come into view.
function inkFit(root = document, again) {
  if (root === document) { barFit(); inkWatch(root); } payFit(root);
  for (const m of root.querySelectorAll('.mk')) {
    const pal = inkPalette().id, own = m.closest('.cart,.mini-cart'); if (own) m.inkSeen = true; else if (root === document) inkEyes.observe(m); if (!m.closest('.isin')) { if (m.dataset.was) { delete m.dataset.was; inkSet(m); } continue; }
    if (again) delete m.dataset.was; const old = inkOld(m.dataset.ink), key = old ? inkLast[m.dataset.k + '|' + pal + '|' + m.dataset.ink] : m.dataset.k + '|' + pal + '||' + m.dataset.ink, c = !again && inkDone.get(key);
    if (c?.width && !m.querySelector('.ink:not(.pen)')) { if (old) { m.dataset.was = key; inkSet(m, c, inkZ(m.lastElementChild)); } else inkShow(m, 1); } else if (m.inkSeen && (root !== document || again || own)) inkWant(m);
  }
}
addEventListener('resize', () => inkFit(document, true)); document.fonts?.ready.then(() => inkFit(document, true)); document.fonts?.addEventListener?.('loadingdone', () => inkFit(document, true));
const inkSeed = () => Math.floor(Math.random() * 1e6);
// The stroke a tap draws, from one side or the other.
const inkTap = (el) => { const m = el.querySelector('.mk'), t = m?.lastElementChild; if (!t?.offsetWidth) return ''; const z = inkZ(t), b = el.getBoundingClientRect(), n = t.getBoundingClientRect(); return `t${inkW((b.right - n.left) / z * 2 + IO)},${inkSeed()},${Math.round(t.offsetWidth / z * 2)}`; };
const inkStill = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
// The layers a line is drawn on while it is being made.
function inkLayers(m, W, z) { const box = document.createElement('span'); box.className = 'ink pen'; box.setAttribute('aria-hidden', 'true'); const cs = [0, 1, 2, 3].map(() => inkCanvas(W)); for (const c of cs) { c.canvas.x0 = 0; inkSit(c.canvas, z); box.append(c.canvas); } m.querySelectorAll('.pen').forEach((p) => p.remove()); m.lastElementChild.before(box); return { box, cs }; }
// The finished drawing takes the place of the layers it was made on, looking just the same.
function inkOver(m, L, strokes, W, z, end, key, late) { end(1); inkStore(key, inkPress(L.cs, strokes, W)); L.box.remove(); if (late || !m.isConnected) return; m.classList.remove('live'); if (m.closest('.isin')) { m.dataset.was = key; inkSet(m, inkDone.get(key), z); } }
// The edge a hand leaves settles over a moment first.
function inkSettle(m, L, strokes, W, z, end, key) {
  const run = m.inkRun = (m.inkRun || 0) + 1, t0 = performance.now(), over = () => inkOver(m, L, strokes, W, z, end, key, m.inkRun !== run);
  if (inkStill()) return over(); const step = (now) => { if (!m.isConnected || m.inkRun !== run) return over(); const u = Math.max(0, (now - t0) / 90); if (u >= 1) return over(); end(u); requestAnimationFrame(step); }; requestAnimationFrame(step);
}
// One name was just checked in or out here. A tap sees its stroke run across from one side or the other.
function inkPut(el, x) {
  const on = !!x.checked_in_at, was = el.classList.contains('isin'), m = el.querySelector('.mk'); el.classList.toggle('isin', on); el.setAttribute('aria-pressed', on); if (!m) return;
  const s = on ? inkOf(x) : '', same = m.dataset.ink === s; m.dataset.ink = s; if (same && on && m.classList.contains('live')) return;
  const run = m.inkRun = (m.inkRun || 0) + 1; m.classList.remove('live'); m.querySelectorAll('.pen').forEach((p) => p.remove()); m.inkSeen = true;
  if (!on) { delete m.dataset.was; return inkSet(m); }
  if (was || !/^t[\d,]+$/.test(s) || inkStill()) return inkShow(m, m.lastElementChild.offsetWidth);
  const z = inkZ(m.lastElementChild), pal = inkPalette(), one = inkRead(s)[0], L = inkLayers(m, one.W, z), hand = inkHand(one.W, one.seed, pal, L.cs), pts = one.pts, far = pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0), long = 190 + Math.min(170, far * .3), t0 = performance.now(); let i = 1, D = 0, to = null; m.classList.add('live'); hand.down(pts[0]);
  const step = (now) => { if (m.inkRun !== run || !m.isConnected) return; const u = Math.min(1, Math.max(.02, (now - t0) / long)), v = u * (1.5 - .5 * u); for (; i < pts.length && i <= Math.max(1, v * (pts.length - 1)); i++) { D += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); hand.m.move(pts[i]); } hand.dist = Math.round(D); to ||= hand.aim(one.spd, pts[pts.length - 1][0], Math.round(far), true);
    if (u < 1) { const h = v * (pts.length - 1), a = pts[Math.floor(h)], b = pts[Math.floor(h) + 1] || a, w = h % 1; hand.live(Math.max(0, (u - .55) / .45), to, h < 1 ? null : [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w]); requestAnimationFrame(step); } else { const end = hand.done(one.spd); hand.paint(); inkOver(m, L, [one], one.W, z, end, m.dataset.k + '|' + pal.id + '||' + s); } };
  requestAnimationFrame(step);
}
// While someone is drawing nothing redraws the page under them; a redraw that came up waits for the line to end.
let penOn = false, penLate = false;
// Follows one finger or the mouse once it turns out to be drawing, over whatever is already on the name.
function inkPen(el, x, y) {
  const m = el.querySelector('.mk'), t = m.lastElementChild, n = t.getBoundingClientRect(), b = el.getBoundingClientRect(), mid = n.top + n.height / 2, z = inkZ(t), nw = Math.round(n.width / z * 2), pal = inkPalette(), inn = el.classList.contains('isin');
  let old = inn ? m.dataset.ink : ''; if (inn && inkOld(old)) old = (old || 'r').split('|').map((o) => o === 'r' ? `t${inkW((b.right - n.left) / z * 2 + IO)},${+m.dataset.k % 1e6},${nw}` : o).join('|'); while (old.length > 5000 && old.includes('|')) old = old.slice(old.indexOf('|') + 1);
  const under = old ? inkRead(old, +m.dataset.k, nw) : [], W = under[0]?.W || inkW((b.right - n.left) / z * 2 + IO), seed = under[0]?.seed ?? inkSeed();
  m.inkRun = (m.inkRun || 0) + 1; const L = inkLayers(m, W, z), hand = inkHand(W, seed, pal, L.cs); under.forEach((s) => inkPlay(hand, s));
  // Where the ink has to stop at each end, and at the top and bottom of the row: a little different on every pass, and never a straight line.
  const R = inkRnd(seed * 17 + under.length * 991 + 3), T = Math.max(17, 50 - (mid - b.top + 5) / z * 2 + 17), F = Math.min(83, 50 + (b.bottom - mid + 5) / z * 2 - 17); let lim, far = 0, way = 0;
  const roll = () => { lim = { l: IE + R() * 16, r: W - IE - R() * 16, h: 2 + R() * 4, f: R() * 6.3, c: 13 + R() * 20 }; }; roll();
  const at = (px, py) => {
    const u = (px - n.left) / z * 2 + IO, v = (py - mid) / z * 2 + 50; if (way && (far - u) * way > 16) { way = -way; far = u; roll(); } else if (!way) { if (far && Math.abs(u - far) > 8) way = Math.sign(u - far); else far ||= u; } else if ((u - far) * way > 0) far = u;
    const X = Math.max(lim.l, Math.min(lim.r, u)), wob = lim.h * (1 + Math.sin(X / lim.c + lim.f)) / 1.4; return [Math.round(X), Math.round(Math.max(T + wob, Math.min(F - wob, v)))];
  };
  let lx = x, went = 0, tall = 0, frame = 0, spd = 0, dist = 0, a = at(x, y), last = a, prev = [a, performance.now()], when = prev[1]; const pts = [a];
  const paint = () => { frame = 0; hand.dist = dist; hand.live(); }, ask = () => { frame ||= requestAnimationFrame(paint); };
  hand.down(a.slice()); m.classList.add('live'); penOn = true;
  const held = setInterval(() => { const d = performance.now() - when; if (d > 140 && d < 900 && pts.length > 1) { spd = 0; const h = Math.round(Math.min(1, d / 700) * 20); pts[pts.length - 1][3] = hand.m.hold(h / 20) * 20; ask(); } }, 60);
  return {
    to(px, py) {
      went += Math.abs(px - lx); lx = px; tall = Math.max(tall, Math.abs(py - y)); const v = at(px, py), now = performance.now(), D = Math.hypot(v[0] - prev[0][0], v[1] - prev[0][1]); if (!D) return; dist += D; if (now > prev[1]) { spd = spd * .6 + D / (now - prev[1]) * .4; prev = [v, now]; }
      const dt = Math.max(1, Math.min(999, Math.round(now - when))); if (pts.length < 700 && hand.m.move(v, dt)) { when = now; pts.push([v[0], v[1], dt]); last = v; } ask();
    },
    // Gives back everything on the name now, 'tap' when the finger only wobbled, or nothing when it was not a line (keep is false when the page took the finger away, and then only a plainly sideways line counts).
    end(keep) {
      clearInterval(held); cancelAnimationFrame(frame); penOn = false; if (penLate) { penLate = false; setTimeout(render, 0); }
      const off = (r) => { L.box.remove(); m.classList.remove('live'); return r; };
      if (tall > went * (keep ? 1.5 : .6) || (!keep && went < 40)) return off(''); if (went < 20 || pts.length < 2) return off(tall < 14 ? 'tap' : '');
      spd = Math.min(9, Math.round(spd * 100) / 100); dist = hand.dist = Math.round(dist); const one = { W, seed, spd, dist, pts }; let [ax, ay] = a;
      const s = (old ? old + '|' : '') + `n${W},${seed},${Math.round(spd * 100)},${dist};${ax},${ay}` + pts.slice(1).map(([px, py, dt, h]) => { const o = `;${px - ax},${py - ay},${dt}${h ? ',' + Math.round(h) : ''}`; ax = px; ay = py; return o; }).join('');
      m.dataset.ink = s; hand.paint(); const end = hand.done(spd); hand.paint(); inkSettle(m, L, [...under, one], W, z, end, m.dataset.k + '|' + pal.id + '||' + s); return s;
    },
  };
}
// Door sales without a name share one line at the top of the tickets. Tapping it opens the sales themselves.
const dsOf = () => S.bookings.filter((b) => b.sale && (S.glView !== 'sales' || !S.viaF || payLabel(viaOf(b)) === S.viaF));
const dsSay = (of) => { const n = of.filter((b) => b.checked_in_at).length; return [`${n} in`, of.length > n ? `${of.length - n} not in` : '']; };
const doorLine = () => { const of = dsOf(); if (!of.length || (S.glView === 'in' && !of.some((b) => b.checked_in_at))) return ''; const [a1, b1] = dsSay(of); return `<button class="row dsline" data-ds><b>Door sales</b><span class="dsn">${a1}</span><small class="dso">${b1}</small></button>`; };
let dsDraw = null; // the open list of door sales, so it follows the counts
const dsSync = () => { const l = document.querySelector('.dsline'); if (l) { const [a1, b1] = dsSay(dsOf()); if (l.children[1].textContent !== a1) l.children[1].textContent = a1; if (l.children[2].textContent !== b1) l.children[2].textContent = b1; } dsDraw?.(); };
// Every door sale, newest first. Change opens one sale, and then − and + take its people out and back in one at a time.
function doorSheet(quick) {
  let open = null, last = ''; const v = sheet(`<div class="dshead"><h2>Door sales</h2><p class="sub"></p></div><div class="dslist"></div><div class="acts"><button class="btn main" data-x>Done</button></div>`, (w, close) => { w.querySelector('[data-x]').onclick = close; });
  v.querySelector('.sheet').classList.add('dssheet'); const box = v.querySelector('.dslist');
  const draw = dsDraw = () => {
    if (!v.isConnected) { if (dsDraw === draw) dsDraw = null; return; }
    const by = new Map(); for (const b of S.bookings) if (b.sale) by.set(b.sale, [...(by.get(b.sale) || []), b]);
    const h = [...by].sort((x, z) => String(z[1][0].created_at).localeCompare(String(x[1][0].created_at))).map(([id, of]) => { const n = of.filter((b) => b.checked_in_at).length, all = of.length, word = all === 1 ? (n ? 'in' : 'not in') : n === all ? `${n} in` : `${n} of ${all} in`;
      return `<div class="row dsrow"><div class="n"><b>${esc(when(of[0].created_at, { weekday: 'short', hour: 'numeric', minute: '2-digit' }))}</b><small><span class="via v-${esc(viaOf(of[0]))}">${payLabel(viaOf(of[0]))}</span> ${money(of.reduce((c, b) => c + (b.amount_cents || 0), 0))} · ${all} ticket${all > 1 ? 's' : ''}</small></div>${open === id ? `<span class="dsedit"><button class="btn o" data-dsm="${id}" aria-label="One out" ${n ? '' : 'disabled'}>−</button><b>${word}</b><button class="btn o" data-dsp="${id}" aria-label="One in" ${n < all ? '' : 'disabled'}>+</button></span>` : `<span class="dsin">${word}</span><button class="btn o sm" data-dse="${id}">Change</button>`}</div>`; }).join('') || '<p class="sub">No door sales yet.</p>';
    const [a1, b1] = dsSay(S.bookings.filter((b) => b.sale)); v.querySelector('.sub').textContent = b1 ? a1 + ', ' + b1 : a1; if (h !== last) { last = h; const y0 = box.scrollTop; box.innerHTML = h; box.scrollTop = y0; }
  };
  let at = 0;
  box.onclick = (e) => { const b = e.target.closest('button'); if (!b) return; const d = b.dataset;
    if (d.dse) { open = d.dse; at = Date.now(); tap(); return draw(); } const id = d.dsm || d.dsp; if (!id || Date.now() - at < 450) return; tap(); // a double press on Change doesn't reach the −
    const of = S.bookings.filter((x) => x.sale === id), x = d.dsm ? of.filter((o) => o.checked_in_at).pop() : of.find((o) => !o.checked_in_at); if (!x) return;
    quick(x, () => {}, () => { x.checked_in_at = d.dsm ? null : new Date().toISOString(); }, () => api(d.dsm ? 'door/checkout' : 'door/checkin', { booking_id: x.id }), `One door sale is ${d.dsm ? 'out' : 'in'}`); };
  draw();
}
function paidRow(p) {
  const tag = `<span class="via v-${esc(String(p.via || 'cash'))}">${payLabel(p.via)}</span>`;
  if (p.kind === 'g') return guestRow(p, tag);
  const x = p.extra || [], cents = x.reduce((a, e) => a + (e.amount_cents || 0), p.amount_cents || 0), at = (e) => (e.checked_in_at ? `data-bout="${e.id}"` : `data-bin="${e.id}"`);
  const row = (cls) => `<button class="${cls} tapin${p.checked_in_at ? ' isin' : ''}" ${at(p)} aria-pressed="${!!p.checked_in_at}"><div class="n"><b>${swipe(p.name, p)}</b><small>${tag}${cents ? ' ' + money(cents) : ''}</small></div></button>`;
  return x.length ? `<div class="row glrow${x.length > 3 ? ' many' : ''}">${row('gname')}${x.map((e) => `<button class="plusbtn${e.checked_in_at ? ' isin' : ''}" ${at(e)} aria-pressed="${!!e.checked_in_at}" aria-label="${esc(e.name)}">+1</button>`).join('')}</div>` : row('row');
}
// The list only keeps how many of someone's plus ones came, not which circles. So that each +1 circle works as its
// own switch, this tablet remembers which ones were tapped; when the count from the list doesn't match (another
// tablet changed it), it falls back to lighting that many from the left.
const plusMask = {};
function plusLit(g) {
  const n = Math.min(g.plus || 0, g.plus_in || 0); let m = plusMask[g.id];
  if (!m || m.size !== n || [...m].some((i) => i >= (g.plus || 0))) m = plusMask[g.id] = new Set(Array.from({ length: n }, (_, i) => i));
  return m;
}
// Tap the name to check them in. Each plus one has its own button next to the name.
const delList = (g) => (g.grp === 'permanent' ? 'crew' : g.grp);
function guestRow(g, tag = '') {
  // Guests show just the name. A paid ticket keeps how it was paid.
  const sub = tag;
  // One +1 button, or for more than one plus one a single counter: tap to count each one in (+1/3, +2/3...), past the top it goes back to +0.
  // In delete mode a – circle stands in for the +1s; pressed once it turns into Delete, until that is tapped or she taps elsewhere.
  const pluses = S.delAsk === g.id ? `<button class="btn delgo" data-gdel="${g.id}">Delete</button>` : S.delMode === delList(g) ? `<button class="delmark" data-gask="${g.id}" aria-label="Delete ${esc(g.name)}">–</button>` : Array.from({ length: g.plus || 0 }, (_, i) => `<button class="plusbtn${plusLit(g).has(i) ? ' isin' : ''}" data-gplus="${g.id}" data-pi="${i}">+1</button>`).join('');
  return `<div class="row glrow${g.plus > 3 ? ' many' : ''}"><button class="tapin gname${g.checked_in_at ? ' isin' : ''}" ${g.checked_in_at ? `data-gundo="${g.id}"` : `data-gin="${g.id}"`} aria-pressed="${!!g.checked_in_at}"><div class="n"><b>${g.sparkle_id ? `<span class="spk">${swipe(g.name, g)}<i></i><i></i><i></i><i></i></span>` : swipe(g.name, g)}</b>
    ${sub.trim() ? `<small>${sub}</small>` : ''}${g.flagged ? `<div class="flag">Do not admit: ${esc(g.flagged.note)} (${esc(g.flagged.until)})</div>` : ''}</div></button>${pluses}</div>`;
}

// ---------- wiring ----------
function wireCart() {
  const on = (sel, fn) => document.querySelectorAll(sel).forEach((el) => (el.onclick = (e) => { tap(); fn(el, e); }));
  on('[data-inc]', (b) => { const l = S.cart[b.dataset.inc]; if (l) l.qty++; render(); });
  on('[data-dec]', (b) => { const l = S.cart[b.dataset.dec]; if (l && --l.qty <= 0) S.cart.splice(b.dataset.dec, 1); if (!S.cart.length) S.discount = null; render(); });
  on('#clear', () => { S.cart = []; S.customer = null; S.discount = null; S.cartOpen = false; S.oneIn = true; render(); });
  on('#openCart', () => { S.cart.forEach((l) => { delete l.mark; }); S.cartOpen = true; render(); keepUp(60000); });
  on('#closeCart', () => { S.cartOpen = false; render(); });
  on('#clearWho', () => { S.customer = null; render(); });
  on('#cash', () => (S.cart.length ? needPerson(() => cashSheet()) : nudgeTickets()));
  on('#charge', () => (qrMode() ? ticketQr() : S.cart.length ? needPerson(startCharge) : nudgeTickets()));
}
function wire() {
  const on = (sel, fn) => document.querySelectorAll(sel).forEach((el) => (el.onclick = (e) => { tap(); fn(el, e); }));
  wireCart();
  on('#listAgain', () => askAgain());
  on('[data-tab]', (b) => { S.tipsOpen = false; S.tab = b.dataset.tab; barInk = null; S.cartOpen = false; S.salesOpen = false; render(); loadTab(true); });
  on('#evPick', () => showPicker());
  on('#pastBtn2', () => pastShowPicker());
  on('[data-mode]', (b) => { if (classOnly()) return; S.mode = b.dataset.mode; saveP('mode', S.mode); savePrefs(); S.cat = classMode() ? 'classes' : 'tickets'; S.cart = []; S.tab = 'gear'; render(); });
  on('[data-xtab]', (b) => { const k = b.dataset.xtab, x = new Set(S.extraTabs || []); x.has(k) ? x.delete(k) : x.add(k); S.extraTabs = [...x]; saveP('extraTabs', JSON.stringify(S.extraTabs)); savePrefs(); render(); });
  // Working the door: with PINs on, switching to another person takes that person's own PIN.
  // With PINs off, tapping a name says who is on the door. With PINs on there are no names here: "switch person"
  // puts the PIN pad up and whoever types their PIN is the one signed in.
  on('[data-door]', async (b) => { const nm = b.dataset.door; S.flyerBy = S.flyerBy === nm ? '' : nm; saveP('flyerBy', S.flyerBy); await usePrefs(); render(); });
  on('#pingNow', () => checkNet());
  on('#reloadApp', (b) => { b.classList.add('on'); reloadApp(); }); // next to tooltips, on Settings only
  on('[data-class]', (b) => { S.classFor = b.dataset.class; S.classOpt = 'one'; render(); });
  on('[data-copt]', (b) => { S.classOpt = b.dataset.copt; render(); });
  on('[data-cpack]', (b) => { const it = S.catalog.items.find((i) => i.product_id === b.dataset.cpack); if (it) addItem(it.product_id); });
  on('[data-cdate]', (b) => addClassDate(b.dataset.cdate));
  on('#tipsBtn', (b, e) => { e.stopPropagation(); S.tipsOpen = !S.tipsOpen; render(); });
  on('[data-calgo]', (b) => { S.ci = S.ci || { q: '' }; S.ci.cls = b.dataset.calcls; S.ci.occ = b.dataset.calgo; S.tab = 'cin'; render(); ciLoad(); });
  on('[data-cat]', (b) => { S.cat = b.dataset.cat; render(); if (S.cat === 'checkin') ciLoad(); });
  on('[data-cig]', (b) => { S.ci.cls = b.dataset.cig; S.ci.occ = null; S.ci.past = false; render(); ciLoad(); });
  on('[data-cid]', (b) => { S.ci.occ = b.dataset.cid; render(); ciLoad(); });
  on('#ciPast', () => { S.ci.past = !S.ci.past; if (!S.ci.past) S.ci.occ = null; render(); ciLoad(); });
  on('#ciNew', () => customerSheet('New person for this class. They get a drop in for this date in the sale.', () => { addItem('occ:' + S.ci.occ); if (S.tab === 'cin') S.tab = 'buy'; S.cartOpen = true; render(); }, true));
  const ciq = document.getElementById('ciq'); if (ciq) ciq.oninput = () => { S.ci.q = ciq.value; clearTimeout(S.ci.t); S.ci.t = setTimeout(ciSearch, 250); };
  on('[data-add]', (b) => { if (Date.now() - dragDone > 600) addItem(b.dataset.add); });
  on('#editItems', () => itemsSheet());
  fitDrinks(); dragDrinks();
  const keepAmt = () => { const a = document.getElementById('famt'); if (a && !S.flyerCustom) S.flyerAmt = Math.round(parseFloat(a.value) * 100) || null; };
  on('#fMinus', () => { keepAmt(); const ls = S.cart.filter((l) => l.product_id === S.flyerFor); const l = ls[ls.length - 1]; if (!l) return; l.qty--; if (l.qty <= 0) S.cart.splice(S.cart.indexOf(l), 1); if (!S.cart.length) S.discount = null; render(); });
  on('#fPlus', () => { keepAmt(); S.flyerQty = 1; addFromPanel(); });
  // On the website only (no pull down with a mouse): the refresh circle lights up, then says Refreshed.
  on('#webRefresh', async (b) => { b.classList.add('on'); try { if (await freshCheck(true)) return; sqMark = sqMark && over() ? '' : sqMark; await Promise.all([loadCatalog(), loadTab(), sqPoll()]); render(); toast('Refreshed'); } catch (e) { toast(e.message, true); } const nb = document.getElementById('webRefresh'); nb?.classList.add('on'); setTimeout(() => nb?.classList.remove('on'), 500); });
  // When the app opens on a show, the sale starts with one ticket in it. After that it's up to whoever is selling
  // (a drink only sale has none).
  if (!S.oneIn && document.getElementById('fPlus') && !S.cart.some((l) => l.product_id === S.flyerFor)) {
    S.oneIn = true; S.flyerQty = 1; addFromPanel(); if (S.cart.length === 1) S.cart[0].auto = 1; return;
  }
  on('#famtCustom', () => amountSheet('Amount', S.flyerCustom ? S.flyerAmt : null, async (c) => { const it = S.catalog.items.find((i) => i.product_id === S.flyerFor); if (c > 0 && it && c < it.price_cents) return setTimeout(() => nudge(document.getElementById('famt')?.closest('.slidecol'), `The lowest price is ${short(it.price_cents)}`), 300); S.flyerCustom = c > 0; S.flyerAmt = c > 0 ? c : null; if (c > 0) repriceSliding(S.flyerFor, c); render(); }));
  const fr = document.getElementById('famt');
  if (fr && fr.type === 'range') {
    // Moving the slider reprices tickets already in the sale as it moves. Only the sale panel redraws,
    // so the slider keeps moving under the finger.
    fr.oninput = () => {
      S.flyerCustom = false; S.flyerAmt = Math.round(+fr.value * 100); 
      if (repriceSliding(S.flyerFor, S.flyerAmt)) {
        const tmp = document.createElement('div'); tmp.innerHTML = VIEWS.sell();
        const n = tmp.querySelector('aside.cart'), o = document.querySelector('aside.cart');
        if (n && o) { o.innerHTML = n.innerHTML; wireCart(); }
      }
    };
  }
  document.querySelectorAll('[data-dchip]').forEach((b) => b.onclick = () => pickDiscount(b.dataset.dchip));
  on('#tzLess', () => sizeStep(-1)); on('#tzMore', () => sizeStep(1));
  on('[data-theme]', (b) => { S.theme = b.dataset.theme; saveP('theme2', S.theme); savePrefs(); if (S.info && myName()) S.info.looks = { ...(S.info.looks || {}), [myName().toLowerCase()]: S.theme }; applyTheme(); render(); });
  on('[data-set]', (b) => setSheet(+b.dataset.set));
  on('#addSet', () => setSheet(null));
  on('#assignBtn', () => addRoleSheet());
  on('[data-tipm]', (b) => { S.tipMode = b.dataset.tipm; saveP('tipUnit', S.tipMode); savePrefs(); render(); });
  on('#doorAdd', doorAddSheet);
  on('#pinSheet', () => sheet(`<h2>PINs</h2><div class="prow" style="justify-content:center"><button class="pcirc" id="newPin" style="margin:0 0 calc(6px*var(--tz,1))">Reset my PIN</button>${/^lief\b/i.test(myName()) ? '<button class="pcirc" id="newMaster" style="margin:0 0 calc(6px*var(--tz,1))">Set master PIN</button>' : ''}</div>${/^lief\b/i.test(myName()) ? `<div class="grp">Reset someone's PIN</div><div class="prow">${peopleFor('Door').filter((n) => n !== myName()).map((n) => `<button class="chip big" data-an="${esc(n)}"${lw(firstOf(n))}>${esc(firstOf(n))}</button>`).join('')}</div>` : ''}
    ${/^lief\b/i.test(myName()) ? `<p style="color:var(--muted);margin:calc(10px*var(--tz,1)) 0 0">Resetting someone takes the master PIN.</p><div class="grp">Send a link to set a PIN</div><div class="prow">${peopleFor('Door').map((n) => `<button class="chip big" data-pl="${esc(n)}"${lw(firstOf(n))}>${esc(firstOf(n))}</button>`).join('')}</div><div class="grp">Claude</div><div id="claudeRow" style="display:flex;align-items:center;justify-content:space-between;gap:12px;color:var(--muted);min-height:calc(40px*var(--tz,1))">Checking…</div>` : ''}`, (v, close) => {
    // Whether Claude is connected (worker/mcp.js). The first tap on cut off asks, the second does it.
    const row = v.querySelector('#claudeRow'), show = (c) => {
      row.innerHTML = c.on ? `<span>Connected. Last used ${esc(new Date(c.used_at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</span><button class="chip big" id="claudeOff">Cut off</button>` : 'Not connected.';
      const b = row.querySelector('#claudeOff'); if (b) b.onclick = async () => { tap(); if (b.textContent !== 'Cut off?') { b.classList.add('on'); b.textContent = 'Cut off?'; return; } b.disabled = true; try { show(await api('claude', {})); } catch (e) { b.disabled = false; toast(e.message, true); } };
    };
    if (row) api('claude').then(show).catch(() => { row.textContent = 'Could not check.'; });
    v.querySelectorAll('[data-pl]').forEach((b) => b.onclick = async () => {
      tap(); let j; try { j = await api('pin/link', { name: b.dataset.pl }); } catch (e) { return toast(e.message, true); }
      close(); const q = qrcode(0, 'M'); q.addData(j.url); q.make();
      sheet(`<h2 style="text-align:center">${esc(firstOf(j.name))}'s PIN link</h2><div class="qrbox">${q.createSvgTag({ cellSize: 8, margin: 2, scalable: true })}</div><p style="text-align:center;color:var(--muted);margin:calc(10px*var(--tz,1)) 0 0">They pick their own 4 numbers. It works once, for 7 days.</p>
        <div class="acts"><button class="btn o" data-x>Done</button><button class="btn main" data-ok>Copy link</button></div>`, (w, shut) => { w.querySelector('[data-x]').onclick = shut; w.querySelector('[data-ok]').onclick = async () => { tap(); try { await navigator.clipboard.writeText(j.url); toast('Link copied'); } catch { toast('This tablet would not copy it. Scan the code instead.', true); } }; });
    });
    v.querySelectorAll('[data-an]').forEach((b) => b.onclick = async () => {
      tap(); close();
      const master = await askPin('Master PIN'); if (master == null) return;
      try { await api('pin/reset', { name: b.dataset.an, master }); toast(`${firstOf(b.dataset.an)}'s PIN is cleared. They need the master PIN to sign in`); } catch (e) { toast(e.message, true); }
    });
    v.querySelector('#newPin').onclick = () => { tap(); close(); myNewPin(); };
    const nm = v.querySelector('#newMaster'); if (nm) nm.onclick = () => { tap(); close(); newMasterPin(); };
  }));
  on('[data-assignrole]', (b) => assignCrew(b.dataset.assignrole));
  wireBookFor();
  on('[data-dk]', (b) => drawerSheet(b.dataset.dk)); histWire();
  wireSales();
  on('[data-pamt]', (b) => { const p = S.money.payouts.find((x) => x.id === b.dataset.pamt); if (p?.id) amountSheet('Amount to pay', unsetAmt(p) || p.pct != null ? null : p.amount_cents, (c, v, cleared, pc) => !cleared && !v.querySelector('#as').value.trim() ? null : paySave('payout/' + p.id, cleared ? { clear: true } : pc != null ? { pct: pc } : { amount_cents: c }, () => { const q = S.money.payouts.find((x) => x.id === p.id); if (q) { q.pct = pc ?? null; q.amount_cents = pc != null ? splitWorth(pc) : c; q.amount_set = cleared ? 0 : 1; } }), '', true); });
  // One Pay button per row opens a small drawer right under it: amount, how, then Payout (paid now)
  // or Save amount (owed, pay later). No pop up.
  const tog = (k) => { S.payOpen = S.payOpen === k ? null : k; S.payHow = 'cash'; render(); };
  on('[data-pp]', (b) => { if (b.dataset.pp) tog('p:' + b.dataset.pp); });
  on('[data-pv]', (b) => document.querySelector(`[data-vamt="${b.dataset.pv}"]`)?.click());
  // A Square payout waits on the Square Bill Pay list; tap it once it's paid there.
  on('[data-psq]', (b) => { const at = new Date().toISOString(); paySave('payout/' + b.dataset.psq, { paid: true, method: 'square', sent: true, by: myName(), at }, () => { const p = S.money.payouts.find((x) => x.id === b.dataset.psq); if (p) p.paid_at = at; }); });
  on('[data-phow]', (b) => { S.payHow = b.dataset.phow; document.querySelectorAll('[data-phow]').forEach((x) => x.classList.toggle('on', x === b)); const go = document.querySelector('.paydrawer [data-pgo]'); if (go) go.textContent = S.payHow === 'square' ? 'Square' : 'Pay'; const o = document.querySelector('.pother'); if (o) { o.value = ''; o.classList.remove('on'); } });
  // The typed method: tapping it lights it up right away, it grows with what's typed (40 letters at most), onto more lines once the row is full, and leaving
  // it empty hands the highlight back to cash.
  { const o = document.querySelector('.pother'), chips = () => document.querySelectorAll('[data-phow]');
    const fit = () => { o.style.width = 70 * TZ + 'px'; o.style.height = '0'; o.style.padding = `0 ${6 * TZ}px`; const w = Math.min(o.parentElement.parentElement.clientWidth - 28 * TZ, Math.max(70, 28 + Math.ceil([...o.value].length * 8.6)) * TZ); o.style.width = (o.value ? w : 70 * TZ) + 'px'; const t = o.value ? o.scrollHeight : 18 * TZ, h = Math.max(70 * TZ, t + 24 * TZ); o.style.height = h + 'px'; o.style.paddingTop = o.style.paddingBottom = (h - t) / 2 - 1 + 'px'; };
    if (o) { fit();
      const pick = () => { o.classList.add('on'); chips().forEach((x) => x.classList.remove('on')); const go = document.querySelector('.paydrawer [data-pgo]'); if (go) go.textContent = 'Pay'; };
      o.addEventListener('focus', pick); o.addEventListener('pointerdown', pick); o.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); o.blur(); document.querySelector('.paydrawer [data-pgo]')?.click(); } });
      o.addEventListener('input', () => { if (/\n/.test(o.value)) o.value = o.value.replace(/\s*\n\s*/g, ' '); S.payHow = o.value.trim().replace(/\s+/g, ' ').toLowerCase() || 'cash'; pick(); fit(); });
      o.addEventListener('blur', () => { if (o.value.trim() || document.querySelector('[data-phow].on')) return; o.classList.remove('on'); S.payHow = 'cash'; chips().forEach((x) => x.classList.toggle('on', x.dataset.phow === 'cash')); }); } }
  // The drawer only says how and marks it paid; the amount is set from the $ circle on the row. Square can't be
  // paid at the door, so picking it puts the payout on the to send list instead.
  on('[data-pgo]', async () => {
    if (S.payOpen === 'all') {
      // A Square payout with no amount would go out as $0.00, so it needs its amount first. Cash or other can be $0.
      if (S.payHow === 'square' && S.money.payouts.concat(S.money.suggest).some((p) => /^(dj|artist)/i.test(p.role || '') && !p.paid_at && !p.amount_cents)) { const u = S.money.payouts.concat(S.money.suggest).find((p) => /^(dj|artist)/i.test(p.role || '') && !p.paid_at && !p.amount_cents); return nudge(document.querySelector(`[data-pamt="${u?.id}"]`), 'Set the amount first'); }
      const how = S.payHow || 'cash', at = new Date().toISOString(); S.payOpen = null;
      paySave('payout/' + S.eventId + '/djs', { pay: true, method: how, by: myName(), at }, () => artistsNow((p) => { p.method = how; if (how !== 'square') p.paid_at = at; }));
      return;
    }
    if (!S.payOpen) return; // a second press while the first one closes the drawer
    const pid = S.payOpen.split(':')[1];
    // A Square payout with no amount would go out as $0.00, so it needs its amount first.
    if (S.payHow === 'square' && !(S.money.payouts.find((p) => p.id === pid) || {}).amount_cents) return nudge(document.querySelector(`[data-pamt="${pid}"]`), 'Set the amount first');
    const how = S.payHow || 'cash', at = new Date().toISOString(); S.payOpen = null;
    paySave('payout/' + pid, { paid: true, method: how, sent: false, by: myName(), at }, () => { const p = S.money.payouts.find((x) => x.id === pid); if (!p) return; p.method = how; if (how !== 'square') p.paid_at = at; });
  });
  // Paid is easy to tap by accident: the first tap only asks (the button reads "unpay?" for a few seconds), the second undoes it.
  on('[data-punpay]', async (b) => {
    const pid = b.dataset.punpay;
    if (S.unpayAsk !== pid) { S.unpayAsk = pid; render(); const back = () => { if (S.unpayAsk !== pid) return; if (Date.now() - lastTouch < 700) return setTimeout(back, 700); S.unpayAsk = null; if (S.tab === 'money' && !document.querySelector('.veil')) render(); }; return setTimeout(back, 4000); }
    S.unpayAsk = null; paySave('payout/' + pid, { paid: false }, () => { const p = S.money.payouts.find((x) => x.id === pid); if (p) p.paid_at = p.method = null; });
  });
  on('[data-vamt]', (b) => { const x = S.money.suggest[+b.dataset.vamt]; if (x.open) return personPaySheet(/^(dj|artist)/i.test(x.role) ? 'Artists' : x.role); amountSheet('Amount to pay ' + x.name, null, (c, v, cleared, pc) => { if (cleared || !v.querySelector('#as').value.trim()) return; paySave('payout/' + S.eventId, { name: x.name, role: x.role, ...(pc != null ? { pct: pc } : { amount_cents: c }) }, () => { S.money.suggest = S.money.suggest.filter((y) => y !== x); S.money.payouts.push({ id: '', name: x.name, role: x.role, pct: pc ?? null, amount_cents: pc != null ? splitWorth(pc) : c, amount_set: 1, sort: 1e6 }); }); }, '', true); });
  on('#addPay', () => personPaySheet());
  // All artists: the $ sets one amount for each artist still to pay; Pay opens the same drawer as a row and pays them all.
  on('#setDjs', () => amountSheet('Amount for each artist', allAmt(S.money), (c, v, cleared, pc) => {
    if (!cleared && !v.querySelector('#as').value.trim()) return;
    paySave('payout/' + S.eventId + '/djs', cleared ? { clear: true } : pc != null ? { pct: pc } : { amount_cents: c }, () => artistsNow((p) => { p.pct = cleared ? null : pc ?? null; p.amount_cents = cleared ? 0 : pc != null ? splitWorth(pc) : c; p.amount_set = cleared ? 0 : 1; }));
  }, '', true));
  on('#payDjs', (b, e) => { e.stopPropagation(); tog('all'); });
  if (document.getElementById('wsig')) wireWaiver();
  // guest list
  const gq = document.getElementById('gq'); if (gq) gq.oninput = () => { S.guestQ = gq.value; }; // the bar only adds names; typing doesn't filter the lists
  // Guests, friends, crew: with a name typed the tap adds it there; with none it chooses where the next one goes. Held, it opens the full form.
  document.querySelectorAll('[data-qg]').forEach((b) => { let t = 0, held = false; b.onpointerdown = () => { held = false; t = setTimeout(() => { held = true; tap(); addGuestSheet(b.dataset.qg); }, 500); }; b.onpointerup = b.onpointerleave = b.onpointercancel = () => clearTimeout(t);
    b.onclick = () => { if (held) return held = false; tap(); S.addTo = b.dataset.qg; const f = addMarks(); if (S.guestQ.trim()) addName(); else f?.focus(); }; });
  on('#addPlus', () => { S.addPlus = !S.addPlus; addMarks()?.focus(); });
  on('[data-glv]', (b) => { S.glView = S.glView === b.dataset.glv ? null : b.dataset.glv; render(); });
  on('[data-ds]', () => doorSheet(quick));
  on('[data-sq]', () => sqSheet());
  on('[data-exp]', (b) => expSheet(b.dataset.exp));
  on('[data-rev]', (b) => { S.revOpen = S.revOpen === b.dataset.rev ? null : b.dataset.rev; render(); });
  on('[data-drow]', (b) => { S.barOpen = S.barOpen === b.dataset.drow ? null : b.dataset.drow; render(); });
  on('[data-viaf]', (b) => { S.viaF = b.dataset.viaf || ''; render(); });
  // Check ins show at once and can be tapped through quickly: a tap only repaints that one name (no redraw of the
  // page), the save follows, and the counts catch up a moment after the last tap. A save that fails puts it back and says why.
  const paintG = (g) => { document.querySelectorAll(`[data-gin="${g.id}"],[data-gundo="${g.id}"]`).forEach((el) => inkPut(el, g));
    document.querySelectorAll(`[data-gplus="${g.id}"]`).forEach((el) => el.classList.toggle('isin', plusLit(g).has(+el.dataset.pi))); };
  const paintB = (x) => document.querySelectorAll(`[data-bin="${x.id}"],[data-bout="${x.id}"]`).forEach((el) => inkPut(el, x));
  // The counts on the page move in the same moment as the name. quickRow remembers how each name stood at the last save that
  // went through: if the newest save of a name fails, the name, its line and the counts go back to that.
  const quick = async (row, paint, change, call, said, again) => {
    const k = quickRow[row.id] ||= { n: 0, was: { ...row, stroke: inkOf(row) } }; k.n++; change(); const now = { ...row, stroke: inkOf(row) };
    paint(row); tapCounts(); if (said) inOut(said); quickN++; quickGen++; clearTimeout(quickT);
    // Saves for the same name go out one after another, so a quick in then out lands in that order.
    const go = () => insist(call), turn = (quickQ[row.id] || Promise.resolve()).then(go, go); quickQ[row.id] = turn.catch(() => {});
    try { const j = await turn; if (j?.error) throw new Error(j.error); k.was = now; if (j?.already && /[^1] is in$/.test(said || '')) inOut(said.replace(/ is in$/, ' was already in')); }
    catch (e) { if (k.n === 1) { Object.assign(row, k.was); inkKeep(row.id, k.was.stroke); paint(row); tapCounts(); } toast(`${row.name || 'That one'} didn't save. ${e instanceof TypeError ? 'No connection.' : e.message}`, true); }
    if (!--k.n) delete quickRow[row.id];
    if (!--quickN) quickT = setTimeout(() => (again || loadGuests)(true)?.catch(() => {}), 1200);
  };
  const G = (id) => S.guests.find((x) => x.id === id), B = (id) => S.bookings.find((x) => x.id === id), nowIso = () => new Date().toISOString();
  // Check in buttons answer the moment the finger lifts instead of waiting for the browser's click, which it holds
  // back when two taps land close together (it is deciding whether that was a double tap). The click that follows is ignored.
  // A hold (half a second without moving) does hold() instead, when one is given, and the tap is skipped.
  // A finger that sets off sideways draws a line instead, when draw is given: ok says whether this row takes one, done gets the line.
  const fast = (sel, fn, hold, draw) => document.querySelectorAll(sel).forEach((el) => { let at = 0, x = 0, y = 0, down = false, may = false, timer = 0, pen = null;
    // The line is over. Only a finger that hardly moved counts as a tap; a line never undoes a check in.
    const lift = (keep, e) => { if (!pen) return; const p = pen; pen = null; at = Date.now(); const s = p.end(keep); if (!s) return; tap(); if (s === 'tap') fn(el, e); else draw.done(el, s); };
    el.onpointerdown = (e) => { lift(true, e); down = may = false; if (S.delMode || !e.isPrimary || e.button) return; down = true; may = !!draw; x = e.clientX; y = e.clientY; clearTimeout(timer);
      if (draw && e.pointerType === 'mouse') try { el.setPointerCapture(e.pointerId); } catch {}
      if (hold) timer = setTimeout(() => { if (!down) return; down = may = false; at = Date.now(); tap(); hold(el); }, 500); };
    // A mouse draws from the first few pixels. A finger has to set off more sideways than up or down, because up and down scrolls the list (the browser takes those over and cancels).
    el.onpointermove = (e) => { if (!e.isPrimary) return; const dx = e.clientX - x, dy = e.clientY - y;
      if (!pen && may && draw.ok(el) && (e.pointerType === 'mouse' ? Math.hypot(dx, dy) > 3 : Math.abs(dx) > 4 && Math.abs(dx) > Math.abs(dy) * (Math.abs(dx) > 9 ? 0.8 : 1.2))) { down = may = false; clearTimeout(timer); pen = inkPen(el, x, y); try { el.setPointerCapture(e.pointerId); } catch {} }
      if (pen) { lastTouch = Date.now(); pen.to(e.clientX, e.clientY); return; }
      if (down && Math.hypot(dx, dy) > 14) { down = false; clearTimeout(timer); } };
    el.onpointercancel = (e) => { down = may = false; clearTimeout(timer); lift(false, e); };
    // A finger starts out held by the words inside the row. When the row takes it over, the words losing it is not the line ending.
    el.onlostpointercapture = (e) => { if (pen && e.target === el) lift(true, e); };
    el.onpointerleave = () => { if (!pen) { down = false; clearTimeout(timer); } };
    el.onpointerup = (e) => { clearTimeout(timer); el.onpointermove(e); may = false; if (pen) { pen.to(e.clientX, e.clientY); return lift(true, e); } if (!down || Math.hypot(e.clientX - x, e.clientY - y) > 14) return; down = false; at = Date.now(); tap(); fn(el, e); };
    // Once a finger is drawing, the page doesn't scroll away under it.
    el.ontouchmove = (e) => { if (pen && e.cancelable) e.preventDefault(); };
    el.ondragstart = () => false;
    el.onclick = (e) => { if (S.delMode || Date.now() - at < 700) return; tap(); fn(el, e); }; });
  // Payouts: Lief swipes a row left for its delete circle; tapping it takes that person off tonight's payouts.
  if (canBook()) document.querySelectorAll('.row.pay[data-pdk]').forEach((row) => {
    let x0 = 0, y0 = 0;
    row.addEventListener('pointerdown', (e) => { x0 = e.clientX; y0 = e.clientY; });
    row.addEventListener('pointerup', (e) => { if (e.clientX - x0 < -60 && Math.abs(e.clientY - y0) < 40) { tap(); S.payOpen = null; S.payDel = row.dataset.pdk; render(); } });
  });
  on('[data-pdel]', async (b) => {
    const k = b.dataset.pdel; S.payDel = null;
    const body = k.startsWith('s:') ? { name: S.money.suggest[+k.slice(2)]?.name } : { id: k };
    if (k.startsWith('s:')) S.money.suggest = S.money.suggest.filter((_, i) => i !== +k.slice(2)); else S.money.payouts = S.money.payouts.filter((p) => p.id !== k);
    render();
    try { const j = await api('payout/' + S.eventId + '/hide', body); if (j.error) throw new Error(j.error); S.money = j; render(); } catch (e) { toast(e.message, true); loadTab(); }
  });
  on('[data-vopen]', (b) => { const x = S.money.suggest[+b.dataset.vopen]; personPaySheet(/^(dj|artist)/i.test(x.role) ? 'Artists' : x.role); });
  // Delete mode (Lief only): every name on that list shows a – circle. The first press turns it into Delete, and Delete takes the name off tonight's list.
  on('[data-gask]', (b) => { S.delAsk = b.dataset.gask; askAt = Date.now(); render(); });
  on('[data-gdel]', async (b) => {
    if (Date.now() - askAt < 450) return; // a double press on the – doesn't reach Delete
    const g = G(b.dataset.gdel); S.delAsk = null; if (!g) return render();
    S.guests = S.guests.filter((x) => x.id !== g.id); quickGen++; render();
    try { const j = await api('door/guestdel', { guest_id: g.id, occurrence_id: S.eventId }); if (j.error) throw new Error(j.error); quickGen++; toast(g.name + ' is off the list'); } catch (e) { toast(e.message, true); listHad = null; loadGuests(true).catch(() => {}); }
  });
  // Plus ones for tonight: hold a name to give them one more, hold a +1 circle to take one away.
  const setPlus = (g, n) => { if (g.sparkle_id && n < (g.plus || 0) && !canBook()) return toast('Only Lief can take sparkle tickets away'); g.plus = Math.max(0, Math.min(10, n)); g.plus_in = Math.min(g.plus_in || 0, g.plus); delete plusMask[g.id]; render();
    quickGen++; api('door/guestplus', { guest_id: g.id, plus: g.plus }).then((j) => { quickGen++; if (j?.error) { toast(j.error, true); listHad = null; loadGuests(true).catch(() => {}); } }, (e) => { toast(e.message, true); listHad = null; loadGuests(true).catch(() => {}); }); };
  // The line goes along with the check in. A server that doesn't know about lines yet just leaves it out.
  const mark = (x, s) => { x.stroke = s; inkKeep(x.id, s); };
  // Another line over someone who is already in only adds to the drawing. It is sent along only where the server keeps lines,
  // after anything still on its way for that name, and the list isn't loaded again until it has landed.
  const over = (x, s, paint, path, body, again) => { mark(x, s); paint(x); if (!S.inkSync) return;
    const send = () => api(path, { ...body, stroke: x.stroke }); quickN++; quickGen++; clearTimeout(quickT);
    quickQ[x.id] = (quickQ[x.id] || Promise.resolve()).then(send, send).catch(() => {}).then(() => { if (!--quickN) quickT = setTimeout(() => (again || loadGuests)(true)?.catch(() => {}), 1200); }); };
  const guestIn = (g, s) => {
    // Someone on the do not admit list: the first tap only says so, a second one lets them in.
    if (g.flagged && !(Date.now() - (flagSaid[g.id] || 0) < 8000)) { flagSaid[g.id] = Date.now(); return toast(`Do not admit ${g.name}: ${g.flagged.note}. Tap again to let them in anyway.`, true); }
    quick(g, paintG, () => { g.checked_in_at = nowIso(); mark(g, s); }, (ms) => api('door/guestin', { guest_id: g.id, plus_in: g.plus_in || 0, ...(s ? { stroke: s } : {}) }, 0, ms), `${first(g.name)} is in`);
  };
  // The name is one switch: in if they were out, out if they were in (the row isn't redrawn between taps, so it reads the list, not the button).
  fast('[data-gin],[data-gundo]', (b) => {
    const g = G(b.dataset.gin || b.dataset.gundo); if (!g) return;
    if (g.checked_in_at) return quick(g, paintG, () => { g.checked_in_at = null; mark(g, ''); }, (ms) => api('door/guestin', { guest_id: g.id, undo: true }, 0, ms), `${first(g.name)} is out`);
    guestIn(g, inkTap(b));
  }, (b) => { const g = G(b.dataset.gin || b.dataset.gundo); if (g) setPlus(g, (g.plus || 0) + 1); },
  // Draw a line across a name to check them in with it, or to add to the line of someone who is in.
  { ok: (b) => { const g = G(b.dataset.gin || b.dataset.gundo); return !!g; }, done: (b, s) => { const g = G(b.dataset.gin || b.dataset.gundo); if (g) (g.checked_in_at ? over(g, s, paintG, 'door/guestin', { guest_id: g.id, plus_in: g.plus_in || 0 }) : guestIn(g, s)); } });
  fast('[data-bin],[data-bout]', (b) => { const x = B(b.dataset.bin || b.dataset.bout); if (!x) return; const out = !!x.checked_in_at;
    const s = out || b.matches('.plusbtn') ? '' : inkTap(b); // a +1 circle just lights up, no line
    quick(x, paintB, () => { x.checked_in_at = out ? null : nowIso(); mark(x, s); }, (ms) => api(out ? 'door/checkout' : 'door/checkin', { booking_id: x.id, ...(s ? { stroke: s } : {}) }, 0, ms), `${first(x.name)}${x.with ? "'s +1" : ''} is ${out ? 'out' : 'in'}`); }, null,
  { ok: (b) => !b.matches('.plusbtn') && !!B(b.dataset.bin || b.dataset.bout), done: (b, s) => { const x = B(b.dataset.bin || b.dataset.bout); if (x?.checked_in_at) over(x, s, paintB, 'door/checkin', { booking_id: x.id }); else if (x) quick(x, paintB, () => { x.checked_in_at = nowIso(); mark(x, s); }, (ms) => api('door/checkin', { booking_id: x.id, stroke: s }, 0, ms), `${first(x.name)} is in`); } });
  const paintC = (x) => document.querySelectorAll(`[data-cib="${x.id}"]`).forEach((el) => inkPut(el, x));
  const cib = (b, s) => { const x = (S.ci.bookings || []).find((y) => y.id === b.dataset.cib); if (!x) return; const out = !!x.checked_in_at; if (out) s = ''; else s ||= inkTap(b);
    quick(x, paintC, () => { x.checked_in_at = out ? null : nowIso(); mark(x, s); }, (ms) => api(out ? 'door/checkout' : 'door/checkin', { booking_id: x.id, ...(s ? { stroke: s } : {}) }, 0, ms), `${first(x.name)} is ${out ? 'out' : 'in'}`, ciLoad); };
  fast('[data-cib]', (b) => cib(b, ''), null, { ok: () => true, done: (b, s) => { const x = (S.ci.bookings || []).find((y) => y.id === b.dataset.cib); if (x?.checked_in_at) over(x, s, (y) => inkPut(b, y), 'door/checkin', { booking_id: x.id }, ciLoad); else cib(b, s); } });
  // A +1 circle flips only itself. What is saved is how many are lit.
  fast('[data-gplus]', (b) => { const g = G(b.dataset.gplus); if (!g) return; const lit = new Set(plusLit(g)), i = +b.dataset.pi;
    if (lit.has(i)) lit.delete(i); else lit.add(i);
    const n = lit.size; quick(g, paintG, () => { plusMask[g.id] = lit; g.plus_in = n; }, (ms) => api('door/guestin', { guest_id: g.id, plus_in: n, plus_only: true }, 0, ms), `${first(g.name)}'s +1 is ${lit.has(i) ? 'in' : 'out'}`); },
  (b) => { const g = G(b.dataset.gplus); if (!g) return; if (g.grp !== 'guests' && g.grp !== 'tickets' && !canBook()) return toast('Only Lief can take a plus one off friends or crew'); setPlus(g, (g.plus || 0) - 1); });
  // settings
  on('#allowLoc', allowLoc);
  on('#findReader', () => { if (NATIVE) return autoConnect(true); simOff = false; render(); toast('Reader connected'); });
  on('#simReader', () => autoConnect(true, true));
  // Lets go of the reader so another tablet can have it. This one forgets it too, or it would grab the reader back by itself; Find reader
  // (or Connect on the charge screen) brings it back. It asks the reader library even when none shows, in case one is still held.
  on('#dropReader', async () => {
    if (!NATIVE) { if (simOff) return toast('No reader is connected'); simOff = true; render(); return toast('Reader disconnected'); }
    const had = S.reader; await saveP('lastReader', '');
    try { await StripeTerminal.disconnectReader(); } catch (e) { if (had) return toast(e.message || 'The reader did not let go. Try again.', true); }
    S.reader = null; render(); toast(had ? 'Reader disconnected' : 'No reader is connected');
  });
  on('#lockNow', lock);
  on('#tourBtn', () => { if (S.tourNew) { S.tourNew = false; savePrefs(); } tourGo(S.tab === 'gear' ? -1 : 0); }); // from Settings they pick the pages
  // The test register's data: the first tap asks, the second does it. Cleared stays cleared, on every device, until it is restored.
  if (TEST) on('[data-tdata]', async (b) => {
    const k = b.dataset.tdata; if (testBusy) return;
    if (S.testAsk !== k) { S.testAsk = k; return render(); }
    S.testAsk = null; testBusy = true; toast(k === 'clear' ? 'Clearing…' : 'Starting over…'); render();
    try {
      await api('test/data', { restore: k === 'restore' });
      S.guests = []; S.bookings = []; S.tixCash = 0; S.show = S.money = S.sales = S.customer = S.discount = null; S.cart = []; seen = new Set(); listHad = null; practiced.clear(); handPicked = true; INK = {}; try { localStorage.removeItem(PK('ink')); } catch {}
      await saveP('even:' + S.eventId, '');
      await loadCatalog(); if (k === 'restore') { await practiceNight(S.eventId); toast('The practice night is back'); } else toast('Everything is cleared');
      loadTab();
    } catch (e) { toast(e.message, true); } finally { testBusy = false; }
  });
  if (TEST) on('#seeOut', () => { testOut = Date.now() + 15 * 60000; cover(); });
  // Add role (Lief only): a box opens under the roles; the new role goes on the line up for every show.
  on('#roleAdd', (b, e) => { e.stopPropagation(); S.roleAdd = !S.roleAdd; render(); if (S.roleAdd) document.getElementById('roleNew')?.focus(); });
  const addRoleNow = async () => {
    const v = document.getElementById('roleNew')?.value.trim(); if (!v) return toast('Type a role', true);
    const name = v[0].toUpperCase() + v.slice(1);
    try { S.info = await api('roles', { role: name }); S.roleAdd = false; render(); toast(name + ' is on the roles'); } catch (err) { toast(err.message, true); }
  };
  on('#roleSave', (b, e) => { e.stopPropagation(); addRoleNow(); });
  { const rn = document.getElementById('roleNew'); if (rn) rn.onkeydown = (e) => { if (e.key === 'Enter') addRoleNow(); }; }
  // Roles (Lief only): tap a role and it asks "remove?"; tap again to take it off the line up's crew list.
  on('[data-rmrole]', async (b, e) => {
    e.stopPropagation(); const r = b.dataset.rmrole;
    if (S.roleAsk !== r) { S.roleAsk = r; return render(); }
    S.roleAsk = null; const was = S.info?.roles_hidden || []; S.info = { ...S.info, roles_hidden: [...was, r] }; render();
    try { S.info = await api('roles', { role: r, remove: true }); render(); toast(r + ' is off the roles'); } catch (err) { S.info = { ...S.info, roles_hidden: was }; render(); toast(err.message, true); }
  });
  // How long the tablet can sit in the background before it asks for a PIN again. One setting for every tablet; anyone changes it with their own PIN.
  on('[data-ls]', async (b) => {
    const pin = await askPin('Your PIN'); if (pin == null) return;
    try { S.lockSecs = (await api('pin/lock', { secs: Number(b.dataset.ls), pin })).lock_secs; toast('Saved'); render(); } catch (e) { toast(e.message, true); }
  });
}

function sheet(html, bind) {
  const v = document.createElement('div'); v.className = 'veil'; v.innerHTML = `<div class="sheet">${html}</div>`;
  v.onclick = (e) => { if (e.target === v) v.remove(); };
  document.body.appendChild(v); bind?.(v, () => v.remove()); return v;
}

function addItem(pid) {
  const it = S.catalog.items.find((i) => i.product_id === pid);
  if (!it) return;
  const push = (unit) => {
    const k = lineKey(it, it.max_cents ? unit : null);
    const ex = S.cart.find((l) => l.key === k);
    if (ex) ex.qty++; else S.cart.push({ key: k, product_id: it.product_id, name: it.max_cents ? `${it.name.replace((it.event || '') + ' · ', '')} (${money(unit)})` : it.name.replace((it.event || '') + ' · ', ''), event: it.event, unit, qty: 1, taxable: it.taxable, price_cents: it.max_cents ? unit : null, needs_person: it.needs_person });
    render();

  };
  if (it.flyer || it.category === 'tickets') { if (S.flyerFor === it.product_id && it.occurrence_id === S.eventId) return; S.flyerFor = it.product_id; S.flyerQty = 1; S.flyerAmt = null; S.flyerCustom = false; if (it.occurrence_id && it.occurrence_id !== S.eventId) return pickEvent(it.occurrence_id, true); return render(); }
  if (!it.max_cents) return push(it.price_cents);
  sheet(`<h2>${esc(it.event || it.name)}</h2><p style="color:var(--muted);margin:0">Sliding scale, ${money(it.price_cents)} to ${money(it.max_cents)} before tax</p>
    <label>Amount</label><input id="amt" data-num="decimal" inputmode="none" value="${(it.price_cents / 100).toFixed(2)}">
    <div class="keys" style="grid-template-columns:repeat(4,1fr)">${[it.price_cents, Math.round((it.price_cents + it.max_cents) / 200) * 100, it.max_cents].map((c) => `<button data-q="${c}">${money(c)}</button>`).join('')}</div>
    <div class="acts"><button class="btn o" data-x>Cancel</button><button class="btn main" data-ok>Add</button></div>`, (v, close) => {
    v.querySelectorAll('[data-q]').forEach((b) => b.onclick = () => (v.querySelector('#amt').value = (b.dataset.q / 100).toFixed(2)));
    v.querySelector('[data-x]').onclick = close;
    v.querySelector('[data-ok]').onclick = () => {
      const c = Math.round(parseFloat(v.querySelector('#amt').value) * 100);
      if (!(c >= it.price_cents && c <= it.max_cents)) return toast(`Pick between ${money(it.price_cents)} and ${money(it.max_cents)}`, true);
      close(); push(c);
    };
  });
}

// Tickets for a show open the show's flyer in a panel beside the tiles (no popup), big,
// so staff and the person at the door can see exactly what they're buying.
// Tickets look like the Line up: the night's flyer on the left (tap it to pick another night), the sale beside it.
function ticketStage(items) {
  // Every upcoming show down the left to tap between; Past shows under them. The picked show's sale sits beside.
  const pastEv = (S.catalog?.events || []).find((e) => e.id === S.eventId && e.past);
  const cur = pastEv ? null : selTicket(items);
  const left = `<div class="grid narrow tcol">${items.filter((it) => !cur || it.product_id !== cur.product_id).map(tile).join('')}${S.catalog?.past?.length ? `<button id="pastBtn2" class="btn o pastbtn2${pastEv ? ' on' : ''}">Past shows</button>` : ''}</div>`;
  // A past show: its flyer, name and date on the left, its ticket sales to the right.
  if (pastEv) return `<div class="stage">${left}<section class="fpanel noflyer pastp"><div class="flycol">${pastEv.flyer ? `<img class="pastfly" src="${esc(pastEv.flyer)}" alt="">` : ''}<h2>Ticket sales for ${esc(pastEv.title)} is over</h2><p class="fwhen">${esc(when(pastEv.starts_at, { month: 'long', day: 'numeric', year: 'numeric' }))}</p></div>${ticketTotals()}</section></div>`;
  return `<div class="stage">${left}${flyerPanel(items)}</div>`;
}
// The picked show: its flyer moves into the panel, and the other flyers stay on the left to swap in.
function selTicket(items) { return items.find((i) => i.product_id === S.flyerFor && i.occurrence_id === S.eventId) || items.find((i) => i.occurrence_id === S.eventId) || items.find((i) => i.product_id === S.flyerFor) || items[0]; }
function flyerPanel(items) {
  // The poster always fills the space beside the ticket tiles: the tapped show, else tonight's.
  const shown = items;
  const it = shown.find((i) => i.product_id === S.flyerFor && i.occurrence_id === S.eventId) || shown.find((i) => i.occurrence_id === S.eventId) || shown.find((i) => i.product_id === S.flyerFor) || shown[0];
  if (!it) return '';
  S.flyerFor = it.product_id;
  // Only slide the flyer in when the show changes, not on every tap of + or −.
  setTimeout(() => { S.lastFly = it.product_id; }, 0);
  const slide = it.max_cents && it.max_cents > it.price_cents;
  // The date and price per ticket sit under the flyer.
  const whenLine = `<p class="fwhen">${esc(when(it.starts_at, { month: 'long', day: 'numeric' }))} · ${slide ? `${short(it.price_cents)}-${String(short(it.max_cents)).slice(1)}` : short(it.price_cents)}/each</p>`;
  return `<section class="fpanel">
    ${it.flyer ? `<div class="flycol"><img class="bigflyer${S.lastFly !== it.product_id ? ' swapin' : ''}" src="${esc(it.flyer)}" alt="">${whenLine}</div>` : ''}<h2>${esc(it.event || it.name)}</h2>
    ${it.flyer ? '' : whenLine}
    ${slide ? `<div class="slidebox"><p class="slidelbl">slide the price</p><div class="sliderow"><div class="slidecol"><input type="range" id="famt" class="slider" min="${it.price_cents / 100}" max="${it.max_cents / 100}" step="1" value="${(S.flyerAmt ?? it.price_cents) / 100}"><div class="slideends"><span>${money(it.price_cents)}</span><span>${money(it.max_cents)}</span></div></div><div class="fcust"><button class="btn o${S.flyerCustom ? ' on' : ''}" id="famtCustom" aria-label="Type an amount">${S.flyerCustom ? `<small>${money(S.flyerAmt)}</small>` : '$'}</button><span>custom</span></div></div></div>` : ''}
    <div class="frow"><div class="stepper big"><button id="fMinus">−</button><b>${S.cart.filter((l) => l.product_id === it.product_id).reduce((a, l) => a + l.qty, 0)}</b><button id="fPlus">+</button></div><span class="fhint">tickets</span></div>
    ${slide ? '' : `<div class="pextras"><h3>Discount</h3>${saleExtras(true)}</div>`}</section>`;
}
// Sliding scale: moving the price changes the tickets for that show already in the sale (all at the new price).
function repriceSliding(pid, c) {
  const it = S.catalog?.items.find((i) => i.product_id === pid);
  const lines = S.cart.filter((l) => l.product_id === pid && l.price_cents != null);
  if (!it || !c || !lines.length) return false;
  const qty = lines.reduce((a, l) => a + l.qty, 0), first = lines[0];
  S.cart = S.cart.filter((l) => !lines.includes(l));
  S.cart.push({ ...first, key: lineKey(it, c), name: `${it.name.replace((it.event || '') + ' · ', '')} (${money(c)})`, unit: c, price_cents: c, qty });
  return true;
}
function addFromPanel() {
  const it = S.catalog.items.find((i) => i.product_id === S.flyerFor);
  if (!it) return;
  let c = it.price_cents;
  if (it.max_cents && it.max_cents > it.price_cents) {
    c = S.flyerCustom ? S.flyerAmt : Math.round(parseFloat(document.getElementById('famt').value) * 100);
    if (!S.flyerCustom && !(c >= it.price_cents && c <= it.max_cents)) return toast(`Pick between ${money(it.price_cents)} and ${money(it.max_cents)}`, true);
  }
  const k = lineKey(it, it.max_cents ? c : null), ex = S.cart.find((l) => l.key === k);
  if (ex) ex.qty += S.flyerQty;
  else S.cart.push({ key: k, product_id: it.product_id, name: it.max_cents ? `${it.name.replace((it.event || '') + ' · ', '')} (${money(c)})` : it.name.replace((it.event || '') + ' · ', ''), event: it.event, unit: c, qty: S.flyerQty, taxable: it.taxable, price_cents: it.max_cents ? c : null, custom: !!(it.max_cents && S.flyerCustom) });
  S.flyerQty = 1; render();
}

function discChips() {
  const list = S.catalog?.discounts || [], cur = S.discount?.id;
  return list.map((d) => `<button class="chip${cur === d.id ? ' on' : ''}" data-dchip="${esc(d.id)}">${esc(d.name)}<i>${discLabel(d)}</i></button>`).join('')
    + `<button class="chip${cur === 'custom' ? ' on' : ''}" data-dchip="custom">Set${cur === 'custom' ? `<i>${discLabel(S.discount)}</i>` : ''}</button>`;
}
function pickDiscount(id) {
  if (S.discount?.id === id) { S.discount = null; return render(); }
  if (id === 'custom') return customDiscount();
  S.discount = (S.catalog?.discounts || []).find((d) => d.id === id) || null; render();
}
function customDiscount(after) {
  let type = S.discount?.id === 'custom' ? S.discount.type : 'pct';
  sheet(`<h2>Custom discount</h2>
    <div class="cats" style="padding:0;margin-bottom:calc(10px*var(--tz,1))"><button data-t="pct">% off</button><button data-t="off">$ off</button></div>
    <input id="cdv" data-num="decimal" inputmode="none" placeholder="Amount" style="width:100%;font-size:calc(20px*var(--tz,1));padding:calc(12px*var(--tz,1));border:1px solid var(--line);border-radius:0;background:var(--panel);color:var(--ink)">
    <div class="acts"><button class="btn o" data-x>Cancel</button><button class="btn main" data-ok>Apply</button></div>`, (v, close) => {
    const mark = () => v.querySelectorAll('[data-t]').forEach((b) => b.classList.toggle('on', b.dataset.t === type));
    v.querySelectorAll('[data-t]').forEach((b) => b.onclick = () => { type = b.dataset.t; mark(); }); mark();
    v.querySelector('[data-x]').onclick = close;
    v.querySelector('[data-ok]').onclick = () => {
      const n = parseFloat(v.querySelector('#cdv').value);
      if (!(n > 0) || (type === 'pct' && n > 100)) return toast(type === 'pct' ? 'Pick 1 to 100' : 'Pick an amount', true);
      S.discount = { id: 'custom', name: 'Discount', type, value: type === 'pct' ? n : Math.round(n * 100) };
      close(); after?.(); render();
    };
    setTimeout(() => v.querySelector('#cdv').focus(), 50);
  });
}

function wireWaiver() {
  const c = document.getElementById('wsig'), r = c.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  c.width = r.width * dpr; c.height = r.height * dpr;
  const g = c.getContext('2d'); g.scale(dpr, dpr); g.lineWidth = 2.6; g.lineCap = g.lineJoin = 'round'; g.strokeStyle = '#111';
  let down = false, marks = 0;
  const pt = (e) => { const b = c.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
  c.onpointerdown = (e) => { down = true; c.setPointerCapture(e.pointerId); const [x, y] = pt(e); g.beginPath(); g.moveTo(x, y); };
  c.onpointermove = (e) => { if (!down) return; const [x, y] = pt(e); g.lineTo(x, y); g.stroke(); marks++; };
  c.onpointerup = c.onpointercancel = () => (down = false);
  document.getElementById('wclear').onclick = () => { g.clearRect(0, 0, c.width, c.height); marks = 0; };
  document.getElementById('wsign').onclick = async (e) => {
    const val = (k) => document.getElementById(k).value.trim();
    if (!val('wn')) return toast('Add your full name', true);
    if (!document.getElementById('wa').checked) return toast('Tick the box to agree', true);
    if (marks < 8) return toast('Sign in the box', true);
    e.target.disabled = true;
    try {
      // Shrink the signature before sending: a white background PNG about 600 px wide.
      const out = document.createElement('canvas'); out.width = 600; out.height = Math.round(600 * c.height / c.width);
      const o = out.getContext('2d'); o.fillStyle = '#fff'; o.fillRect(0, 0, out.width, out.height); o.drawImage(c, 0, 0, out.width, out.height);
      const j = await api('waiver', { name: val('wn'), phone: val('wp'), email: val('we'), agree: true, signature: out.toDataURL('image/png'), occurrence_id: S.eventId });
      render();
      sheet(`<div class="ok-mark">✓</div><h2 style="text-align:center">Thanks, ${esc(j.name.split(' ')[0])}</h2><p style="text-align:center;color:var(--muted)">Your waiver is signed.${j.count ? ` ${j.count} signed for this night.` : ''}</p><div class="acts"><button class="btn main" data-x>Done</button></div>`, (v, close) => (v.querySelector('[data-x]').onclick = close));
    } catch (err) { e.target.disabled = false; toast(err.message, true); }
  };
}

const dollars = (v) => Math.round(parseFloat(String(v).replace(/[$,\s]/g, '')) * 100);
const myName = () => S.flyerBy || '';
// A person's name wears the look they saved for themselves: that look's background and its text color.
const lookOf = (nm) => { const t = THEMES.find((x) => x[0] === (S.info?.looks || {})[String(nm).toLowerCase()]); return t ? ` style="--pb:${t[4]};--pc:${t[5]}"` : ''; };
// Only Lief (or whoever signed in with the master PIN) adds artists to a line up.
const canBook = () => !!S.master || /^lief\b/i.test(myName());

// split: payout amounts also get a Clear.
function amountSheet(title, cents, save, extra = '', split = false) {
  sheet(`<div class="ashead"><h2>${esc(title)}</h2></div><input id="as" data-num="decimal" inputmode="none" placeholder="0.00" value="${cents == null ? '' : (cents / 100).toFixed(2)}" style="width:100%;font-size:calc(28px*var(--tz,1));padding:calc(12px*var(--tz,1));border:1px solid var(--line);border-radius:0">${extra}
    <div class="acts">${split ? '<button class="btn o redclear" data-clr>Clear</button>' : ''}<button class="btn o" data-x>Cancel</button><button class="btn main" data-ok>Set</button></div>`, (v, close) => {
    v.querySelector('[data-x]').onclick = close; const i = v.querySelector('#as'); setTimeout(() => i.focus(), 50);
    // Clear (payouts): closes the box and puts the amount back to the bare $ circle.
    const clr = v.querySelector('[data-clr]'); if (clr) clr.onclick = async () => { tap(); try { await save(0, v, true); close(); } catch (e) { toast(e.message, true); } };
    v.querySelector('[data-ok]').onclick = async () => {
      const c = i.value.trim() ? dollars(i.value) : 0; const b = v.querySelector('[data-ok]'); if (!(c >= 0)) return toast('Type an amount', true); b.disabled = true; try { await save(c, v); close(); } catch (e) { b.disabled = false; toast(e.message, true); }
    };
  });
}
// Ticked, cash added to the drawer counts as cash ticket sales.
const tixBox = (on) => `<label class="tixbox"><input type="checkbox"${on ? ' checked' : ''}>Ticket sales</label>`;
// Cash taken out is an expense, one record that the drawer and the expenses both read. Only cash moved to the safe is not.
function drawerSheet(kind) {
  if (kind === 'out') return expSheet('', 1);
  const t = { start: 'Starting cash in the drawer', in: 'Cash added to the drawer', count: 'Count the drawer: how much is in it now?' }[kind];
  const key = saleKey(); // one sheet is one entry, however often Set is pressed
  amountSheet(t, kind === 'start' ? S.money?.drawer.start || null : null, async (c, v) => {
    if (!v.querySelector('#as').value.trim()) throw new Error('Type an amount');
    S.money = await api('drawer/' + S.eventId, { kind, cents: c, note: v.querySelector('#an')?.value || '', ...(v.querySelector('.tixbox input')?.checked ? { tix: true } : {}), by: myName(), key }).catch((e) => { if (!e.status) setTimeout(() => { if (S.tab === 'money') loadTab(); }, 4000); throw e.status ? e : new Error('No answer, so it may have saved already. Press Set again, it only counts once.'); }); render();
    if (kind === 'count') { const d = S.money.drawer, diff = c - d.expected; toast(diff === 0 ? 'Drawer matches ✓' : `${diff > 0 ? 'Over' : 'Short'} by ${money(Math.abs(diff))}`, diff !== 0); }
  }, kind === 'in' ? '<label style="display:block;margin-top:calc(10px*var(--tz,1));font-size:calc(13px*var(--tz,1));font-weight:600">What for?</label><input id="an" style="width:100%;padding:calc(12px*var(--tz,1));border:1px solid var(--line);border-radius:0;font-size:calc(16px*var(--tz,1))">' + tixBox() : '');
}
// What a payout method is called on screen. 'square' is one to send later through Square Bill Pay. The app never sends it.
// How a payout was paid, in the words on its row: paid in cash, by square, or in whatever was typed in the blank.
const paidIn = (m) => (m === 'square' ? 'paid by square' : 'paid in ' + (m || 'cash'));
const payName = (m) => (m === 'square' ? 'Square' : m[0].toUpperCase() + m.slice(1));
// Ticket money for the show at the top: where a percentage split starts from.
function ticketCents() {
  return [...(S.guests || []).filter((x) => x.grp === 'tickets'), ...(S.bookings || [])].reduce((a, x) => a + (x.amount_cents || 0), 0);
}
function payDrawer() {
  const how = S.payHow || 'cash', methods = S.money?.methods || ['cash', 'square', 'other'];
  return `<div class="paydrawer"><div class="pdhow">${methods.filter((m) => m !== 'other').map((m) => `<button class="pchip${m === how ? ' on' : ''}" data-phow="${m}">${payName(m)}</button>`).join('')}<textarea class="pchip pother${methods.includes(how) ? '' : ' on'}" rows="1" maxlength="40" placeholder="Other" aria-label="Other" autocomplete="off" enterkeyhint="done">${methods.includes(how) ? '' : esc(how)}</textarea></div>
    <div class="pdacts"><button class="btn main sm" data-pgo>${how === 'square' ? 'Square' : 'Pay'}</button></div></div>`;
}
// Who to pay: pick the role, then a name. DJs come from tonight's lineup (from the flyer),
// everyone else from the staff list. Anyone else can be typed in.
// DJs are called artists everywhere in the app.
const roleName = (r) => (/^dj$/i.test(r) ? 'Artist' : /^djs$/i.test(r) ? 'Artists' : r);
const PAY_ROLES = ['Artists', 'Producer', 'Door', 'Security', 'Promotion'];
async function personPaySheet(preRole) {
  if (!S.show || S.show.occ !== S.eventId) { try { S.show = { ...(await api('show/' + S.eventId)), occ: S.eventId }; } catch {} }
  if (!S.info) { try { S.info = await api('info'); } catch {} }
  let role = preRole || 'Artists', name = '';
  const namesFor = (r) => peopleFor(r);
  const inp = 'width:100%;padding:calc(12px*var(--tz,1));border:1px solid var(--line);border-radius:0;font-size:calc(16px*var(--tz,1))';
  sheet(`<h2>Who and why</h2><label>Who</label><div class="prow" id="nRow"></div>
    <input id="pn" placeholder="Someone else" style="${inp};margin-top:calc(8px*var(--tz,1))">
    <label>Role</label><div class="prow"><span id="rRow" style="display:contents"></span><input id="newRole" class="chip big newrole" maxlength="16" placeholder="new role" autocomplete="off"></div>
    <div class="acts"><button class="btn o" data-x>Cancel</button><button class="btn main" data-ok>Add</button></div>`, (v, close) => {
    const draw = () => {
      v.querySelector('#rRow').innerHTML = PAY_ROLES.map((r) => `<button class="chip big${r === role ? ' on' : ''}" data-r="${esc(r)}">${esc(r)}</button>`).join('');
      const ns = namesFor(role);
      v.querySelector('#nRow').innerHTML = ns.map((n) => `<button class="chip big${n === name ? ' on' : ''}" data-n="${esc(n)}"${lw(firstOf(n))}>${esc(firstOf(n))}</button>`).join('') || `<span style="color:var(--muted)">${role === 'Artists' ? 'No lineup for this night yet.' : 'No staff list yet.'}</span>`;
      v.querySelectorAll('[data-r]').forEach((b) => b.onclick = () => { role = b.dataset.r; name = ''; const nr = v.querySelector('#newRole'); nr.value = ''; nr.classList.remove('on'); draw(); });
      v.querySelectorAll('[data-n]').forEach((b) => b.onclick = () => { name = b.dataset.n; v.querySelector('#pn').value = ''; draw(); });
    };
    draw();
    // New role: the last circle takes a typed role (16 letters at most) and lights up while it has one.
    const nr = v.querySelector('#newRole');
    nr.oninput = () => { nr.style.width = Math.max(62, 24 + nr.value.length * 8) * TZ + 'px'; const t = nr.value.trim(); nr.classList.toggle('on', !!t); role = t || preRole || 'Artists'; name = ''; draw(); if (t) v.querySelectorAll('#rRow .chip.on').forEach((b) => b.classList.remove('on')); };
    v.querySelector('#pn').oninput = () => { if (v.querySelector('#pn').value) { name = ''; v.querySelectorAll('#nRow .chip.on').forEach((b) => b.classList.remove('on')); } };
    v.querySelector('[data-x]').onclick = close;
    // Add: puts them on the payout list with no amount yet. Their $ circle on the row sets it, and pay marks it paid.
    v.querySelector('[data-ok]').onclick = async () => {
      const who = v.querySelector('#pn').value.trim() || name;
      if (!who) return toast('Pick or type a name', true);
      const b = v.querySelector('[data-ok]'); b.disabled = true;
      try { S.money = await api('payout/' + S.eventId, { name: who, role: role === 'Artists' ? 'Artist' : role }); close(); render(); }
      catch (e) { b.disabled = false; toast(e.message, true); }
    };
  });
}

// A pack needs a person before paying, so the tokens have a wallet. Asked at checkout, then pay goes on.
function needPerson(then) {
  if (!S.cart.some((l) => l.needs_person) || S.customer) return then();
  customerSheet('Who are these tokens for? New people need a name, phone and email so their tokens are tracked.', then, true);
}
function customerSheet(note, then, strict) {
  sheet(`<h2>Customer</h2>${note ? `<p style="color:var(--muted);margin:0">${esc(note)}</p>` : ''}
    <label>Search people</label><input id="cq" placeholder="Name, phone or email" autocomplete="off"><div id="cres"></div>
    <div class="grp" style="margin-top:calc(14px*var(--tz,1))">Or add someone new</div>
    <label>Name</label><input id="cn"><label>Phone</label><input id="cp" data-num="tel" inputmode="none"><label>Email</label><input id="ce" inputmode="email">
    <button class="chip" id="ck" style="margin-top:calc(12px*var(--tz,1))">in the know</button>
    <div class="acts"><button class="btn o" data-x>Cancel</button><button class="btn main" data-ok>Use</button></div>`, (v, close) => {
    let t; const q = v.querySelector('#cq');
    q.oninput = () => { clearTimeout(t); t = setTimeout(async () => {
      if (q.value.trim().length < 2) return (v.querySelector('#cres').innerHTML = '');
      const j = await api('door/search', { q: q.value }).catch(() => ({ results: [] }));
      v.querySelector('#cres').innerHTML = j.results.map((c) => `<div class="row"><div class="n"><b>${esc(c.name || '(no name)')}</b><small>${esc(c.phone || c.email || '')} · ${c.balance} tokens</small>${c.flagged ? '<span class="tag bad">do not admit</span>' : ''}</div><button class="btn" data-pick="${c.id}">Pick</button></div>`).join('');
      v.querySelectorAll('[data-pick]').forEach((b) => b.onclick = () => { S.customer = j.results.find((c) => c.id === b.dataset.pick); close(); render(); then?.(); });
    }, 250); };
    v.querySelector('[data-x]').onclick = close;
    v.querySelector('#ck').onclick = (e) => e.currentTarget.classList.toggle('on');
    v.querySelector('[data-ok]').onclick = () => {
      const c = { name: v.querySelector('#cn').value.trim(), phone: v.querySelector('#cp').value.trim(), email: v.querySelector('#ce').value.trim(), news: v.querySelector('#ck').classList.contains('on') };
      if (strict && (!c.name || c.phone.replace(/\D/g, '').length < 10 || !/^\S+@\S+\.\S+$/.test(c.email))) return nudge(!c.name ? v.querySelector('#cn') : c.phone.replace(/\D/g, '').length < 10 ? v.querySelector('#cp') : v.querySelector('#ce'), 'Add their name, a 10 digit phone and an email');
      if (!c.name && !c.phone && !c.email) return toast('Add a name, phone or email', true);
      S.customer = c; close(); render(); then?.();
    };
  });
}

function orderBody(method) {
  return { method, ctx: saleScope() || undefined, discount_id: S.discount && S.discount.id !== 'custom' ? S.discount.id : null, custom_discount: S.discount?.id === 'custom' ? { type: S.discount.type, value: S.discount.value } : null, lines: S.cart.map((l) => ({ product_id: l.product_id, qty: l.qty, price_cents: l.price_cents, custom: l.custom || undefined })),
    ...(S.customer?.id ? { customer_id: S.customer.id } : S.customer ? { customer: S.customer } : {}) };
}

function done(total, method) {
  S.cart = []; S.customer = null; S.discount = null; S.cartOpen = false; render();
  if (method === 'cash') sheet(`<div class="ok-mark">✓</div><h2 style="text-align:center">Cash sale done</h2><div class="big-total">${money(total)}</div>
    <div class="acts"><button class="btn main" data-x>New sale</button></div>`, (v, close) => (v.querySelector('[data-x]').onclick = close));
  else {
    // Card approved: full screen, still facing the customer.
    const el = document.createElement('div'); el.className = 'custscreen welcome';
    // At a show the etiquette stays up beside the welcome until they tap have fun.
    const list = classMode() ? [] : S.info?.etiquette || [];
    const hi = `<div class="cbody"><svg class="wlogo" viewBox="0 0 512 512" aria-hidden="true"><circle cx="256" cy="256" r="223" fill="none" stroke="#c9a2ff" stroke-width="24"/><circle cx="256" cy="256" r="183" fill="none" stroke="#1f4fb8" stroke-width="24"/></svg><h2>Welcome to Requiem</h2><button class="btn main" data-x>Have fun</button></div>`;
    if (list.length) el.className = 'custscreen welcome paysc';
    el.innerHTML = list.length ? `<div class="cpaywrap two"><div class="cetq2"><h2>Dance floor etiquette</h2><ul class="etq">${list.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>${S.info?.etiquette_footer ? `<p class="etqfoot">${esc(S.info.etiquette_footer)}</p>` : ''}</div><div class="cright">${hi}</div></div>` : hi;
    el.querySelector('[data-x]').onclick = () => el.remove();
    document.body.appendChild(el);
  }
  NATIVE && Haptics.impact({ style: ImpactStyle.Heavy }).catch(() => {});
  loadCatalog();
}

// Stops a card payment that was started. true: it had already gone through, so the sale is paid. false: it is off, nothing was
// charged. null: no answer, so nobody knows yet and it must not be charged again.
const settled = (oid) => api('cancel', { order_id: oid }).then((r) => (r.error ? null : !!r.paid), () => null);
const UNSURE = "No answer, so it isn't clear if the card was charged. Check the wifi, then try again. It looks first and never charges twice.", LOOK = 'It may have gone through. Look under Transactions in Cash before ringing this up again.';
const saleKey = () => [...crypto.getRandomValues(new Uint8Array(20))].map((b) => (b % 36).toString(36)).join('');
// ---------- the Square reader ----------
// ---------- what the show cost besides its payouts ----------
// Each expense is one record with a name and an amount. One "from the drawer" is that night's cash taken out as well: the
// drawer reads the same record, so changing or deleting it follows on both sides. With no amount yet it counts as nothing.
const EXSET = ['Flyer design', 'Prints', 'Ads'], EXPS = ['Drinks', 'Ice', 'Cups', 'Supplies'], exAre = (a, b) => a.trim().toLowerCase() === b.toLowerCase();
// Every show starts with the same three. One with no amount yet is only a row on the screen, nothing is kept until an amount is typed.
function exRows() { const l = [...(S.money?.expenses || [])], set = EXSET.map((n) => { const i = l.findIndex((x) => exAre(x.name, n)); return i < 0 ? { id: n, name: n, blank: 1 } : l.splice(i, 1)[0]; }); return [...set, ...l]; }
let expDraw = null; // the open list, so it follows what other tablets add
function expSheet(first, take) {
  const show = S.eventId; let form = null, ask = null, at = 0, hold = 0, last = '';
  const v = sheet(''), box = v.querySelector('.sheet'); box.classList.add('dssheet', 'exsheet');
  const bad = (e) => { if (!e.status && form) form.lost = true; toast(e.status ? e.message : 'No answer, so it may have saved already. Press it again, it only counts once.', true); };
  const took = (j) => { if (S.eventId === show) { S.money = j; if (S.tab === 'money') render(); } };
  const draw = expDraw = () => {
    if (!v.isConnected || S.eventId !== show) { v.remove(); return void (expDraw = null); }
    if (form) return;
    const h = `<div class="dshead"><h2>Expenses</h2><p class="sub">${money(S.money?.spent || 0)}</p></div><div class="dslist">${exRows().map((x) => `<div class="row pay"><button class="n" data-exe="${x.id}"><b>${esc(x.name)}</b><small>${x.blank ? '' : [x.drawer ? 'from the drawer' : '', esc(x.by || ''), esc(when(x.at, { hour: 'numeric', minute: '2-digit' }))].filter(Boolean).join(' · ')}</small></button>${ask === x.id ? `<button class="btn delgo" data-exgo="${x.id}">Delete</button>` : `<button class="pamt${x.cents ? '' : ' unset'}" data-exe="${x.id}">${x.cents ? inCirc(x.cents) : '$'}</button>${canBook() && !x.blank ? `<button class="delmark" data-exd="${x.id}" aria-label="Hold to delete ${esc(x.name)}">–</button>` : ''}`}</div>`).join('')}<button class="row pay addrow" data-exe=""><div class="n"><b>New expense</b></div><span class="pamt unset">+</span></button></div><div class="acts"><button class="btn main" data-x>Done</button></div>`;
    if (h === last) return; last = h; const y0 = box.querySelector('.dslist')?.scrollTop || 0; box.innerHTML = h; box.querySelector('.dslist').scrollTop = y0;
  };
  const edit = (x, names = EXPS) => {
    form = { id: x?.blank ? '' : x?.id || '', key: saleKey() }; last = ''; ask = null; const set = !!x && EXSET.some((n) => exAre(x.name, n)); let out = !!(x?.drawer || take), safe = false, sent = false;
    box.innerHTML = `<h2>${take ? 'Take out cash' : set ? esc(x.name) : x ? 'Expense' : 'New expense'}</h2>${take ? '<p class="sub">What is it for? It goes into the show’s expenses.</p>' : ''}<div class="prow"${set ? ' hidden' : ''}>${names.map((n) => `<button class="chip big" data-exn="${n}">${n}</button>`).join('')}<button class="chip big" data-exn="">Other</button>${take ? '<button class="chip big" data-exsafe>To the safe</button>' : ''}</div><div class="assplit extwo${set ? ' one' : ''}"><input id="exn"${set ? ' hidden' : ''} maxlength="40" placeholder="Name" autocomplete="off" value="${esc(x?.name || '')}"><input id="exa" data-num="decimal" inputmode="none" placeholder="Amount" value="${x?.cents ? (x.cents / 100).toFixed(2) : ''}"></div><div class="exbox"${take ? ' hidden' : ''}><button class="chip big${out ? ' on' : ''}" data-exbox aria-pressed="${out}">From the drawer</button><p class="sub">Paid with cash out of the drawer</p></div><div class="acts"><button class="btn o" data-exback>Cancel</button><button class="btn main" data-ok>${take ? 'Take out' : x ? 'Save' : 'Add'}</button></div>`;
    const nm = box.querySelector('#exn'), am = box.querySelector('#exa'), chips = [...box.querySelectorAll('[data-exn]')], ok = box.querySelector('[data-ok]'), bx = box.querySelector('[data-exbox]');
    const sf = box.querySelector('[data-exsafe]'), known = (n) => names.some((e) => exAre(n, e)); let other = !!x && !known(x.name);
    const lit = () => { const n = nm.value.trim().toLowerCase(); chips.forEach((b) => b.classList.toggle('on', b.dataset.exn ? b.dataset.exn.toLowerCase() === n : !safe && (other || !!n) && !known(n))); sf?.classList.toggle('on', safe); nm.disabled = safe; };
    lit(); nm.oninput = lit;
    chips.forEach((b) => b.onclick = () => { tap(); safe = false; other = !b.dataset.exn; if (!other) nm.value = b.dataset.exn; else if (known(nm.value)) nm.value = ''; lit(); (other ? nm : am).focus(); });
    if (sf) sf.onclick = () => { tap(); safe = !safe; other = false; nm.value = ''; lit(); if (safe) am.focus(); };
    bx.onclick = () => { tap(); out = !out; bx.classList.toggle('on', out); bx.setAttribute('aria-pressed', out); };
    box.querySelector('[data-exback]').onclick = () => { tap(); const lost = form?.lost; if (lost) api('money/' + show).then((j) => { took(j); if (v.isConnected) draw(); }).catch(() => {}); if (take) return v.remove(); form = null; draw(); };
    ok.onclick = async () => {
      if (sent) return; const name = nm.value.trim() || (take ? 'Cash taken out' : ''), c = am.value.trim() ? dollars(am.value) : 0;
      if (set && !form.id && !c && c === 0) { tap(); form = null; return draw(); } if (!name) return toast('Pick or type a name', true); if (!(c >= 0) || (take && !c)) return toast('Type an amount', true);
      tap(); sent = ok.disabled = true;
      try { const j = await (safe ? api('drawer/' + show, { kind: 'out', cents: c, note: 'To the safe', by: myName(), key: form.key }) : api('expense/' + (form.id || show), { name, cents: c, drawer: out, key: form.key, by: myName(), ...(x && !x.blank ? { was: { cents: x.cents, note: x.name } } : {}) })); form = null; took(j); if (take) { v.remove(); return toast(safe ? 'Moved to the safe' : 'Taken out and added to expenses'); } draw(); }
      catch (e) { sent = ok.disabled = false; bad(e); }
    };
  };
  // Hold the – for its Delete, as on the guest lists. A tap anywhere else puts it away.
  box.onpointerdown = (e) => { const b = e.target.closest('[data-exd]'); clearTimeout(hold); if (b) hold = setTimeout(() => { tap(); ask = b.dataset.exd; at = Date.now(); draw(); }, 500); };
  box.onpointerup = box.onpointerleave = box.onpointercancel = () => clearTimeout(hold);
  box.onclick = async (e) => {
    if (form) return; const b = e.target.closest('button'), d = b?.dataset || {};
    if (Date.now() - at < 450) return; // the finger that held the – lifting off
    if ('exgo' in d) { tap(); b.disabled = true; try { took(await api('expense/' + d.exgo, { remove: true, by: myName() })); ask = null; } catch (er) { bad(er); ask = null; } last = ''; return draw(); }
    if (ask) { ask = null; return draw(); }
    if ('x' in d) { tap(); return v.remove(); }
    if ('exd' in d) return toast('Hold the – to delete it');
    if ('exe' in d) { tap(); edit(exRows().find((x) => x.id === d.exe)); if (form && !form.id && d.exe) box.querySelector('#exa').focus(); }
  };
  if (take) edit(null, [...EXSET, ...EXPS]); else draw(); const one = first && exRows().find((x) => x.id === first); if (one) edit(one);
  api('money/' + show).then((j) => { if (!payN && v.isConnected) { took(j); draw(); } }).catch(() => {});
}
// What another tablet paid, took out or added shows here by itself, every half a minute while the Cash page is open.
let moneyAsk = false;
async function moneyPoll() {
  const id = S.eventId, open = () => expDraw && document.querySelector('.exsheet'), still = () => S.token && !locked && S.tab === 'money' && S.money && S.eventId === id && !payN && document.visibilityState === 'visible' && (open() || (calm() && !S.histEd && !S.payOpen && !S.unpayAsk && !S.payDel && !S.refundAsk));
  if (moneyAsk || !id || over() || !still()) return; moneyAsk = true;
  try { const m = await api('money/' + id); if (still() && JSON.stringify(m) !== JSON.stringify(S.money)) { S.money = m; loadSales(); await loadGuests(true); render(); expDraw?.(); } } catch {} finally { moneyAsk = false; }
}
setInterval(moneyPoll, 30000);
// The night breaks even when what the warehouse keeps reaches zero. Every tablet says so once per show, on any page, and only
// when a sale gets it there: the tablet has to have seen the show in the red first, and changing a payout doesn't set it off.
// The test register says it once for its finished night, so there is something to see.
let evenAsk = false;
async function evenPoll() {
  const id = S.eventId, key = 'even:' + id, free = () => calm() && !tour && S.eventId === id && !document.querySelector('.custscreen,.paysc');
  if (evenAsk || !id || classMode() || (over() && !TEST) || !free()) return; evenAsk = true;
  try {
    const was = (await loadP(key)) || (TEST ? '0' : ''); if (was === 'done') return;
    const m = await api('money/' + id); if (!m.revenue) return;
    if (!(m.owed + m.paid + (m.spent || 0))) return; // no costs in yet, so there is nothing to break even on
    if (keeps(m) < 0) return saveP(key, m.revenue.total);
    if (was === '' || m.revenue.total <= Number(was) || !free()) return;
    await saveP(key, 'done'); brokeEven();
  } catch {} finally { evenAsk = false; }
}
function brokeEven() {
  const v = document.createElement('div'); v.className = 'veil evenpop'; v.innerHTML = '<div role="status">we just broke even! woo!</div>';
  v.onclick = () => v.remove(); document.body.appendChild(v); setTimeout(() => v.remove(), 6000);
}
setInterval(evenPoll, 20000);
// Sales taken on Square show here by themselves: the server reads them from Square and this asks every 30 seconds what's new.
// Tickets are people in the door, the money has its own lines, and none of it is ever part of the cash drawer.
let sqMark = '', sqAsk = false, sqTick = 0;
const sqLate = () => !!(S.sq && S.sq.on && S.sq.due && !S.sq.ok);
const sqTime = (t) => when(new Date(t).toISOString(), { hour: 'numeric', minute: '2-digit' });
const sqSays = (q) => (!q.on ? 'Not connected. Sales marked by hand only.' : q.last ? (q.due && !q.ok ? `Square hasn't answered since ${sqTime(q.last)}. Sales made there since then aren't counted yet.` : `Last heard from Square at ${sqTime(q.last)}.`) : q.due ? "Square hasn't answered yet, so sales made there aren't counted." : 'Connected. It starts reading 3 hours before the show.');
async function sqPoll() {
  const id = S.eventId; if (sqAsk || !S.token || !id || classMode() || document.visibilityState !== 'visible') return;
  if (over() && sqMark.startsWith(id + ' ')) return; // a night that's over is asked about once
  if (S.sq && !S.sq.on && ++sqTick % 4) return; // not connected: look again every two minutes
  sqAsk = true;
  try {
    const j = await api('square/' + id); if (S.eventId !== id) return;
    const was = sqLate(), old = S.sq; S.sq = j; const late = sqLate(), mark = id + ' ' + (j.mark || ''), moved = !!j.on && mark !== sqMark && !(sqMark === '' && j.mark === '0:0'); sqMark = mark;
    if (late && !was) toast(sqSays(j), true); else if (was && !late && old) toast('Square is back and caught up');
    if (moved && !quickN) await loadGuests(true);
    if (S.tab === 'money' && (moved || late !== was) && calm() && !payN) { const m = await api('money/' + id); if (S.eventId === id && S.tab === 'money' && !payN && calm()) { S.money = m; loadSales(); render(); } }
    else if (S.tab === 'list' && late !== was && calm()) render();
  } catch {} finally { sqAsk = false; }
}
setInterval(sqPoll, 30000); setTimeout(sqPoll, 1500);
const sqWarn = () => (sqLate() ? `<p class="sqwarn">${esc(sqSays(S.sq))}</p>` : '');
// What came in on Square tonight, and which of its items are people. A tap changes an item between a person and only money.
function sqSheet() {
  const row = (l, n, c) => `<div class="mline"><span>${l}</span><span>${n == null ? '' : n + ' · '}${money(c)}</span></div>`;
  const body = () => { const q = S.money?.square; if (!q) return ''; const st = S.sq || q;
    return `<h2>Square</h2><p class="sub${st.on && st.due && !st.ok ? ' sqbad' : ''}">${esc(sqSays({ ...q, ...st }))}</p>${row('Card sales', q.card.n, q.card.c)}${row('Cash taken on Square', q.cash.n, q.cash.c)}${q.tips ? row('Tips, in the card sales', null, q.tips) : ''}${q.back ? row('Refunded', null, q.back) : ''}<div class="mline count"><span>People in from Square</span><span>${q.people}</span></div>
    <div class="sqitems">${q.items.map((x, i) => `<div class="row"><div class="n"><b>${esc(atDoor(x.name))}${x.sub ? ' · ' + esc(atDoor(x.sub)) : ''}</b><small>${x.qty} × ${money(x.each)}</small></div><button class="btn o sm" data-sqk="${i}">${x.person ? 'A person each' : 'Only money'}</button></div>`).join('') || '<p class="sub">No sales on Square yet.</p>'}</div>
    <div class="acts"><button class="btn main" data-x>Done</button></div>`; };
  const v = sheet(body()); v.querySelector('.sheet').classList.add('sqsheet'); const box = v.querySelector('.sheet');
  box.onclick = async (e) => {
    const b = e.target.closest('button'); if (!b) return; if ('x' in b.dataset) return v.remove(); if (b.disabled) return; tap();
    const x = S.money?.square?.items[+b.dataset.sqk], id = S.eventId; if (!x) return; b.disabled = true;
    try { await api('square/kind', { key: x.key, person: !x.person }); const m = await api('money/' + id); if (S.eventId !== id) return v.remove(); S.money = m; await loadGuests(true); render(); if (v.isConnected) box.innerHTML = body(); }
    catch (err) { b.disabled = false; toast(err.status ? err.message : noAnswer(), true); }
  };
}
// The spare way: a door ticket paid on the Square reader, marked by hand. Only there while Square isn't being read.
const sqSpare = () => !classMode() && S.eventId && S.cart.some(isTicket) && !(S.sq && S.sq.on && S.sq.due && S.sq.ok);
async function sqPaid(btn, key, close, lost) {
  btn.disabled = true;
  try { const j = await api('square/manual', { ...orderBody('card'), occurrence_id: S.eventId, key }); if (j.error) throw Object.assign(new Error(j.error), { status: 400 }); close(); done(j.total_cents, 'square'); sqMark = ''; loadGuests(true).catch(() => {}); }
  catch (err) { btn.disabled = false; if (!err.status) lost(); toast(err.status ? err.message : 'No answer, so it may have saved already. Press it again, it only counts once.', true); }
}
function cashSheet() {
  const key = saleKey(); let sent = false, sqLost = false;
  // Cash: no GRT, and a discounted cash total rounds down to the dollar. Just the total; staff make change.
  const t0 = cartTotals(), total = t0.off ? Math.floor(t0.sub / 100) * 100 : t0.sub;
  sheet(`<h2>Cash</h2><div class="big-total">${money(total)}</div>
    <div class="acts"><button class="btn o" data-x>Cancel</button><button class="btn main" data-ok>Paid</button></div>${sqSpare() ? '<button class="btn o sqpay" data-sqpay>Paid on Square · ' + money(t0.total) + '</button>' : ''}`, (v, close) => {
    const x = v.querySelector('[data-x]'), sq = v.querySelector('[data-sqpay]'); if (sq) sq.onclick = () => { if (!sent) sqPaid(sq, key, close, () => { sqLost = true; }); };
    x.onclick = async () => {
      if (!sent) { close(); if (sqLost) toast(LOOK, true); return; } x.disabled = true;
      const r = await api('cancel', { order_id: 'pos_' + key }).catch(() => null); close();
      if (r?.paid) done(r.total_cents, 'cash'); else if (!r) toast(LOOK, true);
    };
    v.onclick = (e) => { if (e.target === v) x.click(); };
    v.querySelector('[data-ok]').onclick = async (e) => {
      e.target.disabled = x.disabled = true;
      try { const j = await api('order', { ...orderBody('cash'), key }); close(); done(j.total_cents, 'cash'); }
      catch (err) { sent = true; e.target.disabled = x.disabled = false; toast(err.status ? err.message : 'No answer, so it may have saved already. Press Paid again, it only counts once.', true); }
    };
  });
}

// Discounts and the card tip. On Tickets they sit under the show, in the open space; elsewhere in the sale.
function saleExtras(big) {
  return `<div class="cdisc${big ? ' big' : ''}">${discChips()}</div>`;
}
// Typed card entry for when there's no reader (or it's down). Stripe's own card box takes the number,
// so the number never touches the register or the server.
let stripeJs;
async function keyedCharge(tip = 0) {
  const total = cartTotals().total + tip;
  let order, tried = false, busy = false, warned = false;
  const v = sheet(`<h2>Type card</h2><div class="big-total">${money(total)}</div>${tip ? `<p class="sub" style="text-align:center;color:var(--muted)">includes ${money(tip)} tip</p>` : ''}
    <input id="cardName" class="cardname" placeholder="Name on card" autocomplete="off"><div id="cardEl" class="cardel"></div><div class="status" id="st">Getting ready…</div>
    <div class="acts"><button class="btn o" data-x>Cancel</button><button class="btn o" data-back>Back</button><button class="btn main" data-ok disabled>Charge ${money(total)}</button></div>`, (vv) => {
    // Leaving after Charge was pressed looks first whether the card went through. With no answer, Back stays here and Cancel says where to look.
    const leave = async (then) => {
      if (!order || !tried) { if (order) api('cancel', { order_id: order.order_id }).catch(() => {}); vv.remove(); return then?.(); }
      if (busy) return; busy = true; const r = await settled(order.order_id); busy = false;
      if (r) { vv.remove(); done(order.total_cents, 'card'); return saveLater(order.order_id); }
      if (r === null) { if (then || !warned) { warned = true; const el = vv.querySelector('#st'); if (el) el.textContent = UNSURE; return; } toast(LOOK, true); }
      vv.remove(); then?.();
    };
    vv.querySelector('[data-x]').onclick = () => leave();
    // Back to the tip screen.
    vv.querySelector('[data-back]').onclick = () => leave(startCharge);
    vv.onclick = (e) => { if (e.target === vv) vv.querySelector('[data-x]').click(); };
  });
  const st = (m) => { const el = v.querySelector('#st'); if (el) el.textContent = m; };
  try {
    order = await api('order', { ...orderBody('keyed'), tip_cents: tip });
    if (!order.publishable_key) throw new Error('Typed cards need the Stripe publishable key in Admin settings.');
    if (!window.Stripe) await new Promise((ok, no) => { const sc = document.createElement('script'); sc.src = 'https://js.stripe.com/v3/'; sc.onload = ok; sc.onerror = () => no(new Error('Could not load Stripe. Check the internet.')); document.head.appendChild(sc); });
    stripeJs = stripeJs || window.Stripe(order.publishable_key);
    const dark = document.documentElement.classList.contains('dark');
    const card = stripeJs.elements().create('card', { disableLink: true, style: { base: { fontSize: '18px', iconColor: '#93a1c2', color: dark ? '#e8eefc' : '#1d2b26', '::placeholder': { color: '#93a1c2' }, ':-webkit-autofill': { color: dark ? '#e8eefc' : '#1d2b26' } }, invalid: { color: '#ff8a8a', iconColor: '#ff8a8a' } } });
    card.mount(v.querySelector('#cardEl'));
    st('Card number, expiry, CVC and ZIP');
    // Charge stays off until Stripe says the card number, expiry, CVC and ZIP are all filled in.
    const go = v.querySelector('[data-ok]'); go.disabled = true;
    card.on('change', (e) => { go.disabled = !e.complete; if (e.error) st(e.error.message); else st(e.complete ? 'Ready to charge' : 'Card number, expiry, CVC and ZIP'); });
    const pay = async (pm) => {
      if (busy) return; go.disabled = true; tried = busy = true; st('Processing…');
      // The same payment is used each time Charge is pressed, so Stripe itself never takes it twice.
      const r = await stripeJs.confirmCardPayment(order.client_secret, { payment_method: pm }).catch((e) => ({ error: { message: e.message, type: 'api_connection_error' } })); busy = false;
      if (r.error && r.error.payment_intent?.status !== 'succeeded') { go.disabled = false; return st(r.error.type === 'api_connection_error' ? UNSURE : r.error.message); }
      // Stripe says it is paid: finish here and keep saving behind it until the server has it.
      v.remove(); done(order.total_cents, 'card'); saveLater(order.order_id);
    };
    go.onclick = () => { const nm = v.querySelector('#cardName')?.value.trim(); pay({ card, ...(nm ? { billing_details: { name: nm } } : {}) }); };
    // Test mode only: one tap pays with Stripe's test Visa, so the whole flow can be tried without a real card.
    if (order.publishable_key.startsWith('pk_test_')) {
      const tb = document.createElement('button'); tb.className = 'btn o testcard'; tb.textContent = 'Use test card (test mode)';
      tb.onclick = () => pay('pm_card_visa'); v.querySelector('#st').after(tb);
    }
  } catch (e) { st(e.message || 'Could not start the card'); }
}
// Tips are only for drinks: a sale with no drinks goes straight to the card.
// Charge. When free classes bring the total to nothing, the sale just finishes: no card, no reader.
async function startCharge() {
  const t = cartTotals();
  if (t.intro && !t.total) {
    try { const j = await api('order', orderBody('card')); if (j.done) return done(0, 'card'); await api('cancel', { order_id: j.order_id }).catch(() => {}); }
    catch (e) { return toast(e.message, true); }
  }
  payScreen();
}

// The customer facing pay screen. Staff hit Charge and turn the iPad to the customer. Ticket sales keep the
// dance floor etiquette up the whole time. Every sale shows the tip row and a Confirm; Confirm wakes the reader.
async function payScreen() {
  const base = cartTotals().total, etq = !classMode(); // every sale at a show keeps the etiquette up, drinks included
  if (etq && !S.info) { try { S.info = await api('info'); } catch {} }
  if (!NATIVE && simOk == null) simOk = await api('sim/ok').then((r) => !!r.ok).catch(() => false);
  const CHIPS = [100, 200, 500, 1000], PCTS = [10, 15, 20, 25];
  // Tips are for drinks, so a percent tip is figured on the drinks in the sale (with their tax), not on tickets.
  const bp = S.catalog?.rate_bp || 81875;
  const drinkLines = S.cart.filter((l) => (S.catalog?.items || []).find((i) => i.product_id === l.product_id)?.category === 'drinks');
  const pctBase = drinkLines.length ? drinkLines.reduce((n, l) => n + l.unit * l.qty + (l.taxable ? Math.round((l.unit * l.qty * bp) / 1e6) : 0), 0) : base;
  let tipKey = '';
  let tip = 0, mode = S.tipMode === 'pct' ? 'pct' : 'usd', order = null, status = '', canTap = false, gone = false, failed = false, armed = false, run = 0, busy = false, yay = 0;
  const el = document.createElement('div'); el.className = 'custscreen paysc';
  const cancelOrder = async () => {
    if (NATIVE && S.reader && order) await StripeTerminal.cancelCollectPaymentMethod().catch(() => {});
    if (!order) return false; const o = order, risky = failed; order = null;
    const r = await settled(o.order_id);
    // It had gone through after all: the sale is finished, not charged again.
    if (r) { gone = true; el.remove(); done(o.total_cents, 'card'); saveLater(o.order_id); return true; }
    if (r === null && risky) { order = o; return null; }
    return false;
  };
  const unsure = () => { status = UNSURE; failed = armed = true; draw(); };
  // True when the sale turned out to be paid, or when it isn't known yet and this screen has to stay. Back leaves on a second press; typing a card never does.
  let warned = false;
  const close = async (stay) => {
    if (busy) return true; busy = true; const r = await cancelOrder(); busy = false; if (r) return true;
    if (r === null) { if (stay === true || !warned) { warned = true; unsure(); return true; } toast(LOOK, true); }
    gone = true; el.remove(); return false;
  };
  const list = etq ? S.info?.etiquette || [] : [];
  const draw = () => {
    const total = base + tip;
    // The tip amounts for whichever side of the % and $ switch is showing. Percent is figured on the drinks only.
    const amounts = mode === 'pct' ? PCTS.map((p) => ({ k: 'p' + p, c: Math.round(pctBase * p / 100), l: p + '%' })) : CHIPS.map((c) => ({ k: 'd' + c, c, l: money(c).replace('.00', '') }));
    const flip = `<button class="tmode" data-tmode aria-label="Switch between dollars and percent">${mode === 'pct' ? '$' : '%'}</button>`;
    const fill = `<input class="tipfill${tipKey === 'o' ? ' on' : ''}" id="tipFill" readonly inputmode="none" placeholder="$" aria-label="Type your own tip" value="${tipKey === 'o' ? money(tip).replace('.00', '') : ''}">`;
    const back = '<button class="csmall" data-cx>Back to sale</button>';
    const right = !armed
      // Every sale: the tip is optional, and Confirm wakes the reader once the total is settled.
      ? `<div class="ctotal">${money(total)}</div>${tip ? `<p class="csub">includes ${money(tip)} tip</p>` : ''}
        <div class="ctiphead"><span>feeling generous?</span>${flip}</div>
        <div class="ctipline"><button data-tnone class="${tip ? '' : 'on'}">No tip</button>${amounts.map((a) => `<button data-tq="${a.c}" data-tk="${a.k}" class="${mode === 'pct' ? 'two' : ''}${tipKey === a.k ? ' on' : ''}">${a.l}${mode === 'pct' ? `<small>${money(a.c)}</small>` : ''}</button>`).join('')}${fill}</div>
        <button id="confirmPay">Confirm</button>
        <div class="csmalls">${back}<button class="csmall" data-ck>Type card</button></div>`
      : `${NATIVE ? `<div class="readerpulse"><div></div></div><div class="ctotal">${money(total)}</div>` : ''}${tip ? `<p class="csub">includes ${money(tip)} tip</p>` : ''}
        <div class="cstatus" id="st">${esc(status)}</div>
        ${!NATIVE && simOk && !simOff ? `<button class="fakerd${yay ? ' yay' : ''}" id="simTap" ${canTap ? '' : 'disabled'}><i><u></u><u></u><u></u><u></u></i><b>${yay ? 'yay!' : money(total)}</b><span>${yay ? 'charged ' + money(yay) : canTap ? 'tap your pretend card' : 'one sec'}</span></button>` : ''}
        ${NATIVE && failed ? `<button class="btn main simtap" id="retryCard">Try again</button>` : ''}
        ${noReader() ? `<button class="btn main simtap" id="connRd">Connect the card reader</button>` : ''}
        <div class="csmalls">${back}<button class="csmall" data-retip>Change tip</button><button class="csmall" data-ck>Type card</button></div>`;
    el.innerHTML = `<div class="cstaff"><span></span>${TEST || S.server.includes('requiem-test') || S.reader?.sim ? '<span class="testflag">test, no real money</span>' : ''}</div>
      <div class="cpaywrap${list.length ? ' two' : ''}">${list.length ? `<div class="cetq2"><h2>Dance floor etiquette</h2><ul class="etq">${list.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>${S.info?.etiquette_footer ? `<p class="etqfoot">${esc(S.info.etiquette_footer)}</p>` : ''}</div>` : ''}
        <div class="cright">${right}</div></div>`;
    el.querySelector('[data-cx]').onclick = () => close();
    el.querySelector('[data-ck]')?.addEventListener('click', async () => { if (busy) return; const t = tip; if (!(await close(true))) keyedCharge(t); });
    el.querySelectorAll('[data-tq]').forEach((b) => b.onclick = () => { tap(); setTip(tipKey === b.dataset.tk ? 0 : +b.dataset.tq, b.dataset.tk); });
    el.querySelector('[data-tnone]')?.addEventListener('click', () => { tap(); setTip(0, ''); });
    el.querySelector('#confirmPay')?.addEventListener('click', () => { tap(); armed = true; begin(); });
    // Change tip: the reader stops and the tip row comes back.
    el.querySelector('[data-retip]')?.addEventListener('click', async () => { if (busy) return; run++; armed = false; status = ''; draw(); if ((await cancelOrder()) === null) unsure(); });
    // The blank at the end of the row opens the app's own number pad (an iPad has no number pad of its own).
    el.querySelector('#tipFill')?.addEventListener('click', () => { tap(); tipPad(); });
    el.querySelector('[data-tmode]')?.addEventListener('click', () => { tap(); mode = mode === 'pct' ? 'usd' : 'pct'; draw(); });
    el.querySelector('#simTap')?.addEventListener('click', simTapNow);
    el.querySelector('#retryCard')?.addEventListener('click', async () => {
      if (busy) return; run++; busy = true; st('Checking the last try…'); const r = await cancelOrder(); busy = false;
      if (r === null) return unsure(); if (!r) begin();
    });
    el.querySelector('#connRd')?.addEventListener('click', async () => { status = 'Looking for the reader. Make sure it is on.'; draw(); if (NATIVE) await autoConnect(true); else simOff = false;
      // The reader may have dropped right after the last card was read, so that try is looked up before a new one starts.
      if (!noReader()) { if (busy) return; busy = true; const r = await cancelOrder(); busy = false; if (r === null) return unsure(); if (!r) begin(); } else { status = 'No reader found. Press its button so the lights come on, then try again, or type the card.'; draw(); } });
  };
  // One tap adds a tip (tap it again to take it off).
  const setTip = (c, k) => { tip = c; tipKey = c ? k : ''; draw(); };
  // Number pad for a typed tip: digits, a point, erase, then done.
  const tipPad = () => {
    let v = tipKey === 'o' && tip ? String(tip / 100) : '';
    const pad = document.createElement('div'); pad.className = 'tippad';
    const show = () => { pad.querySelector('.tpamt').textContent = '$' + (v || '0'); };
    pad.innerHTML = `<div class="tpbox"><div class="tpamt"></div><div class="tpkeys">${[1, 2, 3, 4, 5, 6, 7, 8, 9, '.', 0, '⌫'].map((k) => `<button data-n="${k}">${k}</button>`).join('')}</div><div class="tpend"><button data-tpx>Cancel</button><button data-tpok>Done</button></div></div>`;
    pad.querySelectorAll('[data-n]').forEach((b) => b.onclick = () => {
      tap(); const k = b.dataset.n;
      if (k === '⌫') v = v.slice(0, -1);
      else if (k === '.') { if (!v.includes('.')) v = (v || '0') + '.'; }
      else if (!/\.\d\d$/.test(v) && v.replace('.', '').length < 6) v = v === '0' ? k : v + k;
      show();
    });
    pad.querySelector('[data-tpx]').onclick = () => pad.remove();
    pad.querySelector('[data-tpok]').onclick = () => {
      const t = Math.round((parseFloat(v) || 0) * 100); pad.remove();
      if (t === (tipKey === 'o' ? tip : 0)) return;
      setTip(t, 'o');
    };
    show(); el.appendChild(pad);
  };
  const st = (m) => { status = m; const x = el.querySelector('#st'); if (x) x.textContent = m; };
  const finish = async () => {
    for (let i = 0; i < 15; i++) {
      try { await api('complete', { order_id: order.order_id }); const t = order.total_cents; order = null;
        // The pretend reader celebrates for a moment before the thank you screen.
        if (!NATIVE) { yay = t; status = 'pretend money, nobody was harmed'; draw(); await new Promise((ok) => setTimeout(ok, 2200)); }
        el.remove(); return done(t, 'card'); }
      catch (e) {
        if (e.status !== 409) throw e;
        // The card was read but turned down: say so right away instead of waiting.
        if (i >= 2 && e.data?.status === 'requires_payment_method') throw new Error('Card declined. Try again or use another card.');
        await new Promise((ok) => setTimeout(ok, 700));
      }
    }
    throw new Error('The card did not go through. Try again.');
  };
  async function simTapNow() {
    canTap = false; draw(); st('Processing…');
    try { await api('sim/tap', { device: simDev }); await finish(); } catch (e) { canTap = true; draw(); st(e.message); }
  }
  async function begin() {
    if (noReader()) { status = 'No card reader connected'; draw(); return nudge(document.getElementById('connRd'), 'Connect the card reader first'); }
    if (!(NATIVE ? !!S.reader : simOk)) { const t = tip || 0; await close(); return keyedCharge(t); }
    status = 'Getting the reader ready…'; canTap = false; failed = false; draw();
    const mine = ++run;
    try {
      order = await api('order', { ...orderBody('card'), tip_cents: tip || 0 });
      // Nothing to pay (a sale that comes to $0): the server already finished it, so there is no card to read.
      if (order.done) { order = null; el.remove(); return done(0, 'card'); }
      // Closed or sent back to the tip row while the order was being made: drop it before the reader wakes.
      if (gone || mine !== run) return cancelOrder();
      if (!NATIVE) { await api('sim/start', { order_id: order.order_id, device: simDev }); canTap = true; draw(); return st('Tap the reader'); }
      st('Tap the card or phone on the reader');
      await StripeTerminal.collectPaymentMethod({ paymentIntent: order.client_secret });
      // The card is read. From here until Stripe answers, back and change tip do nothing, so a charge can't be orphaned.
      st('Processing…'); busy = true;
      await StripeTerminal.confirmPaymentIntent(); busy = false;
      // The reader approved the card. Show it now and save the sale behind it (Stripe also tells the server itself).
      const o = order; order = null; el.remove(); done(o.total_cents, 'card'); saveLater(o.order_id);
    } catch (e) { busy = false; if (!gone && mine === run) { status = e.message || 'The payment did not go through'; failed = NATIVE; draw(); } }
  }
  draw(); document.body.appendChild(el);
}
async function saveLater(oid) {
  for (let i = 0; i < 20; i++) {
    try { await api('complete', { order_id: oid }); return; }
    catch (e) { await new Promise((ok) => setTimeout(ok, i < 5 ? 700 : 2500)); }
  }
  toast('The card was charged but the sale has not saved yet. Look it up under Transactions in Cash before charging again.', true);
}
let handPicked = false; // the test register opens on Glow until a show is picked by hand
let pickedPast = false; // a past show picked by hand this run stays picked; a saved one from an earlier night doesn't
function pickEvent(id, keepFlyer) { if (!keepFlyer) S.flyerFor = null; S.delMode = S.delAsk = null; S.eventId = id; handPicked = true; pickedPast = !!S.catalog?.events?.find((e) => e.id === id)?.past; saveP('event', id); S.guests = []; S.bookings = []; S.tixCash = 0; S.show = null; S.money = null; S.sales = null; if (untouched()) { S.cart = []; S.oneIn = false; } seen = new Set(); render(); loadTab(); sqPoll(); if (TEST) practiceNight(id).then(() => S.eventId === id && loadGuests()).then(() => render()).catch(() => {}); }
function showPicker() {
  const evs = (S.catalog?.events || []).filter((e) => !e.past), shows = evs.filter((e) => !e.class_key), classes = [];
  const pastBy = {}; (S.catalog?.events || []).filter((e) => e.past && e.class_key).forEach((e) => (pastBy[e.class_key] = pastBy[e.class_key] || []).push(e));
  const card = (e) => `<button class="evcard${e.id === S.eventId ? ' on' : ''}" data-pk="${e.id}">${e.flyer ? `<img src="${esc(e.flyer)}" alt="">` : '<div class="noimg"></div>'}<b>${esc(e.title)}</b><small>${esc(when(e.starts_at, { weekday: 'short', month: 'short', day: 'numeric' }))}</small></button>`;
  sheet(`<h2>Pick a night</h2><div class="evgrid${shows.length < 3 || shows.length === 4 ? ' two' : ''}">${shows.map(card).join('') || '<p style="color:var(--muted)">No shows coming up.</p>'}</div>${S.catalog?.past?.length ? '<button class="btn o" id="pkPast" style="width:100%;margin-top:calc(16px*var(--tz,1))">Past shows</button>' : ''}
    ${classes.length ? `<h2 style="margin-top:calc(18px*var(--tz,1))">Classes</h2>${classes.map((g) => `<div class="pkclass"><button class="pkc" data-pkc="${esc(g.key)}">${g.image ? `<img src="${esc(g.image)}" alt="">` : ''}<b>${esc(g.name)}</b></button>
      <div class="dates" data-pkd="${esc(g.key)}" style="display:${g.dates.some((d) => d.id === S.eventId) || (pastBy[g.key] || []).some((d) => d.id === S.eventId) ? 'flex' : 'none'}">${g.dates.map((d) => `<button class="datechip${d.id === S.eventId ? ' on' : ''}" data-pk="${d.id}"><b>${esc(when(d.starts_at, { month: 'numeric', day: 'numeric' }))}</b></button>`).join('')}${(pastBy[g.key] || []).length ? `<button class="datechip pastchip" data-pkpast="${esc(g.key)}"><b>Past dates</b></button><div class="dates" data-pkpd="${esc(g.key)}" style="display:${pastBy[g.key].some((d) => d.id === S.eventId) ? 'flex' : 'none'};width:100%">${pastBy[g.key].map((d) => `<button class="datechip${d.id === S.eventId ? ' on' : ''}" data-pk="${d.id}"><b>${esc(when(d.starts_at, { month: 'numeric', day: 'numeric' }))}</b></button>`).join('')}</div>` : ''}</div></div>`).join('')}` : ''}`, (v, close) => {
    const pp = v.querySelector('#pkPast'); if (pp) pp.onclick = () => { close(); pastShowPicker(); };
    v.querySelectorAll('[data-pk]').forEach((b) => b.onclick = () => { close(); pickEvent(b.dataset.pk); });
    v.querySelectorAll('[data-pkpast]').forEach((b) => b.onclick = () => { const d = v.querySelector(`[data-pkpd="${b.dataset.pkpast}"]`); d.style.display = d.style.display === 'none' ? 'flex' : 'none'; });
    v.querySelectorAll('[data-pkc]').forEach((b) => b.onclick = () => { const d = v.querySelector(`[data-pkd="${b.dataset.pkc}"]`); d.style.display = d.style.display === 'none' ? 'flex' : 'none'; });
  });
}
// Drinks in three rows: waters, then coconut water, jun and cacao, then the TRIP cans and Suja shots.
const DRINK_ROWS = [/water|liquid ?iv/i, /coconut|jun|cacao|cider/i, /trip|suja/i];
// Hold a drink for half a second and it lifts. As it is dragged the other drinks make room under it, in any row or
// below the last row for a new one, and it lands in that gap when let go. Letting go saves the layout for every tablet.
let dragIt = null, dragDone = 0;
function dragDrinks() {
  document.querySelectorAll('.grid.drows .itile[data-add]').forEach((el) => {
    el.addEventListener('pointerdown', (e) => {
      if (dragIt) return;
      const x0 = e.clientX, y0 = e.clientY;
      const lift = () => {
        off(); tap(); const r = el.getBoundingClientRect(), ghost = el.cloneNode(true);
        ghost.className = 'itile ghost'; ghost.style.width = r.width + 'px'; document.body.appendChild(ghost); el.classList.add('lift');
        dragIt = { el, ghost, w: r.width, was: JSON.stringify([...document.querySelectorAll('.grid.drows .drow')].map((q) => [...q.querySelectorAll('.itile[data-add]')].map((n) => n.dataset.add)).filter((q) => q.length)) }; dragMove(x0, y0);
      };
      const timer = setTimeout(lift, 500), off = () => { clearTimeout(timer); window.removeEventListener('pointermove', far); window.removeEventListener('pointerup', off); window.removeEventListener('pointercancel', off); };
      const far = (m) => { if (Math.hypot(m.clientX - x0, m.clientY - y0) > 10) off(); };
      window.addEventListener('pointermove', far); window.addEventListener('pointerup', off); window.addEventListener('pointercancel', off);
    });
  });
}
function dragMove(x, y) {
  const d = dragIt, el = d.el, grid = el.closest('.grid.drows'); d.ghost.style.transform = `translate(${x - d.w / 2}px,${y - d.w / 2}px)`;
  const under = document.elementFromPoint(x, y), t = under?.closest?.('.drow .itile[data-add]'), row = under?.closest?.('.grid.drows .drow');
  const rows = [...grid.querySelectorAll('.drow')], last = rows[rows.length - 1].getBoundingClientRect();
  const tiles = [...grid.querySelectorAll('.itile')].filter((n) => n !== el), was = tiles.map((n) => n.getBoundingClientRect()), spot = el.previousElementSibling, home = el.parentNode;
  // Over another drink: take the spot before or after it, by which half the finger is on. The others slide over.
  if (t && t !== el) { const r = t.getBoundingClientRect(); t.insertAdjacentElement(x > r.left + r.width / 2 ? 'afterend' : 'beforebegin', el); }
  // Over the open end of a row: go on the end of that row. Below the last row: a new row.
  else if (!t && row && !row.contains(el)) row.insertBefore(el, row.querySelector('#editItems'));
  else if (!under?.closest?.('.drow') && y > last.bottom + 8 && rows[rows.length - 1].querySelectorAll('.itile[data-add]').length > (rows[rows.length - 1].contains(el) ? 1 : 0)) { const nr = document.createElement('div'); nr.className = 'drow'; grid.appendChild(nr); nr.appendChild(el); }
  grid.querySelectorAll('.drow').forEach((r) => { if (!r.children.length) r.remove(); });
  if (el.previousElementSibling === spot && el.parentNode === home) return;
  // The drinks that had to move slide to their new places instead of jumping.
  tiles.forEach((n, i) => { const r = n.getBoundingClientRect(), dx = was[i].left - r.left, dy = was[i].top - r.top; if (!dx && !dy) return;
    n.style.transition = 'none'; n.style.transform = `translate(${dx}px,${dy}px)`; n.getBoundingClientRect(); n.style.transition = 'transform .16s ease-out'; n.style.transform = ''; });
}
async function dragEnd() {
  const d = dragIt; if (!d) return; dragIt = null; dragDone = Date.now(); d.ghost.remove(); d.el.classList.remove('lift');
  const rows = [...document.querySelectorAll('.grid.drows .drow')].map((r) => [...r.querySelectorAll('.itile[data-add]')].map((n) => n.dataset.add)).filter((r) => r.length);
  const same = JSON.stringify(rows) === d.was; S.catalog.drink_rows = same ? S.catalog.drink_rows : rows; render(); if (same) return;
  try { await api('drinkrows', { rows }); } catch (e) { toast(e.message, true); }
}
// While a drink is lifted the page must not scroll or pull to refresh under the finger.
window.addEventListener('touchmove', (e) => { if (!dragIt) return; e.preventDefault(); e.stopImmediatePropagation(); const t = e.touches[0]; dragMove(t.clientX, t.clientY); }, { passive: false, capture: true });
window.addEventListener('pointermove', (e) => { if (dragIt && e.pointerType !== 'touch') dragMove(e.clientX, e.clientY); });
for (const ev of ['pointerup', 'pointercancel', 'touchend', 'touchcancel']) window.addEventListener(ev, () => dragEnd(), true);
window.addEventListener('contextmenu', (e) => { if (dragIt || e.target.closest?.('.itile')) e.preventDefault(); });
// Drinks page: the circles shrink just enough for every row to fit without scrolling (never under 84px).
function fitDrinks() {
  const g = document.querySelector('.grid.drows'); if (!g) return;
  const rows = [...g.querySelectorAll('.drow')], most = Math.max(1, ...rows.map((r) => r.children.length));
  const fit = Math.min(150 * TZ, Math.floor((g.clientHeight - 24 * TZ) / rows.length) - 62 * TZ, Math.floor((g.clientWidth - 28 * TZ - (most - 1) * 12 * TZ) / most));
  g.style.setProperty('--dt', Math.max(84 * TZ, fit) + 'px');
}
window.addEventListener('resize', fitDrinks);
// Every drink (or, from the snacks page, every snack), hidden ones too. The circle on the right shows or hides one on the register. The name
// is typed over right there, and the photo opens the whole thing: name, price, photo, drink or snack.
async function itemsSheet(cat = S.cat === 'snacks' ? 'snacks' : 'drinks') {
  const only = (l) => l.filter((p) => (p.category === 'snacks') === (cat === 'snacks'));
  let list; try { list = only((await api('items')).items); } catch (e) { return toast(e.message, true); }
  sheet(`<div class="ashead"><h2>${cat === 'snacks' ? 'Snacks' : 'Drinks'}</h2><span><button class="btn o" data-qr>Photos from phone</button><button class="btn main" data-new>New</button></span></div><div class="itlist"></div>
    <div class="acts"><button class="btn o" data-x>Done</button></div>`, (v, close) => {
    let saving = null; // a name still on its way when Done is tapped lands before the drinks are drawn again
    const done = async () => { document.activeElement?.blur(); await saving; close(); await loadCatalog(); render(); };
    v.onclick = (e) => { if (e.target === v) done(); };
    v.querySelector('[data-x]').onclick = done;
    v.querySelector('[data-new]').onclick = () => { close(); itemSheet(null, cat); };
    // A QR code for a phone: it opens a page of every drink and snack where a photo can be taken or picked for each.
    v.querySelector('[data-qr]').onclick = async () => {
      let j; try { j = await api('photolink'); } catch (e) { return toast(e.message, true); }
      const q = qrcode(0, 'M'); q.addData(j.url); q.make();
      sheet(`<h2 style="text-align:center">Scan with your phone</h2><div class="qrbox">${q.createSvgTag({ cellSize: 8, margin: 2, scalable: true })}</div>
        <p style="text-align:center;color:var(--muted);margin:calc(10px*var(--tz,1)) 0 0">Tap a drink or snack on your phone and send it a photo. The link works for 3 hours.</p>
        <div class="acts"><button class="btn main" data-x>Done</button></div>`, (w, shut) => { w.querySelector('[data-x]').onclick = () => { shut(); close(); itemsSheet(cat); }; });
    };
    const draw = () => {
      v.querySelector('.itlist').innerHTML = list.map((p) => `<div class="itrow${p.active ? '' : ' off'}"><div class="itname"><button data-ie="${p.id}" aria-label="Photo and more for ${esc(p.name)}">${p.image ? `<img src="${esc(p.image)}" alt="">` : '<i></i>'}</button><textarea data-inm="${p.id}" rows="1" maxlength="40" aria-label="Name" autocomplete="off" enterkeyhint="done">${esc(p.name)}</textarea></div><button class="itpr" data-ipr="${p.id}">${short(p.price_cents)}</button><button class="toggle${p.active ? ' on' : ''}" data-it="${p.id}">${p.active ? 'On' : 'Hidden'}</button></div>`).join('');
      v.querySelectorAll('[data-it]').forEach((b) => b.onclick = async () => {
        tap(); const p = list.find((x) => x.id === b.dataset.it); p.active = !p.active; draw();
        try { await api('item', { id: p.id, active: p.active }); } catch (e) { p.active = !p.active; draw(); toast(e.message, true); }
      });
      // The price circle sets a new price right there.
      v.querySelectorAll('[data-ipr]').forEach((b) => b.onclick = () => { tap(); const p = list.find((x) => x.id === b.dataset.ipr); amountSheet('Price of ' + p.name, p.price_cents, async (c, s) => { if (!s.querySelector('#as').value.trim()) return; list = only((await api('item', { id: p.id, price_cents: c })).items); draw(); }); });
      // Leaving the name saves it. One that is empty or already taken goes back to how it was.
      v.querySelectorAll('[data-inm]').forEach((n) => { const fit = () => { n.style.height = 'auto'; n.style.height = n.scrollHeight + 'px'; }; fit(); n.oninput = fit; // a long name takes a second line
        n.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); n.blur(); } }; n.onchange = () => { const p = list.find((x) => x.id === n.dataset.inm), was = p.name, name = n.value.replace(/\s+/g, ' ').trim();
        if (!name || name === was) return void (n.value = was);
        p.name = name; saving = api('item', { id: p.id, name }).then(() => toast('Name saved'), (e) => { p.name = was; n.value = was; toast(e.message, true); }); }; });
      v.querySelectorAll('[data-ie]').forEach((b) => b.onclick = () => { close(); itemSheet(list.find((x) => x.id === b.dataset.ie), cat); });
    };
    draw();
  });
}
// One drink or snack: name, price, drink or snack, and a photo taken or picked on the tablet (cut square, 800px).
function itemSheet(p, from) {
  let cat = p ? (p.category === 'snacks' ? 'snacks' : 'drinks') : from, photo = null;
  const inp = 'width:100%;padding:calc(12px*var(--tz,1));border:1px solid var(--line);border-radius:0;font-size:calc(16px*var(--tz,1))';
  sheet(`<h2>${p ? 'Change ' + esc(p.name) : from === 'snacks' ? 'New snack' : 'New drink'}</h2>
    <div class="itedit"><button class="itpic" data-pic>${p?.image ? `<img src="${esc(p.image)}" alt="">` : ''}<span>${p?.image ? 'New photo' : 'Photo'}</span></button><input type="file" accept="image/*" hidden>
    <div><label>Name</label><input id="in" maxlength="40" value="${esc(p?.name || '')}" style="${inp}"><label>Price</label><input id="ip" data-num="decimal" inputmode="none" placeholder="0.00" value="${p ? (p.price_cents / 100).toFixed(2) : ''}" style="${inp}">
    <div class="prow" style="margin-top:calc(12px*var(--tz,1))"><button class="chip big" data-c="drinks">Drink</button><button class="chip big" data-c="snacks">Snack</button></div></div></div>
    <div class="acts"><button class="btn o" data-x>Cancel</button><button class="btn main" data-ok>Save</button></div>`, (v, close) => {
    const back = () => { close(); itemsSheet(from); };
    v.onclick = (e) => { if (e.target === v) back(); };
    v.querySelector('[data-x]').onclick = back;
    const chips = () => v.querySelectorAll('[data-c]').forEach((b) => b.classList.toggle('on', b.dataset.c === cat)); chips();
    v.querySelectorAll('[data-c]').forEach((b) => b.onclick = () => { cat = b.dataset.c; chips(); });
    const file = v.querySelector('input[type=file]'), pic = v.querySelector('[data-pic]');
    pic.onclick = () => file.click();
    file.onchange = async () => {
      const f = file.files[0]; if (!f) return;
      try {
        const im = await createImageBitmap(f), side = Math.min(im.width, im.height), c = document.createElement('canvas'); c.width = c.height = 800;
        c.getContext('2d').drawImage(im, (im.width - side) / 2, (im.height - side) / 2, side, side, 0, 0, 800, 800);
        photo = c.toDataURL('image/jpeg', 0.85); pic.innerHTML = `<img src="${photo}" alt=""><span>New photo</span>`;
      } catch { toast('That photo could not be read', true); }
    };
    v.querySelector('[data-ok]').onclick = async () => {
      const name = v.querySelector('#in').value.trim(), price = dollars(v.querySelector('#ip').value || 'x');
      if (!name) return toast('Give it a name', true);
      if (!(price >= 0)) return toast('Give it a price', true);
      const b = v.querySelector('[data-ok]'); b.disabled = true;
      try { await api('item', { id: p?.id, name, price_cents: price, category: cat, ...(photo ? { photo } : {}) }); back(); } catch (e) { b.disabled = false; toast(e.message, true); }
    };
  });
}
// The last circle on the drinks and snacks pages: hide what has run out, bring it back, add something new.
const EDIT_ITEMS = '<button class="itile" id="editItems"><span class="tile edit"><i>edit</i></span></button>';
function drinkRows(items) {
  const row = (it) => { const n = it.name; if (/coconut/i.test(n)) return 1; for (let i = 0; i < DRINK_ROWS.length; i++) if (DRINK_ROWS[i].test(n)) return i; return 3; };
  // Once a drink has been dragged somewhere, the rows are hers: each drink sits where it was put, and a drink added
  // since then goes on the end of the last row.
  const mine = S.catalog?.drink_rows;
  if (mine?.length) {
    const by = new Map(items.map((it) => [it.product_id, it])), rows = mine.map((r) => r.map((k) => by.get(k)).filter(Boolean)).filter((r) => r.length), placed = new Set(mine.flat());
    const rest = items.filter((it) => !placed.has(it.product_id)); if (rest.length) { if (rows.length) rows[rows.length - 1].push(...rest); else rows.push(rest); }
    return `<div class="grid drows">${rows.map((r, i) => `<div class="drow">${r.map(tile).join('')}${i === rows.length - 1 ? EDIT_ITEMS : ''}</div>`).join('') || `<div class="drow">${EDIT_ITEMS}</div>`}</div>`;
  }
  const rows = [[], [], [], []]; items.forEach((it) => rows[row(it)].push(it));
  // Short rows next to each other share a line (five across at most), so the page stays to three rows when it can.
  const live = []; rows.filter((r) => r.length).forEach((r) => { const last = live[live.length - 1]; if (last && last.length + r.length <= 4) last.push(...r); else live.push([...r]); });
  return `<div class="grid drows">${live.map((r, i) => `<div class="drow">${r.map(tile).join('')}${i === live.length - 1 ? EDIT_ITEMS : ''}</div>`).join('') || `<div class="drow">${EDIT_ITEMS}</div>`}</div>`;
}
// Calendar for classes mode: month grids of class dates with how many are booked and here.
function calDates() { return ciGroups().flatMap((g) => g.dates.map((d) => ({ ...d, cls: g.title }))).sort((a, b) => a.starts_at.localeCompare(b.starts_at)); }
async function calLoad() {
  S.calN = S.calN || {};
  const ds = calDates().filter((d) => Date.parse(d.starts_at) > Date.now() - 864e5 * 2).slice(0, 20);
  await Promise.all(ds.map(async (d) => { try { const j = await api('door/guests', { occurrence_id: d.occurrence_id }); const b = j.bookings || []; S.calN[d.occurrence_id] = { n: b.length, here: b.filter((x) => x.checked_in_at).length }; } catch {} }));
  if (S.tab === 'cal') render();
}
function calView() {
  const ds = calDates(); if (!ds.length) return '<div class="page"><h2>Calendar</h2><p style="color:var(--muted)">No classes coming up.</p></div>';
  const byDay = {}; ds.forEach((d) => { const k = new Date(d.starts_at).toLocaleDateString('en-CA', { timeZone: 'America/Denver' }); (byDay[k] = byDay[k] || []).push(d); });
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
  const months = [...new Set(Object.keys(byDay).map((k) => k.slice(0, 7)))].slice(0, 2);
  const month = (ym) => {
    const [y, m] = ym.split('-').map(Number), first = new Date(Date.UTC(y, m - 1, 1)), days = new Date(Date.UTC(y, m, 0)).getUTCDate(), lead = first.getUTCDay();
    const cells = [...Array(lead).fill(''), ...Array.from({ length: days }, (_, i) => `${ym}-${String(i + 1).padStart(2, '0')}`)];
    return `<div class="card calm"><h3>${first.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })}</h3><div class="calg">${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((w) => `<div class="calw">${w}</div>`).join('')}
      ${cells.map((k) => !k ? '<div></div>' : `<div class="cald${k === today ? ' today' : ''}${k < today ? ' past' : ''}"><span class="dn">${+k.slice(8)}</span>${(byDay[k] || []).map((d) => { const c = S.calN?.[d.occurrence_id];
        return `<button class="calc" data-calgo="${d.occurrence_id}" data-calcls="${esc(d.cls)}"><b>${esc(when(d.starts_at, { hour: 'numeric', minute: '2-digit' }).replace(':00', '').replace(/\s?([AP])M/, (_, x) => x.toLowerCase()))}</b><span>${esc(String(d.cls).replace(/^Warehouse\s+/i, ''))}</span>${c ? `<small>${c.n} booked${c.here ? ' · ' + c.here + ' here' : ''}</small>` : ''}</button>`; }).join('')}</div>`).join('')}</div></div>`;
  };
  return `<div class="page"><div class="calwrap">${months.map(month).join('')}</div></div>`;
}
// Check in page: classes and dates across the top, the booked list on the left, walk ins on the right.
function ciGroups() {
  const m = new Map();
  for (const it of (S.catalog?.items || []).filter((i) => i.class_key && i.occurrence_id)) {
    const t = it.class_name.split(' · ')[0];
    if (!m.has(t)) m.set(t, { title: t, photo: it.photo || it.image, dates: [] });
    m.get(t).dates.push(it);
  }
  const gs = [...m.values()]; gs.forEach((g) => g.dates.sort((a, b) => a.starts_at.localeCompare(b.starts_at))); return gs;
}
function ciCur() {
  S.ci = S.ci || { q: '' };
  const gs = ciGroups(), g = gs.find((x) => x.title === S.ci.cls) || gs[0];
  if (g && !S.ci.occ) { const soon = Date.now() - 3 * 3600e3; S.ci.occ = (g.dates.find((d) => Date.parse(d.starts_at) >= soon) || g.dates[g.dates.length - 1]).occurrence_id; }
  return { gs, g };
}
// Phone numbers shown the same way everywhere: 505.555.1234
const fmtPhone = (p) => { const d = String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); return d.length === 10 ? `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6)}` : (p || ''); };
async function ciLoad() {
  const { g } = ciCur(); if (!g || !S.ci.occ) return;
  const occ = S.ci.occ, n = quickGen;
  try { const j = await api('door/guests', { occurrence_id: occ }); if (S.ci.loaded === occ && (n !== quickGen || quickN)) return; if (S.ci.occ === occ) { S.ci.bookings = j.bookings || []; S.ci.loaded = occ; if (S.cat === 'checkin' || S.tab === 'cin') render(); } } catch (e) { toast(e.message, true); }
}
async function ciSearch() {
  const box = document.getElementById('cires'); if (!box) return;
  const q = (S.ci.q || '').trim();
  if (q.length < 2) { box.innerHTML = ''; return; }
  const j = await api('door/search', { q }).catch(() => ({ results: [] }));
  const booked = new Set((S.ci.bookings || []).map((b) => (b.name || '').toLowerCase()));
  box.innerHTML = j.results.map((c) => `<div class="cirow"><div class="n"><b>${esc(c.name || '(no name)')}</b><small>${esc(fmtPhone(c.phone) || c.email || '')}</small>${c.flagged ? '<span class="tag bad">do not admit</span>' : ''}</div>
    ${booked.has((c.name || '').toLowerCase()) ? '<span class="citok">booked</span>' : c.balance > 0 ? `<button class="btn main" data-ciuse="${c.id}">Use token <small>${c.balance} left</small></button>` : `<button class="btn o" data-cisell="${c.id}">Sell drop in</button>`}</div>`).join('') || '<p style="color:var(--muted)">No one found. Add them as new.</p>';
  box.querySelectorAll('[data-ciuse]').forEach((b) => b.onclick = async () => {
    b.disabled = true;
    const r = await api('door/checkin', { customer_id: b.dataset.ciuse, occurrence_id: S.ci.occ, idem: 'ci_' + b.dataset.ciuse + '_' + S.ci.occ }).catch((e) => ({ error: e.message }));
    if (r.error) { b.disabled = false; return toast(r.error, true); }
    toast(`${r.customer?.name || 'Checked in'} · ${r.balance ?? 0} tokens left`); S.ci.q = ''; ciLoad();
  });
  box.querySelectorAll('[data-cisell]').forEach((b) => b.onclick = () => { S.customer = j.results.find((c) => c.id === b.dataset.cisell); addItem('occ:' + S.ci.occ); if (S.tab === 'cin') S.tab = 'buy'; S.cartOpen = true; render(); });
}
function checkinStage() {
  const { gs, g } = ciCur();
  if (!g) return '<div class="grid"><div class="empty">No classes coming up.</div></div>';
  // Past dates of this class, newest first, for looking back at who came.
  const past = (S.catalog?.events || []).filter((e) => e.past && e.class_key && (e.class_name || e.title || '').split(' · ')[0] === g.title).map((e) => ({ occurrence_id: e.id, starts_at: e.starts_at })).sort((a, b) => b.starts_at.localeCompare(a.starts_at));
  const shown = S.ci.past ? past.slice(0, 12) : g.dates.slice(0, 8);
  const d = [...g.dates, ...past].find((x) => x.occurrence_id === S.ci.occ) || g.dates[0];
  const bk = S.ci.loaded === S.ci.occ ? S.ci.bookings || [] : null, here = bk ? bk.filter((b) => b.checked_in_at).length : 0;
  // Same left column of classes as the Classes page; tap one to switch.
  const tiles = gs.map((x) => `<button class="tile${x.title === g.title ? ' sel' : ''}" data-cig="${esc(x.title)}">${x.photo ? `<img src="${esc(x.photo)}" alt="" loading="lazy">` : ''}<span class="shade"><div class="nm">${esc(x.title)}</div></span></button>`).join('');
  return `<div class="stage"><div class="grid narrow">${tiles}</div><div class="cipage">
    <div class="cihead"><div><h2>${esc(g.title)}</h2><div class="dates cidates"><button class="datechip pastchip${S.ci.past ? ' on' : ''}" id="ciPast"><b>${S.ci.past ? 'Coming' : 'Past'}</b></button>${shown.map((x) => `<button class="datechip${x.occurrence_id === S.ci.occ ? ' on' : ''}" data-cid="${x.occurrence_id}"><b>${esc(when(x.starts_at, { month: 'numeric', day: 'numeric' }))}</b><small>${esc(when(x.starts_at, { hour: 'numeric', minute: '2-digit' }))}</small></button>`).join('') || '<span style="color:var(--muted);align-self:center">No past classes yet.</span>'}</div></div>
      <div class="cistats"><div><b>${bk ? bk.length : '…'}</b>booked</div><div><b>${bk ? here : '…'}</b>here</div><div><b>${bk ? bk.length - here : '…'}</b>to come</div></div></div>
    <div class="cicols"><div class="card"><div class="hrow"><h3>Walk in</h3><button class="btn o" id="ciNew" style="margin-left:auto">New person</button></div>
      <input id="ciq" class="search" placeholder="Name, phone or email" autocomplete="off" value="${esc(S.ci.q || '')}" style="width:100%">
      <div id="cires"></div></div>
    <div class="card"><div class="hrow"><h3>Booked for ${esc(when(d.starts_at, { weekday: 'short', month: 'short', day: 'numeric' }))}</h3></div>
      <div class="cigrid">${bk ? bk.map((b) => `<button class="row tapin${b.checked_in_at ? ' isin' : ''}" data-cib="${b.id}" aria-pressed="${!!b.checked_in_at}"><div class="n"><b>${swipe(b.name || 'Walk up', b)}</b><small>${esc(payLabel(viaOf(b)))}</small></div></button>`).join('') || '<p style="color:var(--muted)">No one booked yet. Find walk ins above.</p>' : '<p style="color:var(--muted)">Loading…</p>'}</div></div></div></div></div>`;
}
// Past shows from the night picker: picking one makes it the night everywhere, so its numbers can be looked over.
function pastShowPicker() {
  const card = (e) => `<button class="evcard${e.id === S.eventId ? ' on' : ''}" data-pastpick="${e.id}">${e.flyer ? `<img src="${esc(e.flyer)}" alt="">` : '<div class="noimg"></div>'}<b>${esc(e.title)}</b><small>${esc(when(e.starts_at, { month: 'short', day: 'numeric', year: 'numeric' }))}</small></button>`;
  sheet(`<h2>Past shows</h2><div class="evgrid${[1, 2, 4].includes(S.catalog?.past?.length) ? ' two' : ''}">${(S.catalog?.past || []).map(card).join('')}</div><button class="btn o" id="ppBack" style="width:100%;margin-top:calc(16px*var(--tz,1))">Upcoming shows</button>`, (v, close) => {
    v.querySelectorAll('[data-pastpick]').forEach((b) => b.onclick = () => { close(); pickEvent(b.dataset.pastpick); });
    v.querySelector('#ppBack').onclick = () => { close(); showPicker(); };
  });
}
// Which list a typed name goes on. Only Lief can add to friends and crew. A sparkle name stands with the guests on every show until its tickets are used.
const ADDTO = () => (canBook() ? ['guests', 'friends', 'crew', 'sparkle'] : ['guests', 'sparkle']), addTo = () => (ADDTO().includes(S.addTo) ? S.addTo : 'guests');
const addHint = () => ({ guests: 'Type a guest name to add', friends: "Type a friend's name to add", crew: 'Type a crew name to add', sparkle: 'Type a name to sparkle' })[addTo()].replace(innerWidth < 600 * TZ && !canBook() ? / to (add|sparkle)$/ : '', '');
// Shows the choice without redrawing the bar, so the keyboard stays up.
const addMarks = () => { document.querySelectorAll('[data-qg]').forEach((b) => b.classList.toggle('main', b.dataset.qg === addTo())); document.getElementById('addPlus')?.classList.toggle('main', !!S.addPlus); const f = document.getElementById('gq'); if (f) f.placeholder = addHint(); return f; };
let adding = false;
async function addName() {
  const f = document.getElementById('gq'), name = S.guestQ.trim(), grp = addTo(), show = S.eventId; if (!name || adding) return f?.focus(); if (!S.eventId) return toast('Pick a night at the top first', true);
  adding = true;
  try {
    const had = new Set(S.guests.map((g) => g.id)), j = await api('door/guestadd', { occurrence_id: S.eventId, name, grp, plus: S.addPlus ? 1 : 0 }, 0, 15000); if (j.error) throw new Error(j.error);
    if (S.eventId !== show) return; quickGen++; S.guests = j.guests; S.bookings = j.bookings || S.bookings; if (S.guestQ.trim() === name) { S.guestQ = ''; if (f) f.value = ''; } S.addPlus = false; if (S.addTo === 'sparkle') S.addTo = ''; /* each name gets its own push of sparkle */ if (S.tab !== 'list') return;
    if (S.glView !== 'list') S.glView = null; const fk = 'gl' + (grp === 'sparkle' ? 'guests' : grp); if (S.fold?.[fk]) delete S.fold[fk];
    listAgain(); addMarks(); const g = S.guests.find((x) => !had.has(x.id)) || S.guests.find((x) => x.sparkle_id && x.name.toLowerCase() === name.toLowerCase()); document.querySelector(`[data-gin="${g?.id}"]`)?.scrollIntoView({ block: 'center' }); toast(grp !== 'sparkle' ? name + ' is on the list' : j.here ? name + ' is sparkling' : name + ' will sparkle at the next show');
  } catch (e) { toast(e.message, true); listHad = null; loadGuests(true).catch(() => {}); } finally { adding = false; }
}
// Draws the lists again but leaves the bar with the field alone, so somebody typing keeps the keyboard.
function listAgain() {
  const pg = document.querySelector('.glpage'), t = document.createElement('div'); if (!pg || penOn) return render(); t.innerHTML = VIEWS.list();
  const old = [...pg.children].filter((c) => !c.classList.contains('glbar')); [...t.querySelector('.glpage').children].filter((c) => !c.classList.contains('glbar')).reverse().forEach((c) => pg.prepend(c)); old.forEach((c) => c.remove()); wire(); inkFit();
}
function addGuestSheet(grp) {
  if (!S.eventId) return toast('Pick an event at the top first', true);
  sheet(`<h2>Add to the list</h2><label>Name</label><input id="gn" autocomplete="off"><label>List</label><select id="gg"><option value="guests">Guests</option><option value="sparkle">Sparkle (until they use it)</option>${canBook() ? `<option value="friends">Friends</option><option value="crew">Requiem crew (this night)</option><option value="permanent">Requiem crew (every night)</option>` : ''}<option value="tickets">Paid ticket</option></select>
    <div id="gpw" style="display:none"><label>Paid with</label><select id="gpv"><option value="cash">Cash</option><option value="card">Card</option><option value="venmo">Venmo</option><option value="zelle">Zelle</option><option value="online">Online</option><option value="comp">Comp</option></select></div>
    <label>Plus ones</label><input id="gpl" data-num="int" inputmode="none" maxlength="2" value="0"><label>Phone (optional)</label><input id="gph" data-num="tel" inputmode="none">
    <div class="acts"><button class="btn o" data-x>Cancel</button><button class="btn main" data-ok>Add</button></div>`, (v, close) => {
    v.querySelector('[data-x]').onclick = close;
    const gg = v.querySelector('#gg'); if (grp) gg.value = grp; v.querySelector('#gn').value = S.guestQ.trim(); gg.onchange = () => { v.querySelector('#gpw').style.display = gg.value === 'tickets' ? '' : 'none'; };
    let sent = false;
    v.querySelector('[data-ok]').onclick = async () => {
      if (sent) return; sent = true;
      try { if (gg.value === 'permanent') {
          const nm = v.querySelector('#gn').value.trim(), pl = +v.querySelector('#gpl').value || 0; if (!nm) throw new Error('Add a name.');
          const j = await api('door/guestadd', { occurrence_id: S.eventId, name: nm, grp: 'permanent', plus: pl }); if (j.error) throw new Error(j.error); S.guests = j.guests; S.bookings = j.bookings || S.bookings; S.guestQ = ''; close(); render(); loadGuests(true).catch(() => {}); return toast('Added to every night'); }
        const j = await api('door/guestadd', { occurrence_id: S.eventId, name: v.querySelector('#gn').value, grp: gg.value, plus: +v.querySelector('#gpl').value, phone: v.querySelector('#gph').value, paid_via: gg.value === 'tickets' ? v.querySelector('#gpv').value : null });
        if (j.error) throw new Error(j.error); S.guests = j.guests; S.bookings = j.bookings || S.bookings; S.guestQ = ''; close(); render(); toast(j.here === false ? 'They will sparkle at the next show' : 'Added'); } catch (e) { sent = false; toast(e.message, true); }
    };
  });
}


// Tapping anywhere that isn't a text field puts the keyboard away. It waits for the tap to finish: putting it away
// as the finger lands moves the page under the finger, and the button being tapped never gets its tap.
let typingIn = null;
document.addEventListener('pointerdown', () => { const a = document.activeElement; typingIn = a && /^(INPUT|TEXTAREA)$/.test(a.tagName) ? a : null; }, true);
document.addEventListener('click', (e) => {
  const a = typingIn; typingIn = null;
  if (a && a === document.activeElement && e.target instanceof Element && !e.target.closest('input,textarea,.numpad')) a.blur();
});

// ---------- reader ----------
// The Stripe card reader library starts once per app launch and can't change modes after that.
// Test mode there means a pretend reader (no card is ever read), so it's only turned on when someone
// picks "Use a test reader". Finding the real M2 always starts it in real mode, on either site.
let terminalReady = false, terminalSim = null, terminalServer = null;
async function setupTerminal(simulated = false) {
  if (!NATIVE) return;
  if (terminalReady) {
    if (terminalSim !== simulated || terminalServer !== S.server) throw new Error('Close Requiem all the way and open it again, then connect the reader.');
    return;
  }
  await StripeTerminal.addListener(TerminalEventsEnum.RequestedConnectionToken, async () => {
    try { const j = await api('connection_token', {}); await StripeTerminal.setConnectionToken({ token: j.secret }); }
    catch (e) { await StripeTerminal.setConnectionToken({ token: '' }).catch(() => {}); toast('Reader sign in failed: ' + e.message, true); }
  });
  await StripeTerminal.addListener(TerminalEventsEnum.UnexpectedReaderDisconnect, () => { S.reader = null; render(); toast('Card reader disconnected', true); });
  // The reader drops now and then (sleep, distance). The library gets it back by itself; say so when it does.
  await StripeTerminal.addListener(TerminalEventsEnum.ReaderReconnectSucceeded, () => { if (S.reader) toast('Card reader back'); });
  await StripeTerminal.addListener(TerminalEventsEnum.ReaderReconnectFailed, () => { S.reader = null; render(); toast('Card reader lost. Find reader in Settings connects it again.', true); });
  // A new M2 often has to install an update the first time it connects. It can take a few minutes; keep it close and on.
  await StripeTerminal.addListener(TerminalEventsEnum.StartInstallingUpdate, (u) => { S.readerUpdate = 0; S.readerTo = u?.update?.deviceSoftwareVersion || ''; render(); toast('Updating the card reader' + (S.readerTo ? ' to ' + S.readerTo : '') + '. Keep it on and close by, this can take a few minutes.'); });
  await StripeTerminal.addListener(TerminalEventsEnum.ReaderSoftwareUpdateProgress, (p) => {
    // Only the pill's number changes. Redrawing the whole screen on every tick threw lists back to the top.
    const was = S.readerUpdate; S.readerUpdate = Math.round(((p && (p.progress ?? p)) || 0) * 100);
    if (S.tab === 'gear' || was == null) render();
  });
  await StripeTerminal.addListener(TerminalEventsEnum.FinishInstallingUpdate, () => { S.readerUpdate = null; render(); toast('Card reader updated'); });
  await StripeTerminal.addListener(TerminalEventsEnum.BatteryLevel, (b) => { if (S.reader && b && b.level != null) { S.reader.battery = b.level; S.reader.charging = !!b.charging; if (S.tab === 'gear') render(); } });
  await StripeTerminal.addListener(TerminalEventsEnum.RequestDisplayMessage, (m) => { const el = document.getElementById('st'); if (el && m?.messageType) el.textContent = String(m.messageType).replace(/([A-Z])/g, ' $1').toLowerCase(); });
  // Test mode follows the server: a test key means simulated readers are available.
  // Android starts the reader library once per opening of the app. Starting it again after the screens refresh cuts the reader off
  // from its sign in, so a note that lasts as long as the app is open says it's done.
  const mark = (simulated ? 'sim ' : 'real ') + S.server; let had = ''; try { had = sessionStorage.getItem('rq_term') || ''; } catch {}
  if (DROID && had && had !== mark) throw new Error('Close Requiem all the way and open it again, then connect the reader.');
  if (!DROID || !had) await StripeTerminal.initialize({ isTest: !!simulated });
  try { sessionStorage.setItem('rq_term', mark); } catch {}
  terminalReady = true; terminalSim = !!simulated; terminalServer = S.server;
}
// The one way a reader gets connected: by itself (the last M2, when the app opens or comes back to the front), from the pay screen,
// and from Find reader. Only one search runs at a time. A tap ends a search the app started on its own and starts a fresh one.
let autoBusy = false, stopLook = null;
// Android searches until it is told to stop, so every search ends after 20 seconds here. Ending one makes the library answer
// "canceled by the user", which only means nothing was found. A search cut short by a newer tap answers null and says nothing.
async function lookReaders(locationId, simulated) {
  await StripeTerminal.cancelDiscoverReaders().catch(() => {});
  let t, over = false;
  const halt = new Promise((ok) => { stopLook = (cut) => { over = true; ok(cut ? null : []); }; t = setTimeout(stopLook, 20000, false); });
  const found = StripeTerminal.discoverReaders({ type: TerminalConnectTypes.Bluetooth, locationId, bluetoothScanWaitTime: simulated ? 0 : 6000 })
    .then((r) => r?.readers || [], (e) => { if (over || /cancel/i.test(e?.message || '')) return []; throw e; });
  try { return await Promise.race([found, halt]); } finally { clearTimeout(t); stopLook = null; }
}
const readerOf = (r) => ({ label: r.simulated ? 'Test reader' : r.label || r.deviceType || r.serialNumber || 'Reader', serial: r.serialNumber, battery: r.batteryLevel, sw: r.deviceSoftwareVersion || '', sim: !!r.simulated });
// What Settings and the charge screen say always follows what this tablet really holds: asked when Settings opens and every 15 seconds.
async function syncReader() {
  if (!NATIVE || !terminalReady || autoBusy || document.querySelector('.paysc')) return;
  let r; try { r = (await StripeTerminal.getConnectedReader()).reader || null; } catch { return; }
  if (autoBusy || !!r === !!S.reader) return;
  S.reader = r && readerOf(r); if (r) saveP('lastReader', r.serialNumber || ''); if (S.tab === 'gear' && !locked && !document.querySelector('.veil')) render();
}
setInterval(syncReader, 15000);
async function autoConnect(loud = false, simulated = false) {
  if (!NATIVE || S.reader || !S.token) return;
  if (autoBusy) {
    if (!loud) return; stopLook?.(true);
    for (let i = 0; i < 40 && autoBusy; i++) await new Promise((ok) => setTimeout(ok, 250));
    if (S.reader) return; if (autoBusy) return toast('Still connecting the reader. Give it a minute.');
  }
  const serial = await loadP('lastReader');
  if (!serial && !loud) return;
  autoBusy = true;
  try {
    await setupTerminal(simulated);
    // After the screens refresh the tablet still holds its reader, so that one is taken up again instead of searched for.
    let r = (await StripeTerminal.getConnectedReader().catch(() => null))?.reader;
    if (!r) {
      const loc = (await api('location')).location;
      if (loud) toast(simulated ? 'Starting the test reader…' : 'Looking for readers. Turn the reader on.');
      const seen = await lookReaders(loc, simulated); if (!seen) return;
      const all = seen.filter((x) => !!x.simulated === simulated);
      r = all.find((x) => x.serialNumber === serial) || (loud ? all[0] : null);
      if (!r) return loud && toast('No reader found. Press its button so the lights come on. If another tablet has it, disconnect it there first.', true);
      await StripeTerminal.connectReader({ reader: r, autoReconnectOnUnexpectedDisconnect: true });
    }
    S.reader = readerOf(r);
    await saveP('lastReader', r.serialNumber || '');
    render(); toast('Reader connected'); readBattery();
  } catch (e) { if (loud && !permissionHelp(e)) toast(e.message || 'Could not connect the reader', true); }
  finally { if (!S.reader) await StripeTerminal.cancelDiscoverReaders().catch(() => {}); autoBusy = false; }
}
// Coming back after the tablet slept, or sat behind another app longer than the lock time, asks for a PIN again.
let hiddenAt = 0;
// Start the app over on the newest screens. The installed app asks the site for them as it starts; a browser needs a
// new address to get past its saved copy of the page.
// Reloading to pick up a newer version (or the refresh app button) is not a reason to ask for the PIN again: when the
// screen was open at that moment, a note is left that the page coming up reads once, within half a minute.
async function reloadApp() {
  try { sessionStorage.removeItem('rq_local'); } catch {}
  if (!locked && S.token) await saveP('openUntil', String(Date.now() + 30000)).catch(() => {});
  try { sessionStorage.setItem('rq_tab', S.tab); } catch {}
  if (NATIVE) location.reload(); else location.replace(location.pathname + '?fresh=' + Date.now());
}
// The installed app picks up new screens by itself when it comes back from the background, as long as no sale is under way.
// In a browser the page reads the version it is running off its own stylesheet, so a saved old copy knows it is old. It
// starts over once per new version, never in a loop.
const webV = Number(document.querySelector('link[href*=".css?v="]')?.href.split('v=')[1]) || 0;
// A sale is under way when anything is in the cart beyond the one ticket every sale starts with, or when a customer or pop up screen is open.
// Only the ticket every sale starts with is in the cart, and nobody has touched it.
const untouched = () => S.cart.length === 1 && !!S.cart[0].auto && S.cart[0].qty === 1 && !S.customer && !S.discount;
const midSale = () => tour || waiting > 0 || S.cart.length > 1 || S.cart.some((l) => l.qty > 1 || l.product_id !== S.flyerFor) || !!S.customer || !!S.discount || !!document.querySelector('.veil,.custscreen,.lockcover');
// The push writes its number (RQ_V) and the stylesheet into this file, so code and looks always belong together. A page opened in the seconds a
// push takes to spread can still be handed the version before under the new number. Nothing starts over for a version until its code is really out,
// and code that finds itself older than the page asked for keeps asking for the right one until it is.
const codeV = typeof RQ_V === 'number' ? RQ_V : 0, pageV = () => webV || window.__remote || 0;
async function codeOut(v) {
  const src = document.querySelector('script[src*=".js?v="]')?.src; if (!src || !codeV) return true;
  try { return Number((await (await fetch(src.replace(/v=\d+/, 'v=' + v), { cache: 'reload' })).text()).match(/^const RQ_V=(\d+)/)?.[1]) >= v; } catch { return false; }
}
async function lateCode() {
  if (!codeV || codeV >= pageV()) return;
  if (!midSale() && await codeOut(pageV()) && !midSale()) return reloadApp(); setTimeout(lateCode, 10000);
}
async function freshCheck(asked) {
  if (midSale()) return;
  try {
    // In a browser, what counts is what this very page would load if it was opened now, so the page itself is asked, live and test alike.
    if (!NATIVE) {
      const v = Number(((await (await fetch(location.pathname + '?check=' + Date.now(), { cache: 'no-store' })).text()).match(/\bV = '(\d+)'/) || [])[1]);
      if (webV && v > webV && !midSale() && (asked || sessionStorage.getItem('rq_tried') !== String(v)) && await codeOut(v) && !midSale()) { sessionStorage.setItem('rq_tried', v); await reloadApp(); return true; }
      return;
    }
    const j = await (await fetch(S.server + '/requiem/version.json', { cache: 'no-store' })).json();
    if (window.__remote && j?.v > window.__remote && !(j.shell > 1) && !midSale() && await codeOut(j.v) && !midSale()) { await reloadApp(); return true; }
  } catch {}
}
// Number pad. Any field that takes a number (an amount, a count, a phone number) is marked data-num and never brings
// up the tablet's keyboard. Tapping it drops this pad in right under the field; tapping anywhere else puts it away.
// It types at the end of the field and tells the field it changed, so everything that listens to typing still works.
// Each field remembers (in typed) what it held the last time someone typed in it. A number that got there another way
// (it was already set, or a quick amount was tapped) is replaced by the first digit, not added to.
let numFor = null;
const numPad = document.createElement('div'); numPad.className = 'numpad';
function numOpen(i) {
  if (numFor === i && numPad.isConnected) return;
  numFor = i; const mode = i.dataset.num;
  numPad.innerHTML = [1, 2, 3, 4, 5, 6, 7, 8, 9, mode === 'decimal' ? '.' : '', 0, '⌫'].map((k) => (k === '' ? '<span></span>' : `<button type="button" data-nk="${k}">${k}</button>`)).join('');
  (i.closest('.assplit') || i).insertAdjacentElement('afterend', numPad);
}
function numClose() { numFor = null; numPad.remove(); }
numPad.addEventListener('pointerdown', (e) => e.preventDefault()); // the field keeps the cursor
numPad.addEventListener('click', (e) => {
  const k = e.target.dataset?.nk, i = numFor; if (k == null || !i) return;
  tap(); let v = i.value; const mode = i.dataset.num;
  if (k !== '⌫' && mode !== 'tel' && v !== (i.typed || '')) v = '';
  if (k === '⌫') v = v.slice(0, -1);
  else if (k === '.') { if (!v.includes('.')) v = (v || '0') + '.'; }
  else if (mode === 'decimal' ? !/\.\d\d$/.test(v) && v.replace('.', '').length < 7 : v.length < (mode === 'tel' ? 15 : Number(i.maxLength) > 0 ? i.maxLength : 4)) v = mode !== 'tel' && v === '0' ? k : v + k;
  i.value = i.typed = v; i.dispatchEvent(new Event('input', { bubbles: true }));
});
document.addEventListener('input', (e) => { if (e.isTrusted && e.target.matches?.('input[data-num]')) e.target.typed = e.target.value; });
document.addEventListener('focusin', (e) => { if (e.target.matches?.('input[data-num]')) numOpen(e.target); else if (e.target.matches?.('input,textarea,select')) numClose(); });
// A tap on a field that already has the cursor opens the pad too. A tap anywhere else puts the pad away, but only once
// that tap has done its job: the pad sits above the sheet's buttons, so taking it away as the finger lands would slide
// Set out from under the finger.
document.addEventListener('click', (e) => { if (e.target.matches?.('input[data-num]')) numOpen(e.target); else if (numFor && !numPad.contains(e.target) && !e.target.closest?.('.veil .acts')) numClose(); });
// Keyboard: Enter does what the main button on screen does (save, set, add, apply, confirm), and a PIN pad takes
// typed digits, backspace and Enter. A field that already handles Enter itself is left alone.
document.addEventListener('keydown', (e) => {
  const t = e.target instanceof Element ? e.target : null, tag = t?.tagName;
  if (locked && /^(INPUT|TEXTAREA)$/.test(tag || '')) { e.preventDefault(); return t.blur(); }
  if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || tag === 'TEXTAREA' || tag === 'SELECT') return;
  // Locked: keys only reach the PIN pad, never a form left open behind it.
  const veil = locked ? document.querySelector('.lockcover') : [...document.querySelectorAll('.veil')].pop(), scope = veil || document;
  const pad = scope.querySelector('.keys');
  if (pad && tag !== 'INPUT') {
    const k = /^\d$/.test(e.key) ? e.key : e.key === 'Backspace' ? '⌫' : e.key === 'Enter' ? '→' : null;
    const b = k && [...pad.querySelectorAll('[data-k]')].find((x) => x.dataset.k === k);
    if (b) { e.preventDefault(); b.click(); }
    return;
  }
  if (e.key !== 'Enter' || t?.onkeydown || tag === 'BUTTON') return;
  const go = veil ? veil.querySelector('.acts [data-ok], .acts .btn.main')
    : document.querySelector('.paysc') ? document.querySelector('#confirmPay')
    : document.querySelector('.paydrawer') ? document.querySelector('.paydrawer [data-pgo]')
    : t?.id === 'gq' ? document.querySelector('[data-qg].main') : null;
  if (go && !go.disabled) { e.preventDefault(); go.click(); }
});
// Anything that opens in place (the pay drawer, a refund question, "unpay?", a ticket sales list) closes when you
// tap somewhere else. It runs after the tapped thing's own handler, so a tap on another button still does its job.
// While a name's delete circle is up, a tap anywhere else only puts it away: nothing under the finger gets checked in or opened.
let delSwallow = 0;
// Holding the – on a list turns on its delete mode (Lief only). It ends with a tap on done, after 10 seconds without a touch, or on the way to another screen.
let askAt = 0, delHold = 0, delFrom = null, delIdle = 0, holdSkip = false;
const delOff = () => { clearTimeout(delIdle); if (!S.delMode) return; S.delMode = null; S.delAsk = null; render(); };
const delStay = () => { clearTimeout(delIdle); delIdle = setTimeout(delOff, 10000); };
document.addEventListener('pointerdown', (e) => {
  holdSkip = false; clearTimeout(delHold); if (S.delMode) delStay();
  const f = e.target instanceof Element && e.target.closest('.glcols .hrow')?.querySelector('[data-fold]'); if (!f || S.delMode || !e.isPrimary || e.button) return;
  const r = f.getBoundingClientRect(); if (e.clientX < r.right - 80) return;
  delFrom = [e.clientX, e.clientY]; const k = f.dataset.fold.slice(2);
  delHold = setTimeout(() => { tap(); holdSkip = true; if (!canBook()) return toast('Only Lief can delete names from a list'); if (!S.guests.some((g) => delList(g) === k)) return toast(k === 'tickets' ? 'Bought tickets can\'t be deleted here' : 'No names here to delete'); S.delMode = k; S.delAsk = null; S.fold = { ...(S.fold || {}), ['gl' + k]: false }; delStay(); render(); }, 500);
}, true);
document.addEventListener('pointermove', (e) => { if (delFrom && Math.hypot(e.clientX - delFrom[0], e.clientY - delFrom[1]) > 12) { clearTimeout(delHold); delFrom = null; } }, true);
['pointerup', 'pointercancel'].forEach((k) => document.addEventListener(k, () => { clearTimeout(delHold); delFrom = null; }, true));
document.addEventListener('contextmenu', (e) => { if (e.target instanceof Element && e.target.closest('.glcols .hrow')) e.preventDefault(); });
document.addEventListener('click', (e) => { if (holdSkip) { holdSkip = false; e.stopPropagation(); e.preventDefault(); } else if (S.delMode && e.target instanceof Element && e.target.closest('.delmode .hrow')) { e.stopPropagation(); tap(); delOff(); } }, true);
// With tooltips on, a tap closes them and does nothing else, but a drag still scrolls the page under them.
let tipTap = null;
const tipEnd = (e) => { if (!tipTap) return; const still = Math.hypot(e.clientX - tipTap[0], e.clientY - tipTap[1]) < 10; tipTap = null; e.stopPropagation(); delSwallow = Date.now() + 400; if (still && e.type === 'pointerup') { S.tipsOpen = false; clearTimeout(swallowDraw); swallowDraw = setTimeout(render, 400); } };
['pointerup', 'pointercancel'].forEach((k) => document.addEventListener(k, tipEnd, true));
document.addEventListener('pointerdown', (e) => {
  if (S.tipsOpen && !S.delAsk && !S.payDel && !(e.target instanceof Element && e.target.closest('#tipsBtn'))) { tipTap = [e.clientX, e.clientY]; return e.stopPropagation(); }
  // A press anywhere outside the list being deleted from ends its delete mode, and does nothing else.
  const away = S.delMode && e.target instanceof Element && !e.target.closest('.delmode'); if (away) { clearTimeout(delIdle); S.delMode = null; holdSkip = true; }
  if (!(away || S.delAsk || S.payDel || S.tipsOpen) || (e.target instanceof Element && e.target.closest('[data-gdel],[data-pdel],[data-gask],.delmode .hrow,#tipsBtn'))) return;
  // The redraw waits for the finger to lift, so the press can't land on whatever is drawn in its place.
  e.stopPropagation(); e.preventDefault(); S.delAsk = null; S.payDel = null; if (S.tipsOpen) S.tipsOpen = false; delSwallow = Date.now() + 800; swallowDraw = setTimeout(render, 800);
}, true);
let swallowDraw = 0;
['pointerup', 'click'].forEach((k) => document.addEventListener(k, (e) => { if (Date.now() < delSwallow) { e.stopPropagation(); e.preventDefault(); if (k === 'click') { delSwallow = 0; clearTimeout(swallowDraw); render(); } } }, true));
document.addEventListener('click', (e) => {
  const t = e.target; if (!(t instanceof Element) || t.closest('.veil,.keys,.lockcover')) return;
  let ch = false;
  if (S.payOpen && !t.closest('.paydrawer,[data-pv],[data-pp],#payDjs')) { S.payOpen = null; ch = true; }
  if (S.unpayAsk && !t.closest('[data-punpay]')) { S.unpayAsk = null; ch = true; }
  // The refund button has already been swapped for the question by now, so go by where the tap landed, not by what is still on the page.
  if (S.refundAsk && !e.composedPath().some((n) => n.id === 'saleRes')) { S.refundAsk = null; ch = true; }
  if (S.roleAsk && !t.closest('[data-rmrole]')) { S.roleAsk = null; ch = true; }
  if (S.testAsk && !t.closest('[data-tdata]')) { S.testAsk = null; ch = true; }
  if (S.roleAdd && !t.closest('#roleAdd,.rolein')) { S.roleAdd = false; ch = true; }
  if (ch && !document.querySelector('.veil')) render();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') { hiddenAt = Date.now(); return; }
  if (hiddenAt && Date.now() - hiddenAt > (S.lockSecs || 30) * 1000) lock();
  keepUp(); // behind the lock this waits for the PIN
  if (!S.server.includes('requiem-test')) autoConnect(false);
});

// The iPad asks for location and Bluetooth once each. After a "don't allow" it never asks again, so when the
// reader search fails over one of them this sheet explains and opens Requiem's own page in the iPad's Settings.
function permissionHelp(e) {
  if (DROID && /location/i.test(e?.message || '')) { readLoc().then(() => locSheet(e.message)); return true; }
  if (!NATIVE || !/iPad|iPhone|Macintosh/.test(navigator.userAgent) || !/location|bluetooth|permission|authoriz/i.test(e?.message || '')) return false;
  sheet(`<h2>The reader needs two switches</h2><p style="color:var(--muted)">Location and Bluetooth both have to be on for Requiem. The iPad only asks once, so after a "don't allow" the switches live in Settings.</p>
    <p style="color:var(--muted);font-size:calc(13px*var(--tz,1))">${esc(e.message || '')}</p>
    <div class="acts"><button class="btn o" data-x>Not now</button><button class="btn main" data-ok>Open Settings</button></div>`, (v, close) => {
    v.querySelector('[data-x]').onclick = close;
    v.querySelector('[data-ok]').onclick = () => { close(); window.location.href = 'app-settings:'; };
  });
  return true;
}

// ---------- loading ----------
// The test register only: every show opened on it gets a packed, half finished night of made up people, sales, pay and
// crew, once per show, so every section is full and has something left to do. Names are invented.
const practiced = new Set();
// The made up people live on the test register's own page, not in here, so the live app never carries them.
const FAKE = (TEST && window.RQ_NAMES) || { big: [], tix: [], crew: [], rip: [], pin: '' };
async function practiceNight(id) {
  if (!TEST || !id || S.catalog?.blank || practiced.has(id) || [...(S.catalog?.events || []), ...(S.catalog?.past || [])].find((e) => e.id === id)?.class_key) return;
  practiced.add(id);
  const kind = (all, g) => all.filter((x) => x.grp === g);
  // Several at a time, so a couple hundred people take seconds.
  const each = async (list, fn) => { const q = [...list]; await Promise.all(Array.from({ length: 8 }, async () => { while (q.length) await fn(q.shift()).catch(() => {}); })); };
  let books = 0;
  const load = async () => { const j = await api('door/guests', { occurrence_id: id }); books = (j.bookings || []).length; return j.guests || []; };
  let all = await load(); const short = 204 - kind(all, 'tickets').length - books;
  if (short <= 0) return;
  toast('Filling in a practice night. Give it half a minute.');
  const used = new Set(all.map((g) => g.name.toLowerCase())), fresh = (l) => l.filter((n) => !used.has(n.toLowerCase()) && used.add(n.toLowerCase())), names = fresh(FAKE.tix), listed = fresh(FAKE.big);
  // Cash at the door is rung up as real sales on the test server, so those come out the way live lists them: no name, already in.
  // A show that is over has no tickets left to ring up, so its list is all people who paid ahead.
  const sold = (S.catalog.items || []).filter((i) => i.category === 'tickets' && i.occurrence_id === id && !i.max_cents), door = sold.find((i) => /door/i.test(i.name)) || sold[0], cash = door ? 40 : 0;
  await each(Array.from({ length: cash }, () => 1), (qty) => api('order', { method: 'cash', ctx: 'show:' + id, lines: [{ product_id: door.product_id, qty }] }));
  await each(names.slice(0, short - cash).map((name, i) => ({ name, grp: 'tickets', plus: 0, paid_via: i % 9 === 4 ? 'venmo' : 'online' })), (g) => api('door/guestadd', { occurrence_id: id, ...g }));
  await each(listed.slice(0, 12).map((name, i) => ({ name, grp: 'guests', plus: i % 3 ? 0 : 1 })), (g) => api('door/guestadd', { occurrence_id: id, ...g }));
  // Most of them have come through the door.
  all = await load();
  const part = (g, share) => kind(all, g).filter((x, i) => !x.checked_in_at && i % 10 < share * 10);
  await each([...part('tickets', 0.4), ...part('guests', 0.5), ...part('friends', 0.6), ...part('permanent', 0.7), ...part('crew', 0.7)], (g) => api('door/guestin', { guest_id: g.id, plus_in: Math.min(g.plus || 0, 1) }));
  const sh = await api('show/' + id), had = (sh.roles || []).filter((r) => r.people && !/^(door|security)$/i.test(r.role));
  await api('show/' + id, { roles: [...had.map((r) => `${r.role}: ${r.people}`), ...FAKE.crew.slice(0, 2).map((n, i) => ['Door: ', 'Security: '][i] + n)].join('\n') });
  // The first artist is paid, the next person has an amount waiting, everyone else is still blank.
  let m = await api('money/' + id);
  if (!m.drawer.entries.length) for (const [k, cents, note] of [['start', 20000, ''], ['out', 2000, 'ice']]) await api('drawer/' + id, { kind: k, cents, note });
  for (const x of m.suggest.filter((y) => !y.open).slice(0, 2)) m = await api('payout/' + id, { name: x.name, role: x.role });
  const rows = [...m.payouts].sort((a, b) => /^artist/i.test(b.role || '') - /^artist/i.test(a.role || ''));
  if (rows[0]) { await api('payout/' + rows[0].id, { amount_cents: 15000 }); if (!rows[0].paid_at) await api('payout/' + rows[0].id, { paid: true, method: 'cash', by: FAKE.crew[0] || '' }); }
  if (rows[1]) await api('payout/' + rows[1].id, { amount_cents: 10000 });
  // Bar sales for the transactions list.
  const bar = (S.catalog.items || []).filter((i) => i.category === 'drinks');
  await each(Array.from({ length: 14 }, (_, i) => ({ product_id: bar[i % bar.length]?.product_id, qty: 1 + (i % 3) })).filter((l) => l.product_id), (l) => api('order', { method: 'cash', ctx: 'show:' + id, lines: [l] }));
  // A few card sales with a tip, through the pretend reader, one after another as a real one would.
  for (const tip of bar.length ? [100, 200, 500, 200, 100, 300] : []) try {
    const o = await api('order', { method: 'card', ctx: 'show:' + id, tip_cents: tip, lines: [{ product_id: bar[tip / 100 % bar.length].product_id, qty: 2 }] });
    await api('sim/start', { order_id: o.order_id, device: simDev }); await api('sim/tap', { device: simDev });
    for (let i = 0; i < 6; i++) try { await api('complete', { order_id: o.order_id }); break; } catch { await new Promise((ok) => setTimeout(ok, 700)); }
  } catch { break; }
  await api('test/data', { night: id }).catch(() => {});
  if (S.eventId === id) { S.guests = []; S.show = null; S.money = null; loadTab(); }
}
// Signed in, but the shows never came: the page says so, has a Try again, and tries by itself every 15 seconds.
const noListCard = () => `<div class="nolist" role="alert"><h2>${navigator.onLine === false ? 'No internet' : "Can't reach the list"}</h2><p>${navigator.onLine === false ? 'Check the wifi. ' : ''}It keeps trying by itself.</p><button class="btn main" id="listAgain">Try again</button></div>`;
let askBusy = false;
async function askAgain(quiet) {
  if (askBusy || !S.token) return; askBusy = true; const b = document.getElementById('listAgain'); if (b && !quiet) { b.disabled = true; b.textContent = 'Trying…'; }
  try { await loadCatalog(); loadTab(); if (!S.info) api('info').then((j) => { S.info = S.info || j; }).catch(() => {}); } catch (e) { S.noList = e.message; if (!locked) render(); } finally { askBusy = false; }
}
setInterval(() => { if (S.noList && !S.catalog && document.visibilityState === 'visible') askAgain(true); }, 15000);
// The moment a show starts its ticket goes from the online price to the door price, so the prices are read again right then:
// as soon as no sale is being worked on, and not five minutes later.
let turnAt = 0, turning = false;
setInterval(async () => {
  if (!turnAt || Date.now() < turnAt || turning || locked || !S.token || (S.cart.length && !untouched()) || document.querySelector('.veil,.paysc') || /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '') || Date.now() - lastTouch < 1000) return;
  turning = true; try { await loadCatalog(); } catch {} turning = false;
}, 2000);
let catAt = 0; // when the shows and prices were last read
function keepSale(had) {
  let moved = 0; const own = untouched();
  for (const l of S.cart) {
    if (l.price_cents != null) continue; // a sliding scale amount somebody chose
    const old = had.find((i) => i.product_id === l.product_id), it = S.catalog.items.find((i) => i.product_id === l.product_id) || (old?.category === 'tickets' ? S.catalog.items.find((i) => i.category === 'tickets' && i.occurrence_id === old.occurrence_id && !i.max_cents) : null);
    if (!it || it.max_cents) continue; if (it.price_cents !== l.unit) moved = it.price_cents;
    if (S.flyerFor === l.product_id) S.flyerFor = it.product_id;
    Object.assign(l, { key: lineKey(it, null), product_id: it.product_id, name: it.name.replace((it.event || '') + ' · ', ''), unit: it.price_cents, taxable: it.taxable });
  }
  for (let i = S.cart.length - 1; i > 0; i--) { const at = S.cart.findIndex((l) => l.key === S.cart[i].key); if (at < i) { S.cart[at].qty += S.cart[i].qty; S.cart.splice(i, 1); } }
  if (moved && !own) toast(`The price is ${money(moved)} now`, true);
}
// An app left open looks for a newer version and newer prices when it comes back to the front, after the PIN and on the way to review.
async function keepUp(age = 20000) {
  if (!calm() || document.querySelector('.custscreen,.paysc')) return; if (await freshCheck()) return;
  if (Date.now() - catAt > age && calm() && !document.querySelector('.custscreen,.paysc')) { try { await loadCatalog(); } catch {} }
}
async function loadCatalog() {
  const got = await Promise.race([api('catalog'), new Promise((_, no) => setTimeout(() => no(new Error(noAnswer())), 20000))]), had = S.catalog?.items || [];
  for (const i of got.items || []) if (i.category === 'tickets') i.name = atDoor(i.name);
  S.catalog = got; S.noList = ''; catAt = Date.now();
  turnAt = Math.min(...(S.catalog.events || []).map((e) => Date.parse(e.starts_at)).filter((t) => t > Date.now())) + 2000; // the next show to start (never, when there's none)
  // A sale that is open keeps up too: an old price changes to the new one, a ticket no longer sold here to the one that is.
  keepSale(had);
  if (untouched() && !S.catalog.items.some((i) => i.product_id === S.cart[0].product_id)) { S.cart = []; S.oneIn = false; S.flyerFor = null; }
  // Past shows ride along so a past night can be picked to look back at its list, line up and cash.
  S.catalog.events = [...(S.catalog.events || []), ...(S.catalog.past || []).map((e) => ({ ...e, kind: 'event', past: true })), ...(S.catalog.past_classes || []).map((e) => ({ ...e, past: true }))];
  // A show from an earlier night (18 hours past its start, or the next show starts within 6 hours) gives way to the next one, unless it was picked by hand.
  const cur = S.catalog.events.find((e) => e.id === S.eventId);
  const nextUp = S.catalog.events.filter((e) => !e.past && e.kind === 'event').map((e) => Date.parse(e.starts_at)).sort((a, b) => a - b)[0];
  if (!cur || (cur.past && !pickedPast && (Date.now() - Date.parse(cur.starts_at) > 18 * 3600e3 || nextUp - Date.now() < 6 * 3600e3))) {
    const evs = S.catalog.events.filter((e) => !e.past), soon = evs.find((e) => e.kind === 'event') || evs[0];
    if ((soon?.id || null) !== S.eventId) { S.guests = []; S.bookings = []; S.tixCash = 0; S.show = S.money = S.sales = null; if (untouched()) { S.cart = []; S.oneIn = false; } }
    S.eventId = soon?.id || null; if (S.eventId) saveP('event', S.eventId);
  }
  // The test register opens on the last show that happened, so there is always a finished night to work with.
  const glow = TEST && !handPicked && (S.catalog.events.find((e) => !e.class_key && /glow/i.test(e.title)) || S.catalog.past?.[0]);
  if (glow) { S.eventId = glow.id; practiceNight(S.eventId).then(loadGuests).then(() => render()).catch(() => {}); }
  render();
}
// After a run of check ins the list is read again to catch up. Redrawing the page then would land under a finger
// that is still tapping names, so when the same people are still on it only the marks and the counts are brought
// up to date in place. Anyone added or gone in the meantime means a normal redraw.
// How many are in, straight from the names in hand: the circle at the top, the number on each list and the ones on a class.
function tapCounts() {
  const put = (el, v) => { if (el && el.textContent !== String(v)) el.textContent = v; }, here = (a) => a.reduce((n, g) => n + (g.checked_in_at ? 1 : 0) + (g.plus_in || 0), 0);
  const pg = document.querySelector('.glpage'), all = pg ? [...S.guests, ...S.bookings.map((b) => ({ grp: 'tickets', checked_in_at: b.checked_in_at }))] : [];
  if (pg) put(pg.querySelector('[data-glv="in"] b'), here(all));
  if (pg) for (const k of ['tickets', 'guests', 'friends', 'crew']) { const of = all.filter((g) => (k === 'crew' ? g.grp === 'permanent' || g.grp === 'crew' : g.grp === k)); if (of.length) put(pg.querySelector(`.gl-${k} .glcnt`), here(of) + ' / ' + of.reduce((n, g) => n + 1 + (g.plus || 0), 0)); }
  dsSync();
  const ci = document.querySelectorAll('.cistats b'), bk = S.ci?.bookings || []; if (ci.length === 3 && S.ci.loaded === S.ci.occ) [bk.length, here(bk), bk.length - here(bk)].forEach((v, i) => put(ci[i], v));
}
// Somebody new on the list (or gone) needs a real redraw, which waits for a gap between taps so no name moves under a finger.
let listT = 0, listAt = 0;
function listLater() {
  clearTimeout(listT); if (S.tab !== 'list' || locked) return void (listAt = 0);
  if (penOn || document.querySelector('.veil') || Date.now() - lastTouch < (listAt && Date.now() - listAt > 15000 ? 900 : 2500)) { listAt ||= Date.now(); listT = setTimeout(listLater, 400); return; }
  listAt = 0; if (document.activeElement?.id === 'gq') listAgain(); else render();
}
function softList() {
  if (penOn) return listLater();
  const pg = document.querySelector('.glpage'); if (!pg || S.tab !== 'list') return render();
  const t = document.createElement('div'); t.innerHTML = VIEWS.list();
  const id = (el) => el.dataset.gin || el.dataset.gundo || el.dataset.bin || el.dataset.bout || el.dataset.gplus + ':' + el.dataset.pi;
  let moved = !t.querySelector('.dsline') !== !pg.querySelector('.dsline');
  for (const sel of ['.tapin', '.plusbtn']) {
    const a = [...t.querySelectorAll(sel)], b = [...pg.querySelectorAll(sel)], at = new Map(b.map((x) => [id(x), x]));
    if (a.length !== b.length || a.some((x, i) => id(x) !== id(b[i]))) moved = true;
    a.forEach((x) => { const o = at.get(id(x)); if (!o) return; o.classList.toggle('isin', x.classList.contains('isin')); if (x.ariaPressed) o.ariaPressed = x.ariaPressed; const m = x.querySelector('.mk'), n = o.querySelector('.mk'); if (m && n) n.dataset.ink = m.dataset.ink; });
  }
  dsSync();
  for (const sel of ['.stat b', '.glcnt']) { const a = [...t.querySelectorAll(sel)], b = [...pg.querySelectorAll(sel)]; if (a.length === b.length) a.forEach((x, i) => { b[i].textContent = x.textContent; }); }
  inkFit(pg);
  if (moved) listLater(); else { clearTimeout(listT); listAt = 0; }
}
// Each full list comes with its version. The quiet look every 15 seconds sends that along, and while nothing has changed
// anywhere the answer is one word. Every three minutes it reads the whole list anyway.
let listHad = null;
async function loadGuests(soft, look) { if (!S.eventId) return; if (!soft && quickN) await Promise.all(Object.values(quickQ)); const g = quickGen, id = S.eventId, had = look && listHad?.id === id && S.guests.length + S.bookings.length && Date.now() - listHad.t < 180000 ? listHad.mark : undefined, j = await api('door/guests', { occurrence_id: id, mark: had, shared: look ? true : undefined }); if (S.eventId !== id || j.same) return;
  if (g !== quickGen || quickN) return soft ? undefined : loadGuests(); // someone was tapped while this was on its way, so it is already out of date; the next one follows
  listHad = j.mark ? { id, mark: j.mark, t: Date.now() } : null; S.guests = j.guests || []; S.bookings = j.bookings || []; S.tixCash = j.tix_cash || 0; S.permanent = j.permanent || []; S.inkSync = [...S.guests, ...S.bookings].some((x) => 'stroke' in x); if (S.tab === 'list') (soft ? softList : render)(); }
// Pull down from the top of any page to load it again: the catalog (shows, tickets, prices) and whatever the open
// tab shows. Only starts when the page under the finger is already scrolled to its top and nothing is open over it.
let pullY = null, pullX = 0, pullEl = null;
const pullBar = () => document.getElementById('pullbar') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'pullbar', textContent: 'refresh' }));
document.addEventListener('touchstart', (e) => {
  pullY = null;
  if (locked || !S.token || e.touches.length !== 1 || e.target.closest('.veil,.sheet,.lockcover,.tour,input,textarea,.cart')) return;
  for (let el = e.target; el && el !== document.body; el = el.parentElement) if (el.scrollTop > 0) return;
  pullY = e.touches[0].clientY; pullX = e.touches[0].clientX; pullEl = pullBar(); pullEl.classList.remove('rest');
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  if (pullY == null) return;
  const d = e.touches[0].clientY - pullY;
  if (Math.abs(e.touches[0].clientX - pullX) > Math.max(12, d)) { pullY = null; pullEl.style.transform = ''; pullEl.classList.remove('go'); return; } // a sideways swipe
  // Only the circle comes down: the page itself stays put instead of stretching with the finger.
  if (d > 0 && e.cancelable) e.preventDefault();
  pullEl.style.transform = `translate(-50%,${Math.min(90, Math.max(0, d * 0.6)) - 72}px)`; pullEl.classList.toggle('go', d > 110);
}, { passive: false });
document.addEventListener('touchend', async () => {
  if (pullY == null) return;
  const go = pullEl.classList.contains('go'), el = pullEl; pullY = null;
  // The circle lingers a moment after the finger lifts (through the reload when there is one), then slides away.
  const away = () => { el.classList.add('rest'); el.style.transform = ''; el.classList.remove('go'); };
  if (!go) return setTimeout(away, 250);
  // All three go out together: is there a newer app (it loads here unless a sale is in the cart), the shows, and this tab.
  try { if (await freshCheck(true)) return; sqMark = sqMark && over() ? '' : sqMark; await Promise.all([loadCatalog(), loadTab(), sqPoll()]); render(); toast('Refreshed'); } catch (e) { toast(e.message, true); }
  setTimeout(away, 200);
});
// The app keeps itself current while it sits open. The guest list catches up every 15 seconds (other tablets' check
// ins, new ticket buyers, names added from a phone) by updating marks and counts in place, so nothing moves under a
// finger. Every 5 minutes, when nobody has touched the screen for a bit and no sale is open, it also looks for new
// shows and prices and for a newer version of the app.
let lastTouch = 0;
// A button on Settings lights up under the finger, and for a blink after a quick tap.
document.addEventListener('pointerdown', (e) => {
  const b = e.target instanceof Element && e.target.closest('.page.gear button'); if (!b || b.disabled) return;
  b.classList.add('lit'); const off = () => { removeEventListener('pointerup', off, true); removeEventListener('pointercancel', off, true); setTimeout(() => b.classList.remove('lit'), 180); };
  addEventListener('pointerup', off, true); addEventListener('pointercancel', off, true);
}, true);
document.addEventListener('pointerdown', () => { lastTouch = Date.now(); }, true);
const calm = () => !locked && S.token && document.visibilityState === 'visible' && !document.querySelector('.veil') && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
const typing = () => !locked && S.token && document.visibilityState === 'visible' && document.activeElement?.id === 'gq' && !document.querySelector('.veil');
setInterval(() => { if ((calm() || typing()) && S.tab === 'list' && !quickN && !over()) loadGuests(true, true).catch(() => {}); }, 15000);
setInterval(() => { if (Date.now() - lastTouch > 8000) keepUp(0); }, 300000);
async function loadTab(once) {
  const id = S.eventId, had = seen, page = id + S.tab, past = over() && /^(list|sell|show|sales|money)$/.test(S.tab); // an answer for a show that is no longer the one on screen is dropped
  if (once && past && had.has(page)) { if (S.refundAsk) { S.refundAsk = null; render(); } return; }
  try {
    if (S.tab === 'gear') { syncReader().then(readBattery); readLoc(); }
    if (S.tab === 'list') await loadGuests();
    if (S.tab === 'sell' && (S.catalog?.events || []).some((e) => e.id === S.eventId && e.past)) { await loadGuests(); render(); }
    if (S.tab === 'cin') ciLoad();
    if (S.tab === 'cal') calLoad();
    if ((S.tab === 'vibe' || S.tab === 'waiver') && !S.info) { S.info = await api('info'); render(); }
    if (S.tab === 'show' && S.eventId) { const sh = await api('show/' + id); if (S.eventId !== id) return; S.show = sh; if (!S.info) S.info = await api('info'); render(); }
    if (S.tab === 'sales' || S.tab === 'money') { S.refundAsk = null; loadSales(); }
    if (S.tab === 'money' && S.eventId) { const m = await api('money/' + id); if (S.eventId !== id) return; if (!payN) S.money = m; render(); await loadGuests(); render(); }
    if (S.tab === 'gear') {
      if (!S.info) { S.info = await api('info'); render(); }
      checkNet();
    }
    if (past) had.add(page);
  } catch (e) { toast(e.message, true); }
}

// Each door person keeps their own look, sections, waiver switch and tip row. They save as that person changes them
// (on this tablet and on the server) and come back when that person signs in or taps their name.
function savePrefs() {
  if (!S.flyerBy) return;
  const prefs = { theme: S.theme, mode: S.mode, extraTabs: S.extraTabs, tips: S.tipMode, toured: !S.tourNew };
  saveP('prefs:' + S.flyerBy, JSON.stringify(prefs)); api('prefs', { name: S.flyerBy, prefs }).catch(() => {});
}
async function usePrefs() {
  let p = null; try { p = S.flyerBy && JSON.parse((await loadP('prefs:' + S.flyerBy)) || 'null'); } catch {}
  // Tips are in dollars unless this person picked percent since Dec 30 (saved as tips; the older tip choice is ignored).
  S.tipMode = p?.tips === 'pct' ? 'pct' : 'usd'; saveP('tipUnit', S.tipMode);
  S.tourNew = !!S.flyerBy && !p?.toured; // the tour is offered at the top of every screen until this person taps it once
  if (!p) { if (S.flyerBy && S.mode === 'classes') { S.mode = 'shows'; saveP('mode', S.mode); S.cat = 'tickets'; S.cart = []; } return; } // the last person's class view isn't theirs
  if (p.theme) { S.theme = p.theme; saveP('theme2', S.theme); applyTheme(); }
  if (Array.isArray(p.extraTabs)) { S.extraTabs = p.extraTabs; saveP('extraTabs', JSON.stringify(S.extraTabs)); }
  if (p.mode && p.mode !== S.mode) { S.mode = p.mode; saveP('mode', S.mode); S.cat = classMode() ? 'classes' : 'tickets'; S.cart = []; }
}
// Each look: saved name, label, dark or light, the color the iPad's status bar takes, and the two colors of its button in Settings.
// Dark looks run in rainbow order (red to violet), light looks the other way (violet to red); gray closes each row.
const THEMES = [['red', 'red', 1, '#1a0a0c', '#241013', '#ff6b6b'], ['orange', 'orange', 1, '#1c0c08', '#27120d', '#f2855c'], ['dark', 'green', 1, '#0e1412', '#161d1a', '#5fa877'], ['blue', 'blue', 1, '#0a1124', '#111a33', '#6fa8ff'], ['purple', 'purple', 1, '#120c22', '#1c1430', '#b48cff'], ['gray', 'gray', 1, '#141414', '#1e1e1e', '#c9c9c9'],
  ['lpurple', 'purple', 0, '#24163f', '#f1e9fb', '#24163f'], ['lblue', 'blue', 0, '#13213f', '#e4eefc', '#13213f'], ['light', 'green', 0, '#18231F', '#e4f2e6', '#263830'], ['yellow', 'orange', 0, '#a3420a', '#fde6cf', '#a3420a'], ['pink', 'pink', 0, '#3d1a2b', '#fde8f1', '#55263d'], ['lgray', 'gray', 0, '#222222', '#ececec', '#444444']];
function applyTheme() {
  const t = THEMES.find((x) => x[0] === S.theme) || THEMES.find((x) => x[0] === 'blue'), h = document.documentElement;
  h.className = [...h.classList].filter((c) => c !== 'dark' && !c.startsWith('t-')).concat(t[2] ? 'dark' : [], 't-' + t[0]).join(' ');
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', t[3]);
}

async function checkNet() {
  const t = performance.now();
  try {
    if (!navigator.onLine) throw new Error('offline');
    // Any answer from the register API counts as online. The installed app runs from its own origin,
    // and only /api/pos answers carry the cross origin headers it needs to read a reply.
    await fetch(S.server + '/api/pos/ping?t=' + Date.now(), { cache: 'no-store' });
    const c = navigator.connection;
    S.net = { ok: true, ms: Math.round(performance.now() - t), type: c?.type === 'wifi' ? 'wifi' : c?.type === 'cellular' ? 'cellular' : '' };
  } catch { S.net = { ok: false }; }
  if (S.tab === 'gear') render();
}
window.addEventListener('online', checkNet); window.addEventListener('offline', checkNet);

// Anything that fails without its own message still tells the person at the register.
window.addEventListener('unhandledrejection', (e) => { const m = e.reason?.message || String(e.reason || ''); if (m && !/abort/i.test(m)) toast(m, true); });

async function boot() {
  S.server = TEST ? DEFAULT_SERVER : (await loadP('server')) || DEFAULT_SERVER;
  // The installed app moved from the old Hut address to Requiem's. The sign in carries over: it is the same system.
  if (NATIVE && S.server === OLD_SITE) { S.server = LIVE_SITE; saveP('server', LIVE_SITE); }
  S.token = (await loadP('token')) || null;
  S.eventId = (await loadP('event')) || null;
  S.flyerBy = (await loadP('flyerBy')) || '';
  S.master = !!(await loadP('master'));
  S.theme = (await loadP('theme2')) || 'blue'; applyTheme(); await sizeLoad(); padAsk();
  S.extraTabs = JSON.parse((await loadP('extraTabs')) || '[]');
  S.offCats = JSON.parse((await loadP('offCats')) || '[]');
  S.mode = (await loadP('mode')) || (S.offCats.includes('tickets') && !S.offCats.includes('classes') ? 'classes' : 'shows');
  if (catOff(S.cat)) S.cat = classMode() ? 'classes' : 'tickets';
  if (!tabOn(S.tab)) S.tab = 'sell';
  // In a browser on the Hut site itself, a signed in admin session works without the PIN.
  // Nothing back yet after a second: say so instead of a blank or frozen screen.
  const slow = setTimeout(() => { if (!$app.querySelector('.tabs')) $app.innerHTML = '<div class="nolist"><p>One moment…</p></div>'; }, 1000);
  if (!S.token && !NATIVE && location.origin === S.server) {
    try { const r = await fetch(S.server + '/api/pos/catalog'); if (r.ok) S.token = 'session'; } catch { /* PIN it is */ }
  }
  // The start page reads this to know which site to load the newest screens from.
  if (!TEST) try { localStorage.setItem('rq_base', S.server); } catch {}
  S.tipMode = (await loadP('tipUnit')) || 'usd'; if (S.token && S.flyerBy) await usePrefs(); // reopened while still signed in
  // The test register opens on the PIN screen too, and any 4 numbers go through.
  if (TEST && !testIn && !(Number(await loadP('openUntil')) > Date.now())) { clearTimeout(slow); return pinPad($app, () => { testIn = true; boot(); }); }
  // With the PIN switched off (the test site) an empty PIN signs in. Otherwise a tablet that is still signed in
  // picks up its mark, and a freshly opened app asks for a PIN before anything shows.
  let quiet = ''; if (!S.token) { try { await signIn(''); } catch (e) { if (e.down) quiet = e.message; } }
  if (TEST) S.master = testMaster;
  // After a refresh the page opens again on the tab it was on.
  try { const t = sessionStorage.getItem('rq_tab'); sessionStorage.removeItem('rq_tab'); if (t && tabsNow().some(([k]) => k === t)) S.tab = t; } catch {}
  if (!NATIVE) freshCheck(); lateCode();
  if (!S.token) { clearTimeout(slow); return quiet ? pinPad($app, boot, quiet) : render(); }
  if (S.pinOn == null) {
    // Reopened while still signed in: cover the screen first, unless this tablet already knows PINs are switched off.
    // (Covering before asking the server means going offline can't get around the PIN.)
    S.pinOn = (await loadP('pinOn')) !== '0';
    const open = Number(await loadP('openUntil')) || 0; if (open) saveP('openUntil', '');
    if (open > Date.now()) pinPassed = true; else lock();
    try { const d = await api('device'); S.pinOn = d.pin_on; saveP('pinOn', d.pin_on ? '1' : '0'); S.lockSecs = d.lock_secs || 30; if (!d.pin_on) unlock(); else if (!pinPassed) lock(); } catch {}
  }
  try { await loadCatalog(); } catch (e) { S.noList = e.message; render(); }
  clearTimeout(slow);
  if (S.token && !S.noList && !locked && S.tab !== 'sell') loadTab();
  // The etiquette for the pay screen loads now, so the first Charge of the night doesn't wait for it.
  if (S.token && !S.info) api('info').then((j) => { S.info = S.info || j; }).catch(() => {});
  if (NATIVE && !S.server.includes('requiem-test')) setupTerminal(false).then(() => autoConnect(false)).catch((e) => toast('Card reader setup: ' + e.message, true));
}
boot();
