/* Seitenerkennung über Kanten statt über Helligkeit.
   Helligkeit scheitert, sobald der Untergrund fast so hell ist wie das Papier
   (heller Holztisch). Die Blattkante dagegen ist immer eine lange gerade Kante.

   Ablauf: Graustufen, Weichzeichner, Sobel, Hough-Linien (gewichtet mit der
   Gradientenrichtung), daraus Vierecke bilden und jedes prüfen:
   liegen alle vier Seiten wirklich auf Kanten, und ist es innen heller als außen. */
'use strict';

/* Analysegröße: so klein wie möglich, aber lange Kanten bleiben erkennbar. */
function detectScale(vw, vh) {
  return Math.min(300 / vw, 400 / vh, 1);
}

function toGray(data, n) {
  const g = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    g[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
  }
  return g;
}

function boxBlur(src, w, h) {
  const n = w * h;
  const tmp = new Uint8Array(n), out = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) {
      const a = src[r + (x > 0 ? x - 1 : 0)];
      const b = src[r + x];
      const c = src[r + (x < w - 1 ? x + 1 : w - 1)];
      tmp[r + x] = (a + b + c) / 3;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const a = tmp[(y > 0 ? y - 1 : 0) * w + x];
      const b = tmp[y * w + x];
      const c = tmp[(y < h - 1 ? y + 1 : h - 1) * w + x];
      out[y * w + x] = (a + b + c) / 3;
    }
  }
  return out;
}

function sobel(src, w, h) {
  const n = w * h;
  const gx = new Int16Array(n), gy = new Int16Array(n), mag = new Uint16Array(n);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const tl = src[i - w - 1], tc = src[i - w], tr = src[i - w + 1];
      const ml = src[i - 1], mr = src[i + 1];
      const bl = src[i + w - 1], bc = src[i + w], br = src[i + w + 1];
      const sx = (tr + 2 * mr + br) - (tl + 2 * ml + bl);
      const sy = (bl + 2 * bc + br) - (tl + 2 * tc + tr);
      gx[i] = sx; gy[i] = sy;
      mag[i] = Math.abs(sx) + Math.abs(sy);
    }
  }
  return { gx, gy, mag };
}

/* Der Schwellwert darf nicht allein aus dem Perzentil kommen: Text im Blatt
   erzeugt weit stärkere Gradienten als die Blattkante und würde die Kante
   aussperren. Deshalb nach oben begrenzt. */
function magPercentile(mag, n, p) {
  const hist = new Uint32Array(1025);
  for (let i = 0; i < n; i++) hist[Math.min(1024, mag[i])]++;
  const target = n * p;
  let acc = 0, v = 0;
  for (; v <= 1024; v++) {
    acc += hist[v];
    if (acc >= target) break;
  }
  if (v < 40) v = 40;
  if (v > 170) v = 170;
  return v;
}

const TH = 180;
const RHO_STEP = 2;
const COS = new Float32Array(TH), SIN = new Float32Array(TH);
for (let t = 0; t < TH; t++) {
  const a = (t * Math.PI) / TH;
  COS[t] = Math.cos(a); SIN[t] = Math.sin(a);
}

