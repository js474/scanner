/* Automatische Benennung: OCR des oberen Bereichs der ersten Seite.
   Läuft komplett lokal im Browser, nichts wird hochgeladen. */
'use strict';

const OCR_BASE = 'vendor/tesseract/';

let ocrWorker = null;
let ocrLoading = null;

function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = res;
    s.onerror = () => rej(new Error('Skript nicht ladbar: ' + src));
    document.head.appendChild(s);
  });
}

async function getWorker() {
  if (ocrWorker) return ocrWorker;
  if (ocrLoading) return ocrLoading;
  ocrLoading = (async () => {
    if (!window.Tesseract) await loadScript(OCR_BASE + 'tesseract.min.js');
    const w = await Tesseract.createWorker('deu', 1, {
      workerPath: OCR_BASE + 'worker.min.js',
      corePath: OCR_BASE,
      langPath: OCR_BASE + 'lang',
      gzip: false,
cacheMethod: 'none',
    });
    ocrWorker = w;
    return w;
  })();
  try {
    return await ocrLoading;
  } finally {
    ocrLoading = null;
  }
}

/* Oberer Teil der Seite, auf eine für OCR gute Breite skaliert. */
async function ocrCrop(blob, topFraction) {
  const bmp = await blobToBitmap(blob);
  const sw = bmp.width, sh = bmp.height;
  const cropH = Math.max(80, Math.round(sh * topFraction));
  const targetW = Math.min(1800, Math.max(1100, sw));
  const scale = targetW / sw;
  const c = document.createElement('canvas');
  c.width = Math.round(sw * scale);
  c.height = Math.round(cropH * scale);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, sw, cropH, 0, 0, c.width, c.height);
  if (bmp.close) bmp.close();
  return c;
}

const MONTHS = {
  januar: 1, februar: 2, 'märz': 3, maerz: 3, april: 4, mai: 5, juni: 6,
  juli: 7, august: 8, september: 9, oktober: 10, november: 11, dezember: 12,
};

function pad2(n) { return String(n).padStart(2, '0'); }

function plausible(y, m, d) {
  const now = new Date().getFullYear();
  return y >= 1990 && y <= now + 1 && m >= 1 && m <= 12 && d >= 1 && d <= 31;
}

function findDate(text) {
  let m = text.match(/\b(\d{1,2})\s*\.\s*(\d{1,2})\s*\.\s*(\d{4})\b/);
  if (m && plausible(+m[3], +m[2], +m[1])) return `${m[3]}-${pad2(+m[2])}-${pad2(+m[1])}`;

  m = text.match(/\b(\d{1,2})\s*\.\s*([A-Za-zÄÖÜäöü]+)\s+(\d{4})\b/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon && plausible(+m[3], mon, +m[1])) return `${m[3]}-${pad2(mon)}-${pad2(+m[1])}`;
  }

  m = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (m && plausible(+m[1], +m[2], +m[3])) return `${m[1]}-${m[2]}-${m[3]}`;

  m = text.match(/\b(\d{1,2})\s*\.\s*(\d{1,2})\s*\.\s*(\d{2})\b/);
  if (m) {
    const y = 2000 + +m[3];
    if (plausible(y, +m[2], +m[1])) return `${y}-${pad2(+m[2])}-${pad2(+m[1])}`;
  }
  return null;
}

const ORG_RE = /(\bGmbH\b|\bAG\b|\bKG\b|\bmbH\b|\bUG\b|\bSE\b|\be\.?\s?V\.?\b|\bOHG\b|\bGbR\b|Sparkasse|Volksbank|Raiffeisen|Versicherung|Finanzamt|Stadtwerke|Stadt\s+\w|Markt\s+\w|Marktgemeinde|Gemeinde|Landratsamt|Landkreis|Zweckverband|Wasserversorgung|Abwasser|Amtsgericht|Krankenkasse|Bank\b|Energie|Telekom|Vodafone|Hausverwaltung|Notar|Rechtsanwalt|Kanzlei|Steuerberat|Autohaus|Apotheke|Klinik|Dachdecker|Zimmerei|Sanit|Elektro|Heizung|Immobilien)/i;

