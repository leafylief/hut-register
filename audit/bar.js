// The stroke behind the review words. It is far bigger than one behind a name, so it is drawn for its own size and at the screen's own
// sharpness: a flat body, chisel ends that lean a little and wander softly, a few dry hairs, and at most a breath of extra ink at an end.
function inkBarDraw(seed, nw, z, pal, res = Math.max(2, Math.min(4, window.devicePixelRatio || 1))) {
  const R = inkRnd((seed * 7717 + 13) % 1e9), W = inkW(IO + nw + 46), pts = inkTapPts(seed, nw, W), p = z / 2, xs = pts.map((q) => q[0]), l = Math.min(...xs), r = Math.max(...xs), h = 15.6 * p, sl = 3.2 * p;
  const x0 = Math.max(0, l - 24), wide = Math.min(W, r + 24) - x0, c = document.createElement('canvas'); c.width = Math.ceil(wide * p * res); c.height = Math.ceil(IH * p * res); c.className = 'ink'; c.x0 = x0; c.wide = wide; c.setAttribute('aria-hidden', 'true');
  const g = c.getContext('2d'); g.scale(res, res); g.lineJoin = g.lineCap = 'round';
  const wave = () => { const a = Array.from({ length: 64 }, () => R() * 2 - 1); return (t) => { const i = Math.floor(t), u = t - i, s = u * u * (3 - 2 * u), at = (j) => a[((j % 64) + 64) % 64]; return at(i) * (1 - s) + at(i + 1) * s; }; };
  const line = [...pts].sort((a, b) => a[0] - b[0]), mid = (x) => { const u = Math.max(0, Math.min(1, (x / p + x0 - l) / (r - l))) * (line.length - 1), i = Math.min(line.length - 2, Math.floor(u)); return (line[i][1] + (line[i + 1][1] - line[i][1]) * (u - i)) * p; };
  // One end: where the ink stops at each height v, from -1 at the top to 1 at the bottom.
  const end = (d, x) => { const n1 = wave(), n2 = wave(), lean = (R() - .5) * 3.4, a = 1.1 + R() * .9; return { d, x, at: (v) => x - sl * v + d * (lean * v + n1(v * 1.25 + 9) * a + n2(v * 3.6 + 20) * .45 - 1.9 * Math.abs(v) ** 9), ink: R() < .34 ? 0 : .35 + R() * .65 }; };
  const L = end(-1, (l - x0 - 5) * p), E = end(1, (r - x0 + 6) * p), top = wave(), low = wave(), up = (x) => mid(x) - h + top(x / 52) * .55, dn = (x) => mid(x) + h + low(x / 47) * .55;
  const path = []; const a0 = L.at(-1), a1 = E.at(-1), b0 = L.at(1), b1 = E.at(1), N = 26;
  for (let x = a0 + 2; x < a1 - 2; x += 5) path.push([x, up(x)]); for (let i = 0; i <= N; i++) { const v = -1 + 2 * i / N; path.push([E.at(v), mid(E.x) + v * h]); }
  for (let x = b1 - 2; x > b0 + 2; x -= 5) path.push([x, dn(x)]); for (let i = 0; i <= N; i++) { const v = 1 - 2 * i / N; path.push([L.at(v), mid(L.x) + v * h]); }
  g.beginPath(); path.forEach((q, i) => { const n = path[(i + 1) % path.length], m = [(q[0] + n[0]) / 2, (q[1] + n[1]) / 2]; i ? g.quadraticCurveTo(q[0], q[1], m[0], m[1]) : g.moveTo(m[0], m[1]); }); g.quadraticCurveTo(path[0][0], path[0][1], (path[0][0] + path[1][0]) / 2, (path[0][1] + path[1][1]) / 2); g.closePath(); g.fillStyle = pal.COL; g.fill();
  const dark = pal.rgb.map((n) => Math.round(n * .86));
  for (const e of [L, E]) {
    const y = mid(e.x);
    if (e.ink) { g.save(); g.globalCompositeOperation = 'source-atop'; g.transform(1, 0, -sl / h, 1, sl / h * y, 0); const w = 3 + 5 * e.ink, s = g.createLinearGradient(e.x + e.d * 2.5, 0, e.x - e.d * w, 0); s.addColorStop(0, `rgba(${dark},${e.ink})`); s.addColorStop(.45, `rgba(${dark},${e.ink * .55})`); s.addColorStop(1, `rgba(${dark},0)`); g.fillStyle = s; g.fillRect(e.x - 14, y - h - 4, 28, 2 * h + 8); g.restore(); }
    // Dry streaks: a few places where the tip ran short of ink. Each is a small bundle of hairs thinner than a pixel, faint, open at the edge and gone further in.
    const V = VAR, n = V === 'D' ? 0 : 2 + (R() < .5 ? 1 : 0); let v = -.66 + R() * .3;
    for (let i = 0; i < n; i++, v += (1.35 / n) * (.7 + R() * .6)) { if (v > .84) break; const hairs = V === 'A' ? 1 : 3 + Math.floor(R() * 3), deep = 8 + R() * 14, dry = V === 'A' ? .5 : .28 + R() * .3;
      for (let k = 0; k < hairs; k++) { const vv = v + (k - hairs / 2) * (V === 'C' ? 1.15 : .85) / h, len = deep * (.35 + R() * .65), t = (V === 'A' ? .45 : .22) + R() * .3, x = e.at(vv), yy = y + vv * h, tilt = (R() - .5) * .8, s = g.createLinearGradient(x + e.d, 0, x - e.d * len, 0); s.addColorStop(0, `rgba(0,0,0,${dry + R() * .25})`); s.addColorStop(.5, `rgba(0,0,0,${dry * .6})`); s.addColorStop(1, 'rgba(0,0,0,0)');
        g.save(); g.globalCompositeOperation = 'destination-out'; g.fillStyle = s; g.beginPath(); g.moveTo(x + e.d * 3, yy - t); g.quadraticCurveTo(x - e.d * len * .5, yy - t * .8 + tilt * .5, x - e.d * len, yy + tilt); g.quadraticCurveTo(x - e.d * len * .5, yy + t * .8 + tilt * .5, x + e.d * 3, yy + t); g.closePath(); g.fill(); g.restore(); } }
  }
  return c;
}