/* Hough, aber nur in Richtung des Gradienten: schärfere Maxima, weniger Rechnerei. */
function houghPeaks(mag, gx, gy, w, h, thr) {
  const diag = Math.ceil(Math.hypot(w, h));
  const rhoBins = Math.ceil((2 * diag) / RHO_STEP) + 2;
  const acc = new Int32Array(TH * rhoBins);
  const SPREAD = 6;

  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x;
      if (mag[i] < thr) continue;
      let ang = Math.atan2(gy[i], gx[i]) * (180 / Math.PI);
      if (ang < 0) ang += 180;
      const t0 = Math.round(ang) % 180;
      for (let d = -SPREAD; d <= SPREAD; d++) {
        let t = t0 + d;
        if (t < 0) t += 180; else if (t >= 180) t -= 180;
        const rho = x * COS[t] + y * SIN[t];
        const ri = ((rho + diag) / RHO_STEP) | 0;
        acc[t * rhoBins + ri]++;
      }
    }
  }

  // Maxima mit Unterdrückung der Nachbarschaft
  const minVotes = Math.max(12, Math.round(Math.min(w, h) * 0.12));
  const peaks = [];
  for (let t = 0; t < TH; t++) {
    const base = t * rhoBins;
    for (let r = 1; r < rhoBins - 1; r++) {
      const v = acc[base + r];
      if (v < minVotes) continue;
      let isMax = true;
      for (let dt = -2; dt <= 2 && isMax; dt++) {
        let tt = t + dt;
        if (tt < 0 || tt >= TH) continue;
        const b2 = tt * rhoBins;
        for (let dr = -3; dr <= 3; dr++) {
          const rr = r + dr;
          if (rr < 0 || rr >= rhoBins) continue;
          if (dt === 0 && dr === 0) continue;
          if (acc[b2 + rr] > v) { isMax = false; break; }
        }
      }
      if (isMax) peaks.push({ t, rho: (r + 0.5) * RHO_STEP - diag, v });
    }
  }
  peaks.sort((a, b) => b.v - a.v);
  return peaks.slice(0, 80);
}

function angDist(a, b) {
  let d = Math.abs(a - b) % 180;
  return d > 90 ? 180 - d : d;
}

function intersect(l1, l2) {
  const c1 = COS[l1.t], s1 = SIN[l1.t], c2 = COS[l2.t], s2 = SIN[l2.t];
  const den = c1 * s2 - c2 * s1;
  if (Math.abs(den) < 0.17) return null;          // flacher als ~10 Grad
  return [(l1.rho * s2 - l2.rho * s1) / den, (c1 * l2.rho - c2 * l1.rho) / den];
}

function polyArea(p) {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const q = p[(i + 1) % p.length];
    a += p[i][0] * q[1] - q[0] * p[i][1];
  }
  return a / 2;
}

function isConvex(p) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = p[i], b = p[(i + 1) % 4], c = p[(i + 2) % 4];
    const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cr) < 1e-6) return false;
    const s = cr > 0 ? 1 : -1;
    if (sign === 0) sign = s; else if (s !== sign) return false;
  }
  return true;
}

function orderQuad(q) {
  const poly = q.slice();
  if (polyArea(poly) < 0) poly.reverse();          // im Bild im Uhrzeigersinn
  let start = 0, best = Infinity;
  for (let i = 0; i < 4; i++) {
    const s = poly[i][0] + poly[i][1];
    if (s < best) { best = s; start = i; }
  }
  return [poly[start], poly[(start + 1) % 4], poly[(start + 2) % 4], poly[(start + 3) % 4]];
}

/* Anteil der Seite, der tatsächlich auf einer Bildkante liegt. */
function sideSupport(p, q, mag, w, h, thr) {
  const dx = q[0] - p[0], dy = q[1] - p[1];
  const L = Math.hypot(dx, dy);
  if (L < 6) return 0;
  const px = -dy / L, py = dx / L;
  const n = 56;
  let hit = 0, used = 0;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const x = p[0] + dx * t, y = p[1] + dy * t;
    const xr = Math.round(x), yr = Math.round(y);
    if (xr < 2 || yr < 2 || xr >= w - 2 || yr >= h - 2) continue;
    used++;
    for (let s = -2; s <= 2; s++) {
      const xi = Math.round(x + px * s), yi = Math.round(y + py * s);
      if (xi < 1 || yi < 1 || xi >= w - 1 || yi >= h - 1) continue;
      if (mag[yi * w + xi] >= thr) { hit++; break; }
    }
  }
  return used > 10 ? hit / used : 0;
}

