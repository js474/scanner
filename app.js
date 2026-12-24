/* Scanner - Dokumenten-Scan-PWA. Keine externen Abhaengigkeiten. */
'use strict';

/* ---------------------------------------------------------------- DOM */
const $ = (id) => document.getElementById(id);
const view = {
  cam: $('view-cam'),
  pages: $('view-pages'),
  edit: $('view-edit'),
  share: $('view-share'),
};
let currentView = 'cam';

function show(name) {
  for (const k of Object.keys(view)) view[k].classList.toggle('on', k === name);
  currentView = name;
  if (name === 'cam') startCamera(); else stopCamera();
  if (name === 'pages') renderPages();
  if (name === 'share') prepareShare();
}

/* ------------------------------------------------------------ STORAGE */
const DB_NAME = 'scanner';
const STORE = 'pages';
let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(mode) { return db.transaction(STORE, mode).objectStore(STORE); }

function dbPut(rec) {
  return new Promise((res, rej) => { const r = tx('readwrite').put(rec); r.onsuccess = () => res(); r.onerror = () => rej(r.error); });
}
function dbDel(id) {
  return new Promise((res, rej) => { const r = tx('readwrite').delete(id); r.onsuccess = () => res(); r.onerror = () => rej(r.error); });
}
function dbAll() {
  return new Promise((res, rej) => { const r = tx('readonly').getAll(); r.onsuccess = () => res(r.result || []); r.onerror = () => rej(r.error); });
}

/* pages: [{id, order, mode, corners, original:Blob, processed:Blob, w, h}] */
let pages = [];

function sortPages() { pages.sort((a, b) => a.order - b.order); }

/* -------------------------------------------------------------- UTILS */
function toast(msg, ms = 2200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('on'), ms);
}

function busy(on, label) {
  $('busy-label').textContent = label || 'Einen Moment';
  $('busy').classList.toggle('on', !!on);
}

function canvasToBlob(canvas, quality = 0.9) {
  return new Promise((res) => canvas.toBlob((b) => res(b), 'image/jpeg', quality));
}

async function blobToBitmap(blob) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(blob); } catch (e) { /* fall through */ }
  }
  return await new Promise((res, rej) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); res(img); };
    img.onerror = (e) => { URL.revokeObjectURL(url); rej(e); };
    img.src = url;
  });
}