const DOCTYPES = [
  'Abrechnung', 'Gebührenbescheid', 'Beitragsbescheid', 'Zahlungsaufforderung',
  'Abschlagsrechnung', 'Jahresrechnung', 'Mahnbescheid',
  'Rechnung', 'Mahnung', 'Angebot', 'Auftragsbestätigung', 'Lieferschein',
  'Kostenvoranschlag', 'Vertrag', 'Kündigung', 'Bescheid', 'Steuerbescheid',
  'Mietvertrag', 'Kaufvertrag', 'Jahresabrechnung', 'Nebenkostenabrechnung',
  'Hausgeldabrechnung', 'Betriebskostenabrechnung', 'Kontoauszug', 'Gehaltsabrechnung',
  'Lohnabrechnung', 'Zahlungserinnerung', 'Gutschrift', 'Bestätigung', 'Protokoll',
  'Grundbuchauszug', 'Exposé', 'Darlehensvertrag', 'Versicherungsschein', 'Police',
  'Mitteilung', 'Einladung', 'Antrag', 'Quittung', 'Beschluss', 'Teilungserklärung',
];

const DOCTYPES_BY_LENGTH = DOCTYPES.slice().sort((a, b) => b.length - a.length);

/* Verhindert, dass Bruchstuecke aus einem Logo als Absender durchgehen
   (z. B. "i markt r"). */
function looksLikeText(l) {
  if (l.length < 6) return false;
  const letters = (l.match(/[A-Za-zÄÖÜäöüß]/g) || []).length;
  if (letters < 6 || letters / l.length < 0.55) return false;
  const toks = l.split(/\s+/).filter(Boolean);
  const stubs = toks.filter((t) => t.replace(/[^A-Za-zÄÖÜäöüß]/g, '').length <= 2).length;
  if (toks.length >= 2 && stubs / toks.length > 0.4) return false;
  return /[A-Za-zÄÖÜäöüß]{4,}/.test(l);
}

/* "Markt Wiggensbach, Marktplatz 3, 87487 Wiggensbach" -> "Markt Wiggensbach" */
function senderHead(l) {
  const first = l.split(',')[0].trim();
  if (first.length >= 4 && /[A-Za-zÄÖÜäöüß]{4,}/.test(first)) return first;
  return l;
}

const NOISE_RE = /^(telefon|tel\.?|fax|e-?mail|www\.|http|iban|bic|ust-?idnr|steuernummer|hrb |amtsgericht sitz|seite \d)/i;