/* Mittlere Helligkeit innen minus außen entlang einer Seite. */
function sideContrast(p, q, cx, cy, gray, w, h) {
  const dx = q[0] - p[0], dy = q[1] - p[1];
  const L = Math.hypot(dx, dy);
  if (L < 6) return 0;
  let px = -dy / L, py = dx / L;
  const mx = (p[0] + q[0]) / 2, my = (p[1] + q[1]) / 2;
  if ((cx - mx) * px + (cy - my) * py < 0) { px = -px; py = -py; }
  // Über ein Band mitteln, nicht an einem einzelnen Abstand messen:
  // Textzeilen im Blatt liegen regelmäßig und würden sonst Kontrast vortäuschen.
  const n = 28, offs = [4, 6, 8, 10, 12];
  let inSum = 0, outSum = 0, cnt = 0;
  for (let i = 1; i < n; i++) {
    const t = i / n;
    const x = p[0] + dx * t, y = p[1] + dy * t;
    for (const off of offs) {
      const xi = Math.round(x + px * off), yi = Math.round(y + py * off);
      const xo = Math.round(x - px * off), yo = Math.round(y - py * off);
      if (xi < 0 || yi < 0 || xi >= w || yi >= h) continue;
      if (xo < 0 || yo < 0 || xo >= w || yo >= h) continue;
      inSum += gray[yi * w + xi];
      outSum += gray[yo * w + xo];
      cnt++;
    }
  }
  if (cnt < 20) return { diff: 0, inner: 0 };
  return { diff: (inSum - outSum) / cnt, inner: inSum / cnt };
}

/* Ist die Fläche innen einheitlich? Ein Blatt ist überwiegend eine Helligkeit
   plus etwas Text. Ein Viereck, das Blatt und Tisch zusammenfasst, ist zweigipflig
   und faellt hier durch. */
function interiorUniformity(quad, gray, w, h) {
  const A = quad[0], B = quad[1], C = quad[2], D = quad[3];
  const hist = new Uint32Array(256);
  let cnt = 0;
  const N = 20;
  for (let iv = 0; iv <= N; iv++) {
    const v = 0.08 + (0.84 * iv) / N;
    for (let iu = 0; iu <= N; iu++) {
      const u = 0.08 + (0.84 * iu) / N;
      const x = (1 - v) * ((1 - u) * A[0] + u * B[0]) + v * ((1 - u) * D[0] + u * C[0]);
      const y = (1 - v) * ((1 - u) * A[1] + u * B[1]) + v * ((1 - u) * D[1] + u * C[1]);
      const xi = Math.round(x), yi = Math.round(y);
      if (xi < 2 || yi < 2 || xi >= w - 2 || yi >= h - 2) continue;
      // Mittel über einen kleinen Block: einzelne Textzeilen wuerden sonst je
      // nach Raster zufaellig getroffen und der Wert waere von Bild zu Bild anders.
      let s = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const r = (yi + dy) * w + xi;
        s += gray[r - 2] + gray[r - 1] + gray[r] + gray[r + 1] + gray[r + 2];
      }
      hist[(s / 25) | 0]++;
      cnt++;
    }
  }
  if (cnt < 100) return { frac: 0, median: 0 };
  let acc = 0, med = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= cnt / 2) { med = v; break; } }
  const lo = Math.max(0, med - 28), hi = Math.min(255, med + 28);
  let near = 0;
  for (let v = lo; v <= hi; v++) near += hist[v];
  return { frac: near / cnt, median: med };
}