function pad(n) { return String(n).padStart(2, '0'); }
function defaultName() {
  const d = new Date();
  return `Scan ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/* ------------------------------------------------------------- CAMERA */
let stream = null;
let track = null;
let autoMode = true;
let detectTimer = null;
let shutterLock = 0;
let stableCount = 0;
let lastQuad = null;      // smoothed quad in video pixel coords
let liveQuad = null;      // raw detection
const videoEl = $('video');
const overlay = $('overlay');
const octx = overlay.getContext('2d');

async function startCamera() {
  if (stream) { loopDetect(); return; }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 2560 },
        height: { ideal: 1440 },
      },
      audio: false,
    });
  } catch (e) {
    $('cam-error').classList.add('on');
    $('cam-error-msg').textContent = e && e.name === 'NotAllowedError'
      ? 'Kamerazugriff wurde abgelehnt. In den Browser-Einstellungen für diese Seite erlauben.'
      : 'Keine Kamera verfügbar: ' + (e && e.message ? e.message : e);
    return;
  }
  $('cam-error').classList.remove('on');
  videoEl.srcObject = stream;
  track = stream.getVideoTracks()[0];
  try { await videoEl.play(); } catch (e) { /* iOS autoplay quirk */ }
  setupTorchButton();
  loopDetect();
}

function stopCamera() {
  if (detectTimer) { clearTimeout(detectTimer); detectTimer = null; }
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null; track = null; videoEl.srcObject = null;
  }
  lastQuad = null; liveQuad = null; stableCount = 0;
  octx.clearRect(0, 0, overlay.width, overlay.height);
}

function setupTorchButton() {
  const btn = $('btn-torch');
  let ok = false;
  try {
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    ok = !!caps.torch;
  } catch (e) { ok = false; }
  btn.hidden = !ok;
  btn.classList.remove('active');
  btn.onclick = async () => {
    const on = !btn.classList.contains('active');
    try {
      await track.applyConstraints({ advanced: [{ torch: on }] });
      btn.classList.toggle('active', on);
    } catch (e) { toast('Licht nicht möglich'); }
  };
}

/* detection canvas */
const dCanvas = document.createElement('canvas');
const dctx = dCanvas.getContext('2d', { willReadFrequently: true });
const DETECT_W = 260;

function loopDetect() {
  if (!stream || currentView !== 'cam') return;
  if (!processing) {
    try { detectOnce(); } catch (e) { /* never let detection break the app */ }
  }
  detectTimer = setTimeout(loopDetect, 110);
}

function detectOnce() {
  const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
  if (!vw || !vh) return;

  // keep overlay sized to the displayed video box
  const rect = videoEl.getBoundingClientRect();
  if (overlay.width !== Math.round(rect.width) || overlay.height !== Math.round(rect.height)) {
    overlay.width = Math.round(rect.width);
    overlay.height = Math.round(rect.height);
  }

  const scale = DETECT_W / vw;
  const dw = DETECT_W, dh = Math.max(1, Math.round(vh * scale));
  if (dCanvas.width !== dw || dCanvas.height !== dh) { dCanvas.width = dw; dCanvas.height = dh; }
  dctx.drawImage(videoEl, 0, 0, dw, dh);
  const img = dctx.getImageData(0, 0, dw, dh);

  const quad = findDocument(img.data, dw, dh);
  liveQuad = quad ? quad.map((p) => [p[0] / scale, p[1] / scale]) : null;

  if (liveQuad) {
    if (!lastQuad) { lastQuad = liveQuad; stableCount = 0; }
    else {
      let move = 0;
      for (let i = 0; i < 4; i++) move = Math.max(move, Math.hypot(liveQuad[i][0] - lastQuad[i][0], liveQuad[i][1] - lastQuad[i][1]));
      // smooth
      for (let i = 0; i < 4; i++) {
        lastQuad[i][0] += (liveQuad[i][0] - lastQuad[i][0]) * 0.45;
        lastQuad[i][1] += (liveQuad[i][1] - lastQuad[i][1]) * 0.45;
      }
      if (move < vw * 0.012) stableCount++; else stableCount = 0;
    }
  } else {
    lastQuad = null; stableCount = 0;
  }

  drawOverlay();

  if (autoMode && lastQuad && stableCount >= 5 && Date.now() > shutterLock) {
    shutterLock = Date.now() + 1500;
    capture();
  }
}

function videoToOverlay(p) {
  // video uses object-fit: cover
  const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
  const ow = overlay.width, oh = overlay.height;
  const s = Math.max(ow / vw, oh / vh);
  const offX = (ow - vw * s) / 2, offY = (oh - vh * s) / 2;
  return [p[0] * s + offX, p[1] * s + offY];
}

function drawOverlay() {
  octx.clearRect(0, 0, overlay.width, overlay.height);
  if (!lastQuad) return;
  const pts = lastQuad.map(videoToOverlay);
  const ready = stableCount >= 3;
  octx.beginPath();
  octx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < 4; i++) octx.lineTo(pts[i][0], pts[i][1]);
  octx.closePath();
  octx.fillStyle = ready ? 'rgba(45,200,120,0.22)' : 'rgba(255,255,255,0.14)';
  octx.fill();
  octx.lineWidth = 3;
  octx.strokeStyle = ready ? '#2dc878' : 'rgba(255,255,255,0.9)';
  octx.stroke();
  for (const p of pts) {
    octx.beginPath();
    octx.arc(p[0], p[1], 6, 0, Math.PI * 2);
    octx.fillStyle = ready ? '#2dc878' : '#fff';
    octx.fill();
  }
}

/* ----------------------------------------------------- DOC DETECTION */
/* Returns quad [tl,tr,br,bl] in the given raster coords, or null.
   Strategy: threshold -> largest bright blob -> convex hull ->
   maximum-area inscribed quadrilateral. Two threshold passes, because a
   page with dark text on a light table has three brightness modes and a
   single Otsu split lands between ink and everything else. */
function findDocument(data, w, h) {
  const n = w * h;
  const gray = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    gray[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
  }

  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) hist[gray[i]]++;

  const t1 = otsu(hist, 0, 255);
  let quad = tryThreshold(gray, w, h, t1);
  if (quad) return quad;

  // second pass: split only the bright side again
  const t2 = otsu(hist, Math.min(254, t1 + 1), 255);
  if (t2 > t1 + 4) {
    quad = tryThreshold(gray, w, h, t2);
    if (quad) return quad;
  }
  return null;
}

function otsu(hist, lo, hi) {
  let total = 0, sum = 0;
  for (let t = lo; t <= hi; t++) { total += hist[t]; sum += t * hist[t]; }
  if (total < 16) return hi;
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
  return Math.max(thr, 28);
}

let _stack = null, _label = null, _mask = null, _tmp = null, _src = null;
function buffers(n) {
  if (!_label || _label.length < n) {
    _label = new Uint8Array(n);
    _stack = new Int32Array(n);
    _mask = new Uint8Array(n);
    _tmp = new Uint8Array(n);
    _src = new Uint8Array(n);
  }
  return [_label.subarray(0, n), _stack, _mask.subarray(0, n), _tmp.subarray(0, n), _src.subarray(0, n)];
}

/* Separable morphological closing: fills text lines, dark borders and
   other thin gaps that would otherwise split a page into two blobs. */
function closeMask(src, dst, tmp, w, h, r) {
  const maxH = (a, b) => {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        let v = 0;
        const x0 = x - r < 0 ? 0 : x - r, x1 = x + r >= w ? w - 1 : x + r;
        for (let k = x0; k <= x1; k++) if (a[row + k] > v) { v = a[row + k]; if (v === 255) break; }
        b[row + x] = v;
      }
    }
  };
  const maxV = (a, b) => {
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        let v = 0;
        const y0 = y - r < 0 ? 0 : y - r, y1 = y + r >= h ? h - 1 : y + r;
        for (let k = y0; k <= y1; k++) if (a[k * w + x] > v) { v = a[k * w + x]; if (v === 255) break; }
        b[y * w + x] = v;
      }
    }
  };
  const minH = (a, b) => {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        let v = 255;
        const x0 = x - r < 0 ? 0 : x - r, x1 = x + r >= w ? w - 1 : x + r;
        for (let k = x0; k <= x1; k++) if (a[row + k] < v) { v = a[row + k]; if (v === 0) break; }
        b[row + x] = v;
      }
    }
  };
  const minV = (a, b) => {
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        let v = 255;
        const y0 = y - r < 0 ? 0 : y - r, y1 = y + r >= h ? h - 1 : y + r;
        for (let k = y0; k <= y1; k++) if (a[k * w + x] < v) { v = a[k * w + x]; if (v === 0) break; }
        b[y * w + x] = v;
      }
    }
  };
  maxH(src, tmp); maxV(tmp, dst); minH(dst, tmp); minV(tmp, dst);
}

function tryThreshold(gray, w, h, thr) {
  const n = w * h;
  const bufs = buffers(n);
  const label = bufs[0], stack = bufs[1], mask = bufs[2], tmp = bufs[3], src = bufs[4];

  for (let i = 0; i < n; i++) src[i] = gray[i] > thr ? 255 : 0;
  const r = Math.max(2, Math.round(Math.min(w, h) / 70));
  closeMask(src, mask, tmp, w, h, r);

  label.fill(0);

  // find the largest bright component, seeded on a coarse grid
  let bestSize = 0, bestSeed = -1;
  for (let y = 2; y < h - 2; y += 5) {
    for (let x = 2; x < w - 2; x += 5) {
      const idx = y * w + x;
      if (label[idx] || !mask[idx]) continue;
      let sp = 0, size = 0;
      stack[sp++] = idx; label[idx] = 1;
      while (sp) {
        const c = stack[--sp];
        size++;
        const cx = c % w, cy = (c / w) | 0;
        if (cx > 0 && !label[c - 1] && mask[c - 1]) { label[c - 1] = 1; stack[sp++] = c - 1; }
        if (cx < w - 1 && !label[c + 1] && mask[c + 1]) { label[c + 1] = 1; stack[sp++] = c + 1; }
        if (cy > 0 && !label[c - w] && mask[c - w]) { label[c - w] = 1; stack[sp++] = c - w; }
        if (cy < h - 1 && !label[c + w] && mask[c + w]) { label[c + w] = 1; stack[sp++] = c + w; }
      }
      if (size > bestSize) { bestSize = size; bestSeed = idx; }
    }
  }
  if (bestSeed < 0) return null;
  if (bestSize < n * 0.10 || bestSize > n * 0.985) return null;

  // re-fill the winner alone, recording the horizontal extent of every row
  label.fill(0);
  const rowMin = new Int32Array(h).fill(w);
  const rowMax = new Int32Array(h).fill(-1);
  let sp = 0, size = 0;
  stack[sp++] = bestSeed; label[bestSeed] = 1;
  let minX = w, maxX = -1, minY = h, maxY = -1;
  while (sp) {
    const c = stack[--sp];
    size++;
    const cx = c % w, cy = (c / w) | 0;
    if (cx < rowMin[cy]) rowMin[cy] = cx;
    if (cx > rowMax[cy]) rowMax[cy] = cx;
    if (cx < minX) minX = cx;
    if (cx > maxX) maxX = cx;
    if (cy < minY) minY = cy;
    if (cy > maxY) maxY = cy;
    if (cx > 0 && !label[c - 1] && mask[c - 1]) { label[c - 1] = 1; stack[sp++] = c - 1; }
    if (cx < w - 1 && !label[c + 1] && mask[c + 1]) { label[c + 1] = 1; stack[sp++] = c + 1; }
    if (cy > 0 && !label[c - w] && mask[c - w]) { label[c - w] = 1; stack[sp++] = c - w; }
    if (cy < h - 1 && !label[c + w] && mask[c + w]) { label[c + w] = 1; stack[sp++] = c + w; }
  }

  // no visible edge -> the page is not fully in frame
  if (maxX - minX > w * 0.985 && maxY - minY > h * 0.985) return null;

  const pts = [];
  for (let y = 0; y < h; y++) {
    if (rowMax[y] < 0) continue;
    pts.push([rowMin[y], y]);
    if (rowMax[y] !== rowMin[y]) pts.push([rowMax[y], y]);
  }
  if (pts.length < 8) return null;

  const hull = convexHull(pts);
  if (hull.length < 4) return null;

  const quad = maxAreaQuad(hull);
  if (!quad) return null;

  const qa = Math.abs(polyArea(quad));
  if (qa < n * 0.10) return null;
  if (size / qa < 0.78) return null;             // blob must actually fill its quad
  if (qa / Math.abs(polyArea(hull)) < 0.88) return null; // blob must be quadrilateral, not round

  const sides = [];
  for (let i = 0; i < 4; i++) {
    const a = quad[i], b = quad[(i + 1) % 4];
    sides.push(Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  if (Math.min.apply(null, sides) < Math.min(w, h) * 0.12) return null;

  return orderQuad(quad);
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

function polyArea(poly) {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

/* Largest-area quadrilateral inscribed in a convex polygon.
   Seeded from the extrema, then each corner is slid along the hull
   until the area stops growing. For a true quadrilateral this recovers the
   exact corners even under strong perspective. */
function maxAreaQuad(hull) {
  const m = hull.length;
  if (m < 4) return null;
  if (m === 4) return hull.slice();

  const score = (i) => {
    const q = [hull[i[0]], hull[i[1]], hull[i[2]], hull[i[3]]];
    return Math.abs(polyArea(q));
  };

  // seed: extrema of x+y and x-y
  let bestSum = -Infinity, minSum = Infinity, bestDif = -Infinity, minDif = Infinity;
  let a = 0, b = 0, c = 0, d = 0;
  for (let i = 0; i < m; i++) {
    const s = hull[i][0] + hull[i][1], f = hull[i][0] - hull[i][1];
    if (s < minSum) { minSum = s; a = i; }
    if (f > bestDif) { bestDif = f; b = i; }
    if (s > bestSum) { bestSum = s; c = i; }
    if (f < minDif) { minDif = f; d = i; }
  }
  let idx = Array.from(new Set([a, b, c, d])).sort((x, y) => x - y);
  if (idx.length < 4) {
    idx = [0, Math.floor(m / 4), Math.floor(m / 2), Math.floor(3 * m / 4)];
  }

  let cur = score(idx);
  for (let pass = 0; pass < 24; pass++) {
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

/* Return the quad as [tl, tr, br, bl] in screen coords (y down). */
function orderQuad(q) {
  let poly = q.slice();
  if (polyArea(poly) < 0) poly.reverse();          // make it clockwise on screen
  let start = 0, best = Infinity;
  for (let i = 0; i < 4; i++) {
    const s = poly[i][0] + poly[i][1];
    if (s < best) { best = s; start = i; }
  }
  return [poly[start], poly[(start + 1) % 4], poly[(start + 2) % 4], poly[(start + 3) % 4]];
}

function quadArea(q) {
  return Math.abs(polyArea(q));
}

/* --------------------------------------------------------- HOMOGRAPHY */
/* Solve H mapping dst (unit rect corners) -> src quad, used for inverse sampling. */
function solveHomography(src, dst) {
  // returns 3x3 H with dst -> src
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = dst[i], [u, v] = src[i];
    A.push([x, y, 1, 0, 0, 0, -x * u, -y * u]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -x * v, -y * v]); b.push(v);
  }
  const h = gauss(A, b);
  if (!h) return null;
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

function gauss(A, b) {
  const n = b.length;
  const M = A.map((row, i) => row.concat([b[i]]));
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-9) return null;
    const t = M[c]; M[c] = M[piv]; M[piv] = t;
    const pv = M[c][c];
    for (let k = c; k <= n; k++) M[c][k] /= pv;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c];
      if (!f) continue;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row) => row[n]);
}

const MAX_EDGE = 1700;

function targetSize(quad) {
  const d = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  let w = Math.max(d(quad[0], quad[1]), d(quad[3], quad[2]));
  let h = Math.max(d(quad[0], quad[3]), d(quad[1], quad[2]));
  w = Math.max(32, Math.round(w)); h = Math.max(32, Math.round(h));
  const m = Math.max(w, h);
  if (m > MAX_EDGE) { const s = MAX_EDGE / m; w = Math.round(w * s); h = Math.round(h * s); }
  return [w, h];
}

/* Warp src canvas region (quad) into a new canvas of [w,h]. */
function warp(srcCanvas, quad, w, h) {
  const sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
  const sImg = sctx.getImageData(0, 0, srcCanvas.width, srcCanvas.height);
  const sd = sImg.data, sw = srcCanvas.width, sh = srcCanvas.height;

  const H = solveHomography(quad, [[0, 0], [w, 0], [w, h], [0, h]]);
  if (!H) return null;

  const out = new ImageData(w, h);
  const od = out.data;
  let o = 0;
  for (let y = 0; y < h; y++) {
    const yh = y + 0.5;
    for (let x = 0; x < w; x++) {
      const xh = x + 0.5;
      const den = H[6] * xh + H[7] * yh + H[8];
      let u = (H[0] * xh + H[1] * yh + H[2]) / den;
      let v = (H[3] * xh + H[4] * yh + H[5]) / den;
      if (u < 0) u = 0; else if (u > sw - 1.001) u = sw - 1.001;
      if (v < 0) v = 0; else if (v > sh - 1.001) v = sh - 1.001;
      const x0 = u | 0, y0 = v | 0;
      const fx = u - x0, fy = v - y0;
      const i00 = (y0 * sw + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + sw * 4;
      const i11 = i01 + 4;
      const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
      od[o++] = sd[i00] * w00 + sd[i10] * w10 + sd[i01] * w01 + sd[i11] * w11;
      od[o++] = sd[i00 + 1] * w00 + sd[i10 + 1] * w10 + sd[i01 + 1] * w01 + sd[i11 + 1] * w11;
      od[o++] = sd[i00 + 2] * w00 + sd[i10 + 2] * w10 + sd[i01 + 2] * w01 + sd[i11 + 2] * w11;
      od[o++] = 255;
    }
  }
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d').putImageData(out, 0, 0);
  return c;
}

/* ------------------------------------------------------------ FILTERS */
function applyFilter(canvas, mode) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data, n = canvas.width * canvas.height;

  if (mode === 'farbe') {
    whiteBalance(d, n);
  } else if (mode === 'grau') {
    whiteBalance(d, n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const g = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
      d[j] = d[j + 1] = d[j + 2] = g;
    }
  } else if (mode === 'sw') {
    binarize(d, canvas.width, canvas.height);
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

function whiteBalance(d, n) {
  // lift the 97th percentile of each channel to white, keep black point
  const lut = [];
  for (let ch = 0; ch < 3; ch++) {
    const hist = new Uint32Array(256);
    for (let i = 0, j = ch; i < n; i++, j += 4) hist[d[j]]++;
    let acc = 0, hi = 255;
    const target = n * 0.97;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= target) { hi = v; break; } }
    if (hi < 90) hi = 90;
    const t = new Uint8Array(256);
    for (let v = 0; v < 256; v++) {
      let x = (v / hi) * 255;
      if (x > 255) x = 255;
      t[v] = x;
    }
    lut.push(t);
  }
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    d[j] = lut[0][d[j]];
    d[j + 1] = lut[1][d[j + 1]];
    d[j + 2] = lut[2][d[j + 2]];
  }
}

function binarize(d, w, h) {
  const n = w * h;
  const gray = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) gray[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;

  // integral image for local mean (Int32 is safe: w*h*255 stays below 2^31 at MAX_EDGE)
  const sat = new Int32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      rowSum += gray[y * w + x];
      sat[(y + 1) * (w + 1) + (x + 1)] = sat[y * (w + 1) + (x + 1)] + rowSum;
    }
  }
  const r = Math.max(8, Math.round(Math.min(w, h) / 22));
  const C = 11;
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const s = sat[(y1 + 1) * (w + 1) + (x1 + 1)] - sat[y0 * (w + 1) + (x1 + 1)]
              - sat[(y1 + 1) * (w + 1) + x0] + sat[y0 * (w + 1) + x0];
      const mean = s / area;
      const i = y * w + x;
      const v = gray[i] > mean - C ? 255 : 0;
      const j = i * 4;
      d[j] = d[j + 1] = d[j + 2] = v;
    }
  }
}

/* ------------------------------------------------------------ CAPTURE */
const shotCanvas = document.createElement('canvas');

let processing = false;

async function capture() {
  if (!stream || !videoEl.videoWidth || processing) return;
  processing = true;
  flash();
  const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
  shotCanvas.width = vw; shotCanvas.height = vh;
  shotCanvas.getContext('2d').drawImage(videoEl, 0, 0, vw, vh);

  const quad = lastQuad ? lastQuad.map((p) => [p[0], p[1]]) : [[0, 0], [vw, 0], [vw, vh], [0, vh]];
  const original = await canvasToBlob(shotCanvas, 0.92);

  const rec = {
    id: 'p' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
    order: pages.length ? Math.max(...pages.map((p) => p.order)) + 1 : 0,
    mode: 'farbe',
    corners: quad,
    srcW: vw, srcH: vh,
    original,
  };
  const slow = setTimeout(() => busy(true, 'Seite wird verarbeitet'), 400);
  try {
    await processPage(rec);
    pages.push(rec);
    sortPages();
    await dbPut(rec);
    updateCount();
    addStripThumb(rec);
    schedulePdf();
    maybeOcr();
  } catch (e) {
    toast('Seite konnte nicht verarbeitet werden');
  } finally {
    clearTimeout(slow);
    busy(false);
    processing = false;
    shutterLock = Date.now() + 1200;
    lastQuad = null; stableCount = 0;
  }
}

async function processPage(rec) {
  const bmp = await blobToBitmap(rec.original);
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  if (bmp.close) bmp.close();
  const sx = bmp.width / rec.srcW, sy = bmp.height / rec.srcH;
  const quad = rec.corners.map((p) => [p[0] * sx, p[1] * sy]);
  const [w, h] = targetSize(quad);
  let out = warp(c, quad, w, h);
  if (!out) { out = c; }
  applyFilter(out, rec.mode);
  rec.processed = await canvasToBlob(out, 0.88);
  rec.w = out.width; rec.h = out.height;
}

function flash() {
  const f = $('flash');
  f.classList.remove('on');
  void f.offsetWidth;
  f.classList.add('on');
}

function updateCount() {
  const n = pages.length;
  $('count').textContent = n;
  $('btn-pages').hidden = n === 0;
  $('strip').hidden = n === 0;
  setQuickShare();
}

function addStripThumb(rec) {
  const url = URL.createObjectURL(rec.processed);
  const img = new Image();
  img.src = url;
  img.className = 'thumb';
  img.onclick = () => show('pages');
  const strip = $('strip');
  strip.appendChild(img);
  strip.scrollLeft = strip.scrollWidth;
  while (strip.children.length > 6) strip.removeChild(strip.firstChild);
}

function rebuildStrip() {
  const strip = $('strip');
  strip.innerHTML = '';
  pages.slice(-6).forEach(addStripThumbRaw);
  function addStripThumbRaw(rec) {
    const img = new Image();
    img.src = URL.createObjectURL(rec.processed);
    img.className = 'thumb';
    img.onclick = () => show('pages');
    strip.appendChild(img);
  }
}

/* -------------------------------------------------------- PAGES VIEW */
function renderPages() {
  const grid = $('grid');
  grid.innerHTML = '';
  sortPages();
  pages.forEach((rec, i) => {
    const cell = document.createElement('div');
    cell.className = 'cell';
    const img = new Image();
    img.src = URL.createObjectURL(rec.processed);
    cell.appendChild(img);
    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = i + 1;
    cell.appendChild(num);
    const del = document.createElement('button');
    del.className = 'del';
    del.setAttribute('aria-label', 'Seite löschen');
    del.textContent = '\u00d7';
    del.onclick = async (e) => {
      e.stopPropagation();
      pages = pages.filter((p) => p.id !== rec.id);
      await dbDel(rec.id);
      schedulePdf();
      maybeOcr();
      updateCount();
      rebuildStrip();
      renderPages();
    };
    cell.appendChild(del);
    cell.onclick = () => openEdit(rec.id);
    grid.appendChild(cell);
  });
  $('pages-empty').hidden = pages.length > 0;
  $('btn-share').hidden = pages.length === 0;
  $('pages-title').textContent = pages.length === 1 ? '1 Seite' : pages.length + ' Seiten';
}

/* ---------------------------------------------------------- EDIT VIEW */
let editRec = null;
let editBmpCanvas = null;
let editPts = null;      // in source-image coords
let editScale = 1, editOffX = 0, editOffY = 0;
let dragIdx = -1;
const ec = $('editcanvas');
const ectx = ec.getContext('2d');

async function openEdit(id) {
  editRec = pages.find((p) => p.id === id);
  if (!editRec) return;
  busy(true, 'Lade');
  const bmp = await blobToBitmap(editRec.original);
  editBmpCanvas = document.createElement('canvas');
  editBmpCanvas.width = bmp.width; editBmpCanvas.height = bmp.height;
  editBmpCanvas.getContext('2d').drawImage(bmp, 0, 0);
  if (bmp.close) bmp.close();
  const sx = editBmpCanvas.width / editRec.srcW, sy = editBmpCanvas.height / editRec.srcH;
  editPts = editRec.corners.map((p) => [p[0] * sx, p[1] * sy]);
  document.querySelectorAll('#modes button').forEach((b) => b.classList.toggle('active', b.dataset.mode === editRec.mode));
  busy(false);
  show('edit');
  requestAnimationFrame(layoutEdit);
}

function layoutEdit() {
  const wrap = $('editwrap');
  const W = wrap.clientWidth, H = wrap.clientHeight;
  if (!W || !H || !editBmpCanvas) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  ec.width = Math.round(W * dpr); ec.height = Math.round(H * dpr);
  ec.style.width = W + 'px'; ec.style.height = H + 'px';
  ectx.setTransform(dpr, 0, 0, dpr, 0, 0);
  editScale = Math.min(W / editBmpCanvas.width, H / editBmpCanvas.height);
  editOffX = (W - editBmpCanvas.width * editScale) / 2;
  editOffY = (H - editBmpCanvas.height * editScale) / 2;
  drawEdit();
}

function s2v(p) { return [p[0] * editScale + editOffX, p[1] * editScale + editOffY]; }
function v2s(p) { return [(p[0] - editOffX) / editScale, (p[1] - editOffY) / editScale]; }

function drawEdit() {
  if (!editBmpCanvas) return;
  const W = ec.width / (Math.min(window.devicePixelRatio || 1, 2));
  const H = ec.height / (Math.min(window.devicePixelRatio || 1, 2));
  ectx.clearRect(0, 0, W, H);
  ectx.drawImage(editBmpCanvas, editOffX, editOffY, editBmpCanvas.width * editScale, editBmpCanvas.height * editScale);
  const pts = editPts.map(s2v);
  ectx.beginPath();
  ectx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < 4; i++) ectx.lineTo(pts[i][0], pts[i][1]);
  ectx.closePath();
  ectx.fillStyle = 'rgba(45,200,120,0.18)';
  ectx.fill();
  ectx.lineWidth = 2;
  ectx.strokeStyle = '#2dc878';
  ectx.stroke();
  for (const p of pts) {
    ectx.beginPath();
    ectx.arc(p[0], p[1], 11, 0, Math.PI * 2);
    ectx.fillStyle = 'rgba(255,255,255,0.95)';
    ectx.fill();
    ectx.lineWidth = 2;
    ectx.strokeStyle = '#2dc878';
    ectx.stroke();
  }
}

function pointerPos(e) {
  const r = ec.getBoundingClientRect();
  const t = e.touches && e.touches[0] ? e.touches[0] : e;
  return [t.clientX - r.left, t.clientY - r.top];
}

function onDown(e) {
  if (!editPts) return;
  const p = pointerPos(e);
  let best = -1, bestD = 34;
  editPts.forEach((sp, i) => {
    const v = s2v(sp);
    const d = Math.hypot(v[0] - p[0], v[1] - p[1]);
    if (d < bestD) { bestD = d; best = i; }
  });
  dragIdx = best;
  if (dragIdx >= 0) e.preventDefault();
}
function onMove(e) {
  if (dragIdx < 0) return;
  e.preventDefault();
  const p = v2s(pointerPos(e));
  p[0] = Math.max(0, Math.min(editBmpCanvas.width, p[0]));
  p[1] = Math.max(0, Math.min(editBmpCanvas.height, p[1]));
  editPts[dragIdx] = p;
  drawEdit();
}
function onUp() { dragIdx = -1; }

ec.addEventListener('touchstart', onDown, { passive: false });
ec.addEventListener('touchmove', onMove, { passive: false });
ec.addEventListener('touchend', onUp);
ec.addEventListener('mousedown', onDown);
window.addEventListener('mousemove', onMove);
window.addEventListener('mouseup', onUp);
window.addEventListener('resize', () => { if (currentView === 'edit') layoutEdit(); });

/* ------------------------------------------------------------- EXPORT */
function strBytes(s) {
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff;
  return a;
}

async function buildPDF(recs) {
  const parts = [];
  let len = 0;
  const offsets = [0];
  const push = (chunk) => {
    const a = typeof chunk === 'string' ? strBytes(chunk) : chunk;
    parts.push(a); len += a.length;
  };
  const mark = () => { offsets.push(len); };

  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  const n = recs.length;
  const pageIds = [];
  for (let i = 0; i < n; i++) pageIds.push(3 + i * 3);

  mark(); // obj 1
  push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  mark(); // obj 2
  push('2 0 obj\n<< /Type /Pages /Kids [' + pageIds.map((id) => id + ' 0 R').join(' ') + '] /Count ' + n + ' >>\nendobj\n');

  const A4W = 595.276, A4H = 841.89;

  for (let i = 0; i < n; i++) {
    const rec = recs[i];
    const bytes = new Uint8Array(await rec.processed.arrayBuffer());
    const iw = rec.w, ih = rec.h;
    const portrait = ih >= iw;
    const pw = portrait ? A4W : A4H;
    const ph = portrait ? A4H : A4W;
    const s = Math.min(pw / iw, ph / ih);
    const dw = iw * s, dh = ih * s;
    const dx = (pw - dw) / 2, dy = (ph - dh) / 2;

    const pid = pageIds[i], cid = pid + 1, xid = pid + 2;
    const content = 'q\n' + dw.toFixed(2) + ' 0 0 ' + dh.toFixed(2) + ' ' + dx.toFixed(2) + ' ' + dy.toFixed(2) + ' cm\n/Im0 Do\nQ\n';

    mark();
    push(pid + ' 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pw.toFixed(3) + ' ' + ph.toFixed(3) + '] '
      + '/Resources << /XObject << /Im0 ' + xid + ' 0 R >> /ProcSet [/PDF /ImageC] >> /Contents ' + cid + ' 0 R >>\nendobj\n');

    mark();
    push(cid + ' 0 obj\n<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream\nendobj\n');

    mark();
    push(xid + ' 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + iw + ' /Height ' + ih
      + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + bytes.length + ' >>\nstream\n');
    push(bytes);
    push('\nendstream\nendobj\n');
  }

  const objCount = 2 + n * 3;
  const xrefStart = len;
  let xref = 'xref\n0 ' + (objCount + 1) + '\n0000000000 65535 f \n';
  for (let i = 1; i <= objCount; i++) {
    xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  push(xref);
  push('trailer\n<< /Size ' + (objCount + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefStart + '\n%%EOF\n');

  return new Blob(parts, { type: 'application/pdf' });
}

/* The PDF is built when the share screen opens, not when the button is
   tapped. iOS only allows navigator.share() inside a user gesture, and an
   await in between loses it. With the blob ready, the tap stays synchronous. */
let pdfCache = null;
let buildingPdf = false;
let pdfTimer = null;

function invalidatePdf() { pdfCache = null; }

/* Das PDF entsteht im Hintergrund, sobald sich die Seiten ändern.
   Dadurch ist Teilen ein einziger Tipp und öffnet das Teilen-Menü sofort. */
function schedulePdf() {
  invalidatePdf();
  setQuickShare();
  clearTimeout(pdfTimer);
  pdfTimer = setTimeout(buildPdfBackground, 350);
}

async function buildPdfBackground() {
  if (!pages.length || buildingPdf) return;
  buildingPdf = true;
  try {
    sortPages();
    pdfCache = await buildPDF(pages);
  } catch (e) {
    pdfCache = null;
  } finally {
    buildingPdf = false;
    setQuickShare();
    if (currentView === 'share') setExportEnabled(!!pdfCache);
  }
}

function setQuickShare() {
  const b = $('btn-quickshare');
  if (!b) return;
  b.hidden = pages.length === 0;
  b.disabled = !pdfCache;
  b.textContent = pdfCache ? 'Teilen' : 'PDF läuft';
}

function setExportEnabled(on) {
  $('btn-do-share').disabled = !on;
  $('btn-do-save').disabled = !on;
  $('btn-do-share').textContent = on ? 'Teilen' : 'PDF wird erstellt';
}

async function prepareShare() {
  if (typeof updateNameHint === 'function') updateNameHint();
  if (typeof applyOcrName === 'function') applyOcrName();
  $('fname').value = $('fname').value || defaultName();
  $('share-info').textContent = pages.length === 1 ? '1 Seite' : pages.length + ' Seiten';
  const jpgOk = pages.length === 1;
  $('fmt-jpg').disabled = !jpgOk;
  if (!jpgOk) $('fmt-pdf').checked = true;
  setExportEnabled(!!pdfCache);
  if (pdfCache || buildingPdf) return;
  clearTimeout(pdfTimer);
  await buildPdfBackground();
  if (!pdfCache) toast('PDF konnte nicht erstellt werden');
}

function currentName() {
  const raw = ($('fname').value || defaultName()).replace(/[\\/:*?"<>|]/g, '-').trim();
  return raw || defaultName();
}

/* synchronous: everything it needs is already in memory */
function makeFile() {
  const name = currentName();
  if ($('fmt-jpg').checked && pages.length === 1) {
    return new File([pages[0].processed], name + '.jpg', { type: 'image/jpeg' });
  }
  if (!pdfCache) return null;
  return new File([pdfCache], name + '.pdf', { type: 'application/pdf' });
}

function doShare() {
  const file = makeFile();
  if (!file) { toast('PDF ist noch nicht fertig'); return; }
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file], title: file.name }).catch((e) => {
      if (e && e.name === 'AbortError') return;
      toast('Teilen nicht möglich, Datei wird gespeichert');
      download(file);
    });
    return;
  }
  download(file);
}

function doSave() {
  const file = makeFile();
  if (!file) { toast('PDF ist noch nicht fertig'); return; }
  download(file);
}

function download(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function clearAll() {
  for (const p of pages) await dbDel(p.id);
  pages = [];
  $('fname').value = '';
  $('fname').dataset.edited = '';
  invalidatePdf();
  clearTimeout(pdfTimer);
  if (typeof ocrReset === 'function') ocrReset();
  updateCount();
  rebuildStrip();
  show('cam');
}

function maybeOcr() {
  if (typeof ocrFirstPage === 'function') {
    try { ocrFirstPage(); } catch (e) { /* OCR darf den Ablauf nie blockieren */ }
  }
}

/* --------------------------------------------------------------- WIRE */
$('fname').addEventListener('input', () => { $('fname').dataset.edited = '1'; });
$('btn-shutter').onclick = () => { shutterLock = Date.now() + 1200; capture(); };
$('btn-auto').onclick = () => {
  autoMode = !autoMode;
  $('btn-auto').classList.toggle('active', autoMode);
  $('btn-auto').textContent = autoMode ? 'Auto' : 'Manuell';
  toast(autoMode ? 'Auto-Auslöser an' : 'Auto-Auslöser aus');
};
$('btn-pages').onclick = () => show('pages');
$('btn-quickshare').onclick = () => {
  if (!pdfCache) { toast('PDF wird noch erstellt'); return; }
  $('fname').value = $('fname').value || (typeof ocrName === 'string' && ocrName ? ocrName : defaultName());
  doShare();
};
$('btn-back-cam').onclick = () => show('cam');
$('btn-share').onclick = () => show('share');
$('btn-share-back').onclick = () => show('pages');
$('btn-do-share').onclick = doShare;
$('btn-do-save').onclick = doSave;
$('btn-clear').onclick = () => {
  if (confirm('Alle Seiten löschen?')) clearAll();
};
$('btn-edit-cancel').onclick = () => show('pages');
$('btn-edit-full').onclick = () => {
  editPts = [[0, 0], [editBmpCanvas.width, 0], [editBmpCanvas.width, editBmpCanvas.height], [0, editBmpCanvas.height]];
  drawEdit();
};
$('btn-edit-save').onclick = async () => {
  busy(true, 'Wird zugeschnitten');
  const sx = editRec.srcW / editBmpCanvas.width, sy = editRec.srcH / editBmpCanvas.height;
  editRec.corners = editPts.map((p) => [p[0] * sx, p[1] * sy]);
  try {
    await processPage(editRec);
    await dbPut(editRec);
    schedulePdf();
    maybeOcr();
  } catch (e) {
    busy(false); toast('Fehler: ' + e.message); return;
  }
  busy(false);
  rebuildStrip();
  show('pages');
};
document.querySelectorAll('#modes button').forEach((b) => {
  b.onclick = async () => {
    document.querySelectorAll('#modes button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    editRec.mode = b.dataset.mode;
    busy(true, 'Wird angewendet');
    const sx = editRec.srcW / editBmpCanvas.width, sy = editRec.srcH / editBmpCanvas.height;
    editRec.corners = editPts.map((p) => [p[0] * sx, p[1] * sy]);
    try { await processPage(editRec); await dbPut(editRec); schedulePdf(); } catch (e) { toast('Fehler: ' + e.message); }
    busy(false);
    rebuildStrip();
  };
});
$('btn-retry-cam').onclick = () => { stopCamera(); startCamera(); };

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopCamera();
  else if (currentView === 'cam') startCamera();
});

/* ---------------------------------------------------------------- BOOT */
(async function boot() {
  try {
    db = await openDB();
    pages = await dbAll();
    sortPages();
  } catch (e) {
    pages = [];
    toast('Speicher nicht verfügbar, Seiten gehen beim Schließen verloren');
  }
  updateCount();
  rebuildStrip();
  if (pages.length) { schedulePdf(); maybeOcr(); }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $('cam-error').classList.add('on');
    $('cam-error-msg').textContent = 'Dieser Browser erlaubt keinen Kamerazugriff. Seite über https öffnen.';
  }
  show('cam');
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();

/* test hooks (used by the automated check, harmless in production) */
window.__scan = { findDocument, solveHomography, warp, buildPDF, targetSize, binarize, whiteBalance, convexHull, maxAreaQuad, orderQuad, polyArea };