function cleanLine(s) {
  return s.replace(/[|_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function tidy(s, max) {
  let t = s.replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim();
  t = t.replace(/^[-–,.;:]+|[-–,.;:]+$/g, '').trim();
  if (t.length > max) {
    t = t.slice(0, max);
    const cut = t.lastIndexOf(' ');
    if (cut > max * 0.5) t = t.slice(0, cut);
  }
  return t.trim();
}

/* Baut aus OCR-Rohtext einen Dateinamen, oder null wenn nichts Brauchbares drin ist. */
function buildNameFromText(raw) {
  if (!raw) return null;
  const all = raw.replace(/\r/g, '');
  const lines = all.split('\n').map(cleanLine).filter((l) => l.length > 1);
  if (!lines.length) return null;

  const date = findDate(all);

  // Absender
  let sender = null;
  for (const l of lines.slice(0, 14)) {
    if (NOISE_RE.test(l) || !looksLikeText(l)) continue;
    if (ORG_RE.test(l) && l.length <= 90) { sender = senderHead(l); break; }
  }
  if (!sender) {
    for (const l of lines.slice(0, 6)) {
      if (NOISE_RE.test(l) || !looksLikeText(l)) continue;
      if (/\d{4,}/.test(l)) continue;
      if (/^\d/.test(l)) continue;
      if (l.length <= 70) { sender = senderHead(l); break; }
    }
  }

  // Betreff
  let subject = null;
  for (const l of lines) {
    const m = l.match(/^(?:betreff|betr\.?|thema)\s*[:.]?\s*(.{3,})$/i);
    if (m) { subject = m[1]; break; }
  }
  if (!subject) {
    const gi = lines.findIndex((l) => /^(sehr geehrt|hallo|liebe|guten tag|sehr verehrt)/i.test(l));
    if (gi > 0) {
      for (let i = gi - 1; i >= Math.max(0, gi - 3); i--) {
        const cand = lines[i];
        if (cand.length >= 6 && cand.length <= 80 && !NOISE_RE.test(cand) && !/^\d+$/.test(cand)) {
          subject = cand; break;
        }
      }
    }
  }

  // Dokumentart
  // Längere Begriffe zuerst und nur am Wortanfang, sonst findet "Rechnung"
  // sich selbst in "Abrechnung" und die Dokumentart wird falsch.
  let doctype = null;
  const lower = all.toLowerCase();
  for (const dt of DOCTYPES_BY_LENGTH) {
    const re = new RegExp('(^|[^a-zäöüß])' + dt.toLowerCase(), 'i');
    if (re.test(lower)) { doctype = dt; break; }
  }

  let tail = '';
  if (subject) {
    tail = tidy(subject, 48);
    if (doctype && !tail.toLowerCase().includes(doctype.toLowerCase()) && tail.length < 30) {
      tail = doctype + ' ' + tail;
    }
  } else if (doctype) {
    tail = doctype;
  }

  const senderClean = sender ? tidy(sender, 38) : '';
  if (!senderClean && !tail) return null;

  const parts = [date || null, senderClean || null, tail || null].filter(Boolean);
  const name = tidy(parts.join(' '), 80);
  return name.length >= 6 ? name : null;
}

/* ---------------------------------------------------------- Ablauf */
let ocrState = 'idle';          // idle | running | done | failed | unavailable
let ocrName = null;
let ocrForPageId = null;
let ocrQueued = false;

function ocrReset() {
  ocrState = 'idle';
  ocrName = null;
  ocrForPageId = null;
  updateNameHint();
}

async function ocrFirstPage() {
  if (!pages.length) { ocrReset(); return; }
  sortPages();
  const rec = pages[0];
  if (ocrState === 'running') { ocrQueued = true; return; }
  if (ocrState === 'done' && ocrForPageId === rec.id) return;

  // Schon einmal gelesen: Name steckt bei der Seite, kein zweiter Durchlauf
  if (rec.suggestedName === '') {
    ocrName = null;
    ocrForPageId = rec.id;
    ocrState = 'failed';
    updateNameHint();
    return;
  }
  if (rec.suggestedName) {
    ocrName = rec.suggestedName;
    ocrForPageId = rec.id;
    ocrState = 'done';
    updateNameHint();
    applyOcrName();
    return;
  }

  ocrState = 'running';
  ocrForPageId = rec.id;
  updateNameHint();
  try {
    const worker = await getWorker();
    const canvas = await ocrCrop(rec.processed, 0.55);
    const out = await worker.recognize(canvas);
    const text = out && out.data ? out.data.text : '';
    ocrName = buildNameFromText(text);
    ocrState = ocrName ? 'done' : 'failed';
    rec.suggestedName = ocrName || '';
    try { await dbPut(rec); } catch (e) { /* Name ist nur Komfort */ }
  } catch (e) {
    ocrState = 'unavailable';
    ocrName = null;
  }
  updateNameHint();
  applyOcrName();
  if (ocrQueued) { ocrQueued = false; ocrState = 'idle'; ocrFirstPage(); }
}

function applyOcrName() {
  if (!ocrName) return;
  const f = $('fname');
  if (!f) return;
  if (f.dataset.edited === '1') return;
  f.value = ocrName;
}

function updateNameHint() {
  const el = $('name-hint');
  if (!el) return;
  if (ocrState === 'running') { el.textContent = 'Name wird aus Seite 1 gelesen'; el.hidden = false; return; }
  if (ocrState === 'done') { el.textContent = 'Name aus Seite 1 erkannt, änderbar'; el.hidden = false; return; }
  if (ocrState === 'failed') { el.textContent = 'Auf Seite 1 war kein brauchbarer Name lesbar'; el.hidden = false; return; }
  if (ocrState === 'unavailable') { el.textContent = 'Texterkennung nicht verfügbar, Datum als Name'; el.hidden = false; return; }
  el.hidden = true;
}

window.__ocr = { buildNameFromText, findDate, ocrCrop, getWorker };