function evaluateQuad(quad, gray, mag, w, h, thr) {
  if (!isConvex(quad)) return null;
  const area = Math.abs(polyArea(quad));
  const n = w * h;
  if (area < n * 0.10 || area > n * 0.97) return null;

  const mx = -0.03 * w, Mx = 1.03 * w, my = -0.03 * h, My = 1.03 * h;
  for (const c of quad) {
    if (c[0] < mx || c[0] > Mx || c[1] < my || c[1] > My) return null;
  }

  const minSide = Math.min(w, h) * 0.12;
  let cx = 0, cy = 0;
  for (const c of quad) { cx += c[0] / 4; cy += c[1] / 4; }

  const uni = interiorUniformity(quad, gray, w, h);
  if (uni.frac < 0.55) return null;

  let sumSup = 0, minSup = 1, sumContrast = 0, minContrast = 1e9;
  for (let i = 0; i < 4; i++) {
    const a = quad[i], b = quad[(i + 1) % 4];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < minSide) return null;
    const s = sideSupport(a, b, mag, w, h, thr);
    sumSup += s;
    if (s < minSup) minSup = s;
    const c = sideContrast(a, b, cx, cy, gray, w, h);
    sumContrast += c.diff;
    if (c.diff < minContrast) minContrast = c.diff;
    // Direkt innerhalb jeder Seite muss schon das Blatt liegen. Sonst sitzt die
    // Kante zu weit außen, etwa auf einer Fuge im Tisch dicht neben dem Blatt.
    if (c.inner < uni.median - 32) return null;
  }
  const avgSup = sumSup / 4;
  if (minSup < 0.45 || avgSup < 0.66) return null;

  // Jede einzelne Seite muss innen heller sein als außen. Ohne diese Bedingung
  // nimmt der Detektor Linien im Blatt (Tabellenkopf) oder Kanten im Hintergrund.
  if (minContrast < 2.5) return null;
  if (sumContrast / 4 < 8) return null;

  // Die Bewertung gewichtet nicht nur die Fläche, sondern auch wie deutlich die
  // schwächste Seite eine Blattkante ist. Sonst gewinnt ein zu großes Viereck,
  // das eine Fuge im Tisch als Kante benutzt.
  // Bewertung: Fläche, mal wie gut die Seiten auf Kanten liegen, mal wie deutlich
  // die schwächste Seite eine Blattkante ist, mal wie einheitlich es innen ist.
  // Jeder Faktor liegt zwischen 0 und 1, die Fläche bleibt damit obere Schranke.
  const conf = Math.min(1, minContrast / 15);
  return {
    quad, score: area * avgSup * avgSup * conf * uni.frac * uni.frac,
    avgSup, minSup, area, frac: uni.frac, minContrast,
  };
}

function cheapQuad(a1, a2, b1, b2, w, h) {
  const c1 = intersect(a1, b1), c2 = intersect(a1, b2);
  const c3 = intersect(a2, b2), c4 = intersect(a2, b1);
  if (!c1 || !c2 || !c3 || !c4) return null;
  const quad = [c1, c2, c3, c4];
  const mx = -0.03 * w, Mx = 1.03 * w, my = -0.03 * h, My = 1.03 * h;
  for (const c of quad) {
    if (!(c[0] > mx && c[0] < Mx && c[1] > my && c[1] < My)) return null;
  }
  if (!isConvex(quad)) return null;
  const area = Math.abs(polyArea(quad));
  const n = w * h;
  if (area < n * 0.10 || area > n * 0.97) return null;
  const minSide = Math.min(w, h) * 0.12;
  for (let i = 0; i < 4; i++) {
    const p = quad[i], q = quad[(i + 1) % 4];
    if (Math.hypot(q[0] - p[0], q[1] - p[1]) < minSide) return null;
  }
  return { quad, area, votes: a1.v + a2.v + b1.v + b2.v };
}

function quadsFromLines(peaks, gray, mag, w, h, thr) {
  if (peaks.length < 4) return null;
  const t0 = peaks[0].t;
  const famA = [], famB = [];
  for (const p of peaks) {
    const d = angDist(p.t, t0);
    if (d < 22) famA.push(p);
    else if (d > 45) famB.push(p);
  }
  if (famA.length < 2 || famB.length < 2) return null;
  const A = famA.slice(0, 14), B = famB.slice(0, 14);
  const sep = Math.min(w, h) * 0.12;

  const pairs = (fam) => {
    const out = [];
    for (let i = 0; i < fam.length; i++) {
      for (let j = i + 1; j < fam.length; j++) {
        if (Math.abs(fam[i].rho - fam[j].rho) < sep) continue;
        out.push([fam[i], fam[j]]);
      }
    }
    return out;
  };

  // Erst nur Geometrie prüfen, das ist billig.
  const cands = [];
  for (const [a1, a2] of pairs(A)) {
    for (const [b1, b2] of pairs(B)) {
      const c = cheapQuad(a1, a2, b1, b2, w, h);
      if (c) cands.push(c);
    }
  }
  if (!cands.length) return null;

  // Nach Fläche absteigend. Die Bewertung kann höchstens die Fläche selbst
  // erreichen (avgSup liegt bei maximal 1), also darf abgebrochen werden,
  // sobald die Fläche unter die beste bisherige Bewertung fällt.
  let best = null, checked = 0;
  const take = (c) => {
    if (c.done) return;
    c.done = 1;
    checked++;
    const res = evaluateQuad(c.quad, gray, mag, w, h, thr);
    if (res && (!best || res.score > best.score)) best = res;
  };

  // Erst die Kandidaten mit den stärksten Linien. Das liefert schnell eine
  // brauchbare Bewertung, an der die Flächenschranke danach greifen kann.
  const byVotes = cands.slice().sort((x, y) => y.votes - x.votes);
  for (let i = 0; i < Math.min(60, byVotes.length); i++) take(byVotes[i]);

  // Danach nach Fläche absteigend. Mehr als die Fläche kann die Bewertung nicht
  // werden (avgSup höchstens 1), also darf hier abgebrochen werden.
  cands.sort((x, y) => y.area - x.area);
  for (const c of cands) {
    if (best && c.area <= best.score) break;
    if (checked > 260) break;
    take(c);
  }
  return best ? best.quad : null;
}

/* Rückfallebene: hellste zusammenhängende Fläche, aber mit denselben Prüfungen,
   damit sie nie ein falsches Viereck liefert. */
function brightBlobQuad(gray, mag, w, h, thr) {
  const n = w * h;
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) hist[gray[i]]++;

  const cands = [];
  let t = otsu(hist, 0, 255);
  cands.push(t);
  cands.push(otsu(hist, Math.min(254, t + 1), 255));
  cands.push(percentileFromHist(hist, n, 0.55));
  cands.push(percentileFromHist(hist, n, 0.72));

  let best = null;
  const seen = {};
  for (const c of cands) {
    if (!c || seen[c]) continue;
    seen[c] = 1;
    const q = blobAt(gray, w, h, c);
    if (!q) continue;
    const res = evaluateQuad(q, gray, mag, w, h, thr);
    if (res && (!best || res.score > best.score)) best = res;
  }
  return best ? best.quad : null;
}

function percentileFromHist(hist, n, p) {
  let acc = 0;
  const target = n * p;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= target) return v; }
  return 255;
}

function otsu(hist, lo, hi) {
  let total = 0, sum = 0;
  for (let t = lo; t <= hi; t++) { total += hist[t]; sum += t * hist[t]; }
  if (total < 16) return 0;
  let sumB = 0, wB = 0, best = -1, thr = lo;
  for (let t = lo; t <= hi; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

let _lbl = null, _stk = null;
function blobAt(gray, w, h, thr) {
  const n = w * h;
  if (!_lbl || _lbl.length < n) { _lbl = new Uint8Array(n); _stk = new Int32Array(n); }
  const label = _lbl.subarray(0, n), stack = _stk;
  label.fill(0);

  let bestSize = 0, bestSeed = -1;
  for (let y = 2; y < h - 2; y += 5) {
    for (let x = 2; x < w - 2; x += 5) {
      const idx = y * w + x;
      if (label[idx] || gray[idx] <= thr) continue;
      let sp = 0, size = 0;
      stack[sp++] = idx; label[idx] = 1;
      while (sp) {
        const c = stack[--sp];
        size++;
        const cx = c % w, cy = (c / w) | 0;
        if (cx > 0 && !label[c - 1] && gray[c - 1] > thr) { label[c - 1] = 1; stack[sp++] = c - 1; }
        if (cx < w - 1 && !label[c + 1] && gray[c + 1] > thr) { label[c + 1] = 1; stack[sp++] = c + 1; }
        if (cy > 0 && !label[c - w] && gray[c - w] > thr) { label[c - w] = 1; stack[sp++] = c - w; }
        if (cy < h - 1 && !label[c + w] && gray[c + w] > thr) { label[c + w] = 1; stack[sp++] = c + w; }
      }
      if (size > bestSize) { bestSize = size; bestSeed = idx; }
    }
  }
  if (bestSeed < 0 || bestSize < n * 0.10 || bestSize > n * 0.97) return null;

  label.fill(0);
  const rowMin = new Int32Array(h).fill(w), rowMax = new Int32Array(h).fill(-1);
  let sp = 0;
  stack[sp++] = bestSeed; label[bestSeed] = 1;
  while (sp) {
    const c = stack[--sp];
    const cx = c % w, cy = (c / w) | 0;
    if (cx < rowMin[cy]) rowMin[cy] = cx;
    if (cx > rowMax[cy]) rowMax[cy] = cx;
    if (cx > 0 && !label[c - 1] && gray[c - 1] > thr) { label[c - 1] = 1; stack[sp++] = c - 1; }
    if (cx < w - 1 && !label[c + 1] && gray[c + 1] > thr) { label[c + 1] = 1; stack[sp++] = c + 1; }
    if (cy > 0 && !label[c - w] && gray[c - w] > thr) { label[c - w] = 1; stack[sp++] = c - w; }
    if (cy < h - 1 && !label[c + w] && gray[c + w] > thr) { label[c + w] = 1; stack[sp++] = c + w; }
  }

  const pts = [];
  for (let y = 0; y < h; y++) {
    if (rowMax[y] < 0) continue;
    pts.push([rowMin[y], y]);
    if (rowMax[y] !== rowMin[y]) pts.push([rowMax[y], y]);
  }
  if (pts.length < 8) return null;
  const hull = convexHull(pts);
  if (hull.length < 4) return null;
  return maxAreaQuad(hull);
}

function convexHull(pts) {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

function maxAreaQuad(hull) {
  const m = hull.length;
  if (m < 4) return null;
  if (m === 4) return hull.slice();
  const score = (i) => Math.abs(polyArea([hull[i[0]], hull[i[1]], hull[i[2]], hull[i[3]]]));
  let minSum = Infinity, maxSum = -Infinity, maxDif = -Infinity, minDif = Infinity;
  let a = 0, b = 0, c = 0, d = 0;
  for (let i = 0; i < m; i++) {
    const s = hull[i][0] + hull[i][1], f = hull[i][0] - hull[i][1];
    if (s < minSum) { minSum = s; a = i; }
    if (f > maxDif) { maxDif = f; b = i; }
    if (s > maxSum) { maxSum = s; c = i; }
    if (f < minDif) { minDif = f; d = i; }
  }
  let idx = Array.from(new Set([a, b, c, d])).sort((x, y) => x - y);
  if (idx.length < 4) idx = [0, (m / 4) | 0, (m / 2) | 0, ((3 * m) / 4) | 0];
  let cur = score(idx);
  for (let pass = 0; pass < 20; pass++) {
    let improved = false;
    for (let t = 0; t < 4; t++) {
      const lo = idx[(t + 3) % 4], hi = idx[(t + 1) % 4];
      let bestI = idx[t], bestV = cur;
      for (let step = 1; step < m; step++) {
        const cand = (lo + step) % m;
        if (cand === hi) break;
        const trial = idx.slice();
        trial[t] = cand;
        const v = score(trial);
        if (v > bestV + 1e-6) { bestV = v; bestI = cand; }
      }
      if (bestI !== idx[t]) { idx[t] = bestI; cur = bestV; improved = true; }
    }
    if (!improved) break;
  }
  return [hull[idx[0]], hull[idx[1]], hull[idx[2]], hull[idx[3]]];
}

/* Hauptfunktion. Liefert [tl, tr, br, bl] oder null. */
function findDocument(data, w, h) {
  const n = w * h;
  const gray = toGray(data, n);
  const blur = boxBlur(gray, w, h);
  const { gx, gy, mag } = sobel(blur, w, h);
  const thr = magPercentile(mag, n, 0.88);

  const peaks = houghPeaks(mag, gx, gy, w, h, thr);
  let quad = quadsFromLines(peaks, blur, mag, w, h, thr);
  if (!quad) quad = brightBlobQuad(blur, mag, w, h, thr);
  return quad ? orderQuad(quad) : null;
}

window.__detect = {
  findDocument, detectScale, orderQuad, polyArea, convexHull, maxAreaQuad,
  houghPeaks, toGray, boxBlur, sobel, magPercentile, evaluateQuad,
};
