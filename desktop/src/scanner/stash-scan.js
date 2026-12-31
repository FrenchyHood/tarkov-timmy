// Stash scanner: reads items off a screenshot of the Tarkov stash. Nothing touches the game; it only looks
// at the screenshot Tarkov saved. Steps:
//   1. find the stash grid (its position is fixed relative to the screen size, then fine-tuned)
//   2. follow the border lines between items to get every item's exact place and size
//   3. OCR the strip at the top of every grid row, where each item prints its short name (top-right); items
//      whose name wasn't read cleanly get a second, closer look
//   4. match those labels to tarkov.dev items of that size, treating lookalike characters (8/B, 0/O/D...) as equal
//   5. when several items share a short name (e.g. "PS" ammo in 10 calibers), compare the screenshot with
//      each candidate's official stash icon and pick the closest
//   6. do the same for any opened case (its window can be anywhere)
//   7. check each item's bottom-right corner for the found-in-raid mark, and read ammo stack counts
const { nativeImage, BrowserWindow } = require("electron");
const fs = require("fs");
const path = require("path");
const FIR = require("./fir-template.json");

// ---------- images (BGRA bitmaps from nativeImage) ----------

function loadImage(file) {
  const img = nativeImage.createFromPath(file);
  if (img.isEmpty()) throw new Error(`can't read ${file}`);
  const { width: w, height: h } = img.getSize();
  return { w, h, px: img.toBitmap() };
}
const lum = (img, x, y) => {
  const i = (y * img.w + x) * 4;
  return 0.114 * img.px[i] + 0.587 * img.px[i + 1] + 0.299 * img.px[i + 2];
};

// ---------- 1. grid ----------

// The stash UI is laid out for 1920x1080 and scaled to the screen height, centred horizontally on wider
// screens. At 1080p the grid starts at (1265, 78) with 63 px cells; we then search nearby for the exact fit.
function detectGrid(img) {
  const s = Math.min(img.h / 1080, img.w / 1920);
  const uiX = (img.w - 1920 * s) / 2, uiY = (img.h - 1080 * s) / 2;
  const expect = { x0: uiX + 1265.25 * s, y0: uiY + 78 * s, c: 63 * s };
  const c0 = Math.round(expect.c);

  // Gradient profiles across the expected grid area; grid lines show up as periodic peaks.
  const rx0 = Math.max(1, Math.round(expect.x0 - c0)), rx1 = Math.min(img.w - 1, Math.round(expect.x0 + 11 * c0));
  const ry0 = Math.max(1, Math.round(expect.y0 - c0)), ry1 = Math.min(img.h - 1, Math.round(expect.y0 + 9 * c0));
  const gx = new Float64Array(rx1 - rx0), gy = new Float64Array(ry1 - ry0);
  for (let y = ry0; y < ry1; y += 2) for (let x = rx0; x < rx1; x++) gx[x - rx0] += Math.abs(lum(img, x, y) - lum(img, x - 1, y));
  for (let x = rx0; x < rx1; x += 2) for (let y = ry0; y < ry1; y++) gy[y - ry0] += Math.abs(lum(img, x, y) - lum(img, x, y - 1));

  // For each cell size near the expected one: the best offset near the expected origin.
  const fit = (prof, start, expectOrigin) => {
    const mean = prof.reduce((a, b) => a + b, 0) / prof.length;
    return [-2, -1, 0, 1, 2].map((d) => {
      const T = c0 + d;
      let best = null;
      for (let off = 0; off < T; off++) {
        let sum = 0, n = 0;
        for (let i = off; i < prof.length; i += T) { sum += prof[i] + (prof[i + 1] ?? 0); n++; }
        const strength = sum / n / (2 * mean || 1);
        // Prefer origins close to where the layout says the grid should be.
        let origin = start + off;
        while (origin - T > expectOrigin - T / 2) origin -= T;
        while (origin < expectOrigin - T / 2) origin += T;
        const score = strength - Math.abs(origin - expectOrigin) / T * 0.3;
        if (!best || score > best.score) best = { T, origin, strength, score };
      }
      return best;
    });
  };
  // Cells are square, so columns and rows vote on one size together. (Big cases hide enough row lines that
  // the rows alone can't tell 84 px from 85, and being 1 px off drifts a whole label by the bottom row.)
  const xs = fit(gx, rx0, expect.x0), ys = fit(gy, ry0, expect.y0);
  const size = xs.map((f, n) => f.score + ys[n].score).reduce((b, v, n, all) => (v > all[b] ? n : b), 0);
  const fx = xs[size], fy = ys[size];
  if (fx.strength < 1.3 || fy.strength < 1.3) return null; // no grid here: not a stash screenshot
  const c = fx.T;
  const bottom = Math.min(img.h - 2, uiY + 949 * s);
  // Candidate row positions. In a scrolled stash the edges of big items (armour, backpacks) can out-vote the
  // real grid lines, so we collect a few plausible positions here and let the OCR pick (see pickRows):
  // the grid-line peaks within half a cell, plus where label text starts (text below, gap above), each +-3 px.
  const x0 = fx.origin, w = 10 * c;
  const textPx = (y) => {
    if (y < 0 || y >= img.h) return 0;
    let n = 0;
    for (let x = x0; x < x0 + w; x += 2) {
      const i = (y * img.w + x) * 4;
      const b = img.px[i], gr = img.px[i + 1], r = img.px[i + 2];
      const mn = Math.min(r, gr, b), mx = Math.max(r, gr, b);
      if (mn > 150 && mx - mn < 45) n++;
    }
    return n;
  };
  const cache = new Map();
  const px = (y) => (cache.has(y) ? cache.get(y) : (cache.set(y, textPx(y)), cache.get(y)));
  const panelTop = expect.y0 - 0.15 * c;
  const lineAt = (y0) => {
    let sum = 0, n = 0;
    for (let y = y0; y < ry1 - 1; y += c) { sum += (gy[y - ry0] ?? 0) + (gy[y - ry0 + 1] ?? 0); n++; }
    return n ? sum / n : 0;
  };
  const edgeAt = (y0) => {
    let s = 0;
    for (let top = y0; top + 20 < bottom; top += c) {
      if (top < panelTop) continue;
      for (let y = top + 1; y < top + 13; y++) s += px(y);
      for (let y = top - 6; y < top; y++) s -= 2 * px(y);
    }
    return s;
  };
  const half = Math.floor(c / 2), base = Math.round(expect.y0);
  const offs = [];
  for (let o = -half; o <= half; o++) offs.push({ y: base + o, line: lineAt(base + o), edge: edgeAt(base + o) });
  const lineTop = Math.max(...offs.map((x) => x.line));
  const cands = new Set([fy.origin]);
  offs.forEach((x, i) => {
    if (x.line >= lineTop * 0.5 && x.line >= (offs[i - 1]?.line ?? 0) && x.line >= (offs[i + 1]?.line ?? 0)) cands.add(x.y);
  });
  cands.add(offs.reduce((a, b2) => (b2.edge > a.edge ? b2 : a)).y);
  const rowCandidates = [...cands].filter((y) => y >= base - half && y <= base + half);
  const rows = Math.max(1, Math.ceil((bottom - fy.origin) / c));
  return { x0: fx.origin, y0: fy.origin, c, cols: 10, rows, bottom, scale: s, strength: Math.min(fx.strength, fy.strength), rowCandidates };
}

// Opened cases (ammo box, junk box, ...) float in a window with a thin gold frame, anywhere on screen. Finds
// those frames and the item grid inside each: { box: {x0,y0,x1,y1}, grid }. Cells are as big as the stash's.
function findWindows(img, c) {
  const u = c / 84, gold = (x, y) => {
    if (x < 0 || y < 0 || x >= img.w || y >= img.h) return false;
    const i = (y * img.w + x) * 4, b = img.px[i], gr = img.px[i + 1], r = img.px[i + 2];
    return r > 170 && gr > 140 && gr < r && r - b > 75;
  };
  // Share of a frame side that is gold (a pixel either way, for scaled screens).
  const side = (x, y, len, vertical) => {
    let n = 0;
    for (let i = 0; i < len; i += 3) if ([-1, 0, 1].some((d) => (vertical ? gold(x + d, y + i) : gold(x + i, y + d)))) n++;
    return n / Math.ceil(len / 3);
  };
  const runs = []; // long horizontal gold lines
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      if (!gold(x, y)) continue;
      const from = x;
      while (gold(x + 1, y)) x++;
      if (x - from > 1.5 * c) runs.push({ y, x0: from, x1: x });
    }
  }
  const out = [];
  for (const t of runs) {
    if (out.some((o) => Math.abs(o.box.y0 - t.y) < 3 && Math.abs(o.box.x0 - t.x0) < 3)) continue;
    const b = runs.find((q) => q.y > t.y + c && Math.abs(q.x0 - t.x0) < 4 && Math.abs(q.x1 - t.x1) < 4
      && side(t.x0, t.y, q.y - t.y, true) > 0.8 && side(t.x1, t.y, q.y - t.y, true) > 0.8);
    if (!b) continue;
    // Inside the frame: a title bar, then the cells. A case that scrolls has a bar on the right.
    const left = t.x0 + 6 * u, top = t.y + 35 * u, cols = (t.x1 - 6 * u - left) / c, rows = (b.y - 7 * u - top) / c;
    const nCols = Math.floor(cols + 0.15), nRows = Math.ceil(rows - 0.15);
    if (nCols < 1 || nRows < 1 || cols - nCols > 0.45) continue; // some other window, not a grid of items
    out.push({
      box: { x0: t.x0, y0: t.y, x1: t.x1, y1: b.y },
      grid: { x0: Math.round(left), y0: Math.round(top), c, cols: nCols, rows: nRows, bottom: Math.round(b.y - 6 * u), strength: 0 },
    });
  }
  return out;
}

// ---------- 2. items ----------

// How much a grid line stands out from the pixels beside it, for one cell's worth of line. In real screenshots
// borders between items score 24+, while the faint lines inside a big item stay under 12.
const BORDER = 18;
function median(a) {
  a.sort((x, y) => x - y);
  return a[a.length >> 1];
}
function lineContrast(img, x, y, len, vertical) {
  let best = -99;
  for (let d = -2; d <= 2; d++) {
    const v = [];
    for (let i = 0; i < len; i += 2) {
      const px = vertical ? x + d : x + i, py = vertical ? y + i : y + d;
      const [ax, ay, bx, by] = vertical ? [px - 3, py, px + 3, py] : [px, py - 3, px, py + 3];
      if (ax < 0 || ay < 0 || bx >= img.w || by >= img.h) continue;
      v.push(lum(img, px, py) - (lum(img, ax, ay) + lum(img, bx, by)) / 2);
    }
    if (v.length > 5) best = Math.max(best, median(v));
  }
  return best;
}

// The grid position is good enough to read labels but can be a few pixels off: line it up with the borders.
function snapGrid(img, g) {
  const c = g.c, rows = Math.floor((g.bottom - g.y0) / c);
  const count = (dx, dy, vertical) => {
    let n = 0;
    for (let r = 1; r < rows; r++) for (let k = 1; k < g.cols; k++) {
      const x = g.x0 + dx + k * c, y = g.y0 + dy + r * c;
      const v = [];
      for (let i = 26; i < c - 6; i += 5) {
        const px = vertical ? x : x + i, py = vertical ? y + i : y;
        const [ax, ay, bx, by] = vertical ? [px - 3, py, px + 3, py] : [px, py - 3, px, py + 3];
        if (bx < img.w && by < img.h) v.push(lum(img, px, py) - (lum(img, ax, ay) + lum(img, bx, by)) / 2);
      }
      if (v.length > 5) n += Math.max(0, Math.min(40, median(v)));
    }
    return n;
  };
  const pick = (f) => { let best = 0, top = f(0) * 1.02; for (let d = -6; d <= 6; d++) { const v = f(d); if (v > top) { top = v; best = d; } } return best; };
  return { ...g, x0: g.x0 + pick((d) => count(d, 0, true)), y0: g.y0 + pick((d) => count(0, d, false)) };
}

// Every item in view: { row, col (right-most column, where its label is), w, h, cut (runs off the bottom) }.
function findItems(img, g, hidden = () => false) {
  const c = g.c, m = Math.round(c * 0.29), rows = Math.floor((g.bottom - g.y0) / c + 0.3);
  const vCache = new Map(), hCache = new Map();
  // Border on the left side of column k (0 = the stash's own left edge), beside row r.
  const vEdge = (k, r) => {
    if (k <= 0 || k >= g.cols) return true;
    const key = k * 100 + r;
    if (!vCache.has(key)) vCache.set(key, lineContrast(img, g.x0 + k * c, g.y0 + r * c + m, Math.min(c - m - 4, g.bottom - (g.y0 + r * c + m)), true) >= BORDER);
    return vCache.get(key);
  };
  // Border on top of row r, above column k.
  const hEdge = (r, k) => {
    const key = r * 100 + k;
    if (!hCache.has(key)) hCache.set(key, lineContrast(img, g.x0 + k * c + 5, g.y0 + r * c, c - 10, false) >= BORDER);
    return hCache.get(key);
  };
  // Empty cells are dark and flat; anything with art in it isn't.
  const busy = (r, k) => {
    let n = 0, sum = 0, sq = 0;
    for (let y = g.y0 + r * c + m; y < Math.min(g.y0 + (r + 1) * c - 6, g.bottom); y += 3) for (let x = g.x0 + k * c + 6; x < g.x0 + (k + 1) * c - 6; x += 3) {
      const v = lum(img, x, y); n++; sum += v; sq += v * v;
    }
    return n > 20 && Math.sqrt(Math.max(0, sq / n - (sum / n) ** 2)) > 5;
  };
  const items = [];
  for (let r = 0; r < rows; r++) {
    for (let k = 0; k < g.cols; k++) {
      // An item's top-right cell: a border on top and on the right.
      // (In the top row a pop-up can hide the border; such items count only if they turn out recognisable.)
      const top = hEdge(r, k);
      if ((!top && r > 0) || !vEdge(k + 1, r)) continue;
      let w = 1;
      while (k - w >= 0 && !vEdge(k - w + 1, r) && (hEdge(r, k - w) || !top)) w++;
      let h = 1;
      while (r + h < rows && !hEdge(r + h, k)) h++;
      const cut = r + h >= rows;
      if (w > 7 || h > 7) continue; // not an item (the picture isn't a plain stash here)
      let art = false;
      for (let a = 0; a < h && !art; a++) for (let b = 0; b < w && !art; b++) art = busy(r + a, k - b);
      // Anything an opened window covers can't be read.
      for (let a = 0; a < h && art; a++) for (let b = 0; b < w && art; b++) if (hidden(r + a, k - b)) art = false;
      if (art) items.push({ row: r, col: k, w, h, cut, covered: !top });
    }
  }
  // How much of the stash no item accounts for: high means the borders were misread.
  const taken = new Set(items.flatMap((i) => Array.from({ length: i.w * i.h }, (_, n) => (i.row + Math.floor(n / i.w)) * 100 + i.col - (n % i.w))));
  let full = 0, missed = 0;
  for (let r = 0; r < rows; r++) for (let k = 0; k < g.cols; k++) if (!hidden(r, k) && busy(r, k)) { full++; if (!taken.has(r * 100 + k)) missed++; }
  items.missed = full ? missed / full : 0;
  return items;
}

// Could this item look this big? Guns grow and shrink with their attachments; everything else has a fixed
// size, possibly turned on its side.
function fits(item, box) {
  const ok = (w, h) => w === box.w && (box.cut ? h >= box.h : h === box.h);
  if (item.types?.includes("gun")) return box.w * box.h >= 2 && (box.w >= 2 || box.h >= 2) && Math.max(box.w, box.h) >= Math.max(item.w, item.h) - 2;
  return ok(item.w, item.h) || ok(item.h, item.w);
}

// ---------- 3. OCR ----------

let ocrWorker = null;
const OCR_SETTINGS = {
  tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-./ ()\"'+",
  preserve_interword_spaces: "1",
};
async function getOcr(cacheDir) {
  if (ocrWorker) return ocrWorker;
  const { createWorker, PSM } = require("tesseract.js");
  fs.mkdirSync(cacheDir, { recursive: true });
  // English model downloads once (~10 MB) into the app's data folder.
  ocrWorker = await createWorker("eng", 1, { cachePath: cacheDir });
  await ocrWorker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE, ...OCR_SETTINGS });
  return ocrWorker;
}

// The label strip of one grid row, cleaned up for OCR: bright grey text kept, coloured icon art dimmed,
// inverted to dark-on-light and enlarged 3x.
function labelStrip(img, g, row) {
  const y0 = Math.round(g.y0 + row * g.c + g.c / 84), h = Math.round(20 * g.c / 84), w = g.cols * g.c;
  if (y0 + h >= img.h) return null;
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = ((y0 + y) * img.w + g.x0 + x) * 4;
      const b = img.px[i], gr = img.px[i + 1], r = img.px[i + 2];
      const mn = Math.min(r, gr, b), mx = Math.max(r, gr, b);
      const v = 255 - Math.max(0, Math.min(255, (mn - 0.8 * (mx - mn) - 70) * 2.2));
      const o = (y * w + x) * 4;
      out[o] = out[o + 1] = out[o + 2] = v; out[o + 3] = 255;
    }
  }
  const png = nativeImage.createFromBitmap(out, { width: w, height: h }).resize({ width: w * 3, height: h * 3, quality: "best" }).toPNG();
  return png;
}

// Where the rows sit, from the borders between items. At the right position they stand out many times more
// than anywhere else, even when big cases fill the top rows. Null if there's no clear winner.
function rowsByBorders(img, g) {
  const base = g.rowCandidates.reduce((a, y) => Math.min(a, y), g.y0), last = g.rowCandidates.reduce((a, y) => Math.max(a, y), g.y0);
  const at = [];
  for (let y0 = base - 4; y0 <= last + 4; y0++) {
    let n = 0;
    for (let y = y0 + g.c; y < g.bottom - 4; y += g.c) for (let k = 0; k < g.cols; k++) {
      const v = [];
      for (let x = g.x0 + k * g.c + 6; x < g.x0 + (k + 1) * g.c - 6; x += 5) v.push(lum(img, x, y) - (lum(img, x, y - 3) + lum(img, x, y + 3)) / 2);
      n += Math.max(0, Math.min(40, median(v)));
    }
    at.push({ y: y0, n });
  }
  const best = at.reduce((a, b) => (b.n > a.n ? b : a));
  const rival = Math.max(0, ...at.filter((a) => Math.abs(a.y - best.y) > 6 && Math.abs(a.y - best.y) < g.c - 6).map((a) => a.n));
  return best.n > 500 && best.n > 2.5 * rival ? best.y : null;
}

// Try each candidate row position on a few rows and keep the one whose labels are real Tarkov short names.
async function pickRows(img, g, cacheDir, byKey) {
  if (!g.rowCandidates?.length) return g;
  const y0 = rowsByBorders(img, g);
  if (y0 !== null) return { ...g, y0, rows: Math.max(1, Math.ceil((g.bottom - y0) / g.c)) };
  const worker = await getOcr(cacheDir);
  const tried = new Map();
  const scoreAt = async (y0) => {
    if (tried.has(y0)) return tried.get(y0);
    const trial = { ...g, y0 };
    let score = 0;
    for (const row of [1, 2]) {
      const png = labelStrip(img, trial, row);
      if (!png) break;
      const { data } = await worker.recognize(png, {}, { blocks: true });
      const words = (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines.flatMap((l) => l.words)));
      for (const l of groupLabels(words.map((w) => ({ text: w.text, x0: w.bbox.x0 / 3, x1: w.bbox.x1 / 3 })))) {
        const k = clean(l.text);
        if (byKey.has(k)) score += 2;
        else if (k.length >= 3 && candidatesFor(l.text, byKey).length) score += 1;
      }
    }
    tried.set(y0, score);
    return score;
  };
  // Quick vote over the candidates, then fine-tune a few pixels around the winner.
  // Ties go to the position closest to what the grid lines said.
  const better = (y, s, best) => !best || s > best.s || (s === best.s && Math.abs(y - g.y0) < Math.abs(best.y - g.y0));
  let best = null;
  for (const y of new Set([g.y0, ...g.rowCandidates])) { const sc = await scoreAt(y); if (better(y, sc, best)) best = { y, s: sc }; }
  for (const d of [-4, -2, 2, 4]) { const y = best.y + d, sc = await scoreAt(y); if (better(y, sc, best)) best = { y, s: sc }; }
  const rows = Math.max(1, Math.ceil((g.bottom - best.y) / g.c));
  return { ...g, y0: best.y, rows };
}

async function ocrRows(img, g, cacheDir) {
  const worker = await getOcr(cacheDir);
  const rows = [];
  for (let r = 0; r < g.rows; r++) {
    const png = labelStrip(img, g, r);
    if (!png) break;
    const { data } = await worker.recognize(png, {}, { blocks: true });
    const words = (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines.flatMap((l) => l.words)));
    rows.push(words.map((w) => ({ text: w.text, x0: w.bbox.x0 / 3, x1: w.bbox.x1 / 3 })));
  }
  return rows;
}

// ---------- 4. matching ----------

// Edit distance where swapping lookalike characters is only a fraction of a mistake. Tarkov's label font
// makes 0/8/B/E/6 easy to confuse (M600U was read as "MBEBBU"), so those cost little.
const clean = (s) => s.toUpperCase().replace(/[\s\-."']/g, "");
const TIGHT = ["0ODQ", "8B", "6G", "1IL|", "5S", "2Z", "UV"]; // nearly identical glyphs
const LOOSE = ["0ODQ8BE6G93", "59S"]; // glyphs the OCR mixes up with each other in this font
function subCost(a, b) {
  if (a === b) return 0;
  if (TIGHT.some((g) => g.includes(a) && g.includes(b))) return 0.25;
  if (LOOSE.some((g) => g.includes(a) && g.includes(b))) return 0.45;
  return 1;
}
function fuzzyCost(a, b) {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + subCost(a[i - 1], b[j - 1]));
      prev = cur;
    }
  }
  return d[b.length];
}

function buildIndex(items) {
  const byKey = new Map();
  for (const it of items) {
    const k = clean(it.short ?? "");
    if (k) (byKey.get(k) ?? byKey.set(k, []).get(k)).push(it);
  }
  return byKey;
}

// Every item whose short name is close enough to what the OCR read, best first, each with its text cost.
// The picture then decides between them (see the scan loop), so near-misses aren't thrown away.
function candidatesFor(label, byKey) {
  const n = clean(label);
  if (!n) return [];
  // Reading an exact, real short name is strong evidence: only items with that name compete (otherwise a
  // look-alike name like MP9 could win on a lucky picture match). Near-misses only when nothing is exact.
  if (byKey.has(n)) return byKey.get(n).map((item) => ({ item, cost: 0 }));
  return nearNames(n, byKey);
}
function nearNames(n, byKey) {
  const limit = n.length <= 2 ? 0.25 : n.length === 3 ? 0.5 : n.length <= 5 ? 1.4 : 2.2;
  const hits = [];
  for (const [k, items] of byKey) {
    if (Math.abs(k.length - n.length) > 2) continue;
    const cost = fuzzyCost(n, k);
    if (cost <= limit) for (const item of items) hits.push({ item, cost });
  }
  if (!hits.length && n.length >= 5) {
    // Tarkov cuts long short names to fit the item ("BigTittyTa"), and icon art sometimes sticks to the front
    // of a label ("EE4Apolio" for Apollo): accept names the reading starts, or names hidden inside it.
    for (const [k, items] of byKey) {
      if (k.length >= 5 && k.startsWith(n)) for (const item of items) hits.push({ item, cost: 0.3 });
      else if (k.length >= 5 && n.length > k.length && fuzzyCost(n.slice(n.length - k.length), k) <= 0.5) for (const item of items) hits.push({ item, cost: 0.6 });
    }
  }
  if (!hits.length) return [];
  const best = Math.min(...hits.map((h) => h.cost));
  return hits.filter((h) => h.cost <= best + 0.8).sort((a, b) => a.cost - b.cost);
}

// The same for one item, using everything read for it and its size on screen.
function candidatesForBox(reads, box, byKey) {
  const best = new Map();
  let exact = false;
  for (const t of reads) {
    const hits = candidatesFor(t, byKey).filter((h) => fits(h.item, box));
    exact ||= hits.some((h) => h.cost === 0);
    for (const h of hits) if (!best.has(h.item) || best.get(h.item) > h.cost) best.set(h.item, h.cost);
    // Exact name, wrong size: probably a misread, so near-misses of the right size count after all.
    if (!hits.length && byKey.has(clean(t))) for (const h of nearNames(clean(t), byKey)) if (fits(h.item, box) && !best.has(h.item)) best.set(h.item, h.cost);
  }
  let cands = [...best].map(([item, cost]) => ({ item, cost })).sort((a, b) => a.cost - b.cost);
  if (exact) cands = cands.filter((k) => k.cost === 0);
  return { cands, exact };
}
// Items of this size, closest names first, however bad the match.
function similarNames(n, byKey, box) {
  if (!n) return [];
  const hits = [];
  for (const [k, items] of byKey) {
    if (Math.abs(k.length - n.length) > 4) continue;
    const cost = Math.min(fuzzyCost(n, k), n.length > k.length ? fuzzyCost(n.slice(-k.length), k) + 0.2 : 99);
    if (cost <= Math.max(1.6, k.length * 0.6)) for (const item of items) if (fits(item, box)) hits.push({ item, cost });
  }
  return hits.sort((a, b) => a.cost - b.cost).slice(0, 25);
}
// "AR-15 Magpul MOE grip (FDE)" and "(Black)" are one family.
const DOGTAG = /^(Double |Marked )?dogtag\b/i; // labelled with the dead player's name, so the picture has to do
const family = (item) => DOGTAG.test(item.name) ? "dogtag" : item.name.replace(/\s*\([^)]*\)\s*$/, "");
const MONEY = new Set(["5449016a4bdc2d6f028b456f", "5696686a4bdc2da3298b456a", "569668774bdc2da2298b4568"]);

// Words close together are one label ("Alu" + "splint"); drop icon noise the OCR picks up as letters.
function groupLabels(words) {
  const labels = [];
  for (const w of words) {
    const t = w.text.replace(/^["'\-]+|["'\-]+$/g, "");
    if (!/[A-Za-z0-9]/.test(t)) continue;
    // Words right next to the previous one belong to the same label ("MCX" + "8"), even digits.
    const prev = labels.at(-1);
    if (prev && w.x0 - prev.x1 < 9) { prev.text += " " + t; prev.x1 = w.x1; continue; }
    // A word on its own: skip the usual OCR noise from icon art.
    if (/^(o+|w+|a|n|i|l|\.)$/i.test(t)) continue;
    if (t.length <= 2 && t !== t.toUpperCase()) continue; // short real labels (PS, T, PP) are upper-case
    if (/^\d$/.test(t)) continue; // a lone digit is a stack count or icon detail, never a label
    labels.push({ text: t, x0: w.x0, x1: w.x1 });
  }
  return labels;
}

// ---------- 5. icons ----------

let decoder = null;
// WebP icons are decoded by a hidden Chromium window (Electron's nativeImage only reads PNG/JPEG),
// then cached as PNG in the app's data folder.
async function iconImage(item, cacheDir) {
  const file = path.join(cacheDir, `${item.id}.png`);
  if (!fs.existsSync(file)) {
    if (!item.grid) return null;
    if (!decoder || decoder.isDestroyed()) {
      decoder = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
      await decoder.loadURL("about:blank");
    }
    // Download here (the icon host sends no CORS header, so a page couldn't read the pixels), then let the
    // hidden window decode the bytes from a data: URL.
    const res = await fetch(item.grid, { headers: { "user-agent": "tarkov-timmy" } });
    if (!res.ok) return null;
    const b64 = Buffer.from(await res.arrayBuffer()).toString("base64");
    const dataUrl = await decoder.webContents.executeJavaScript(`new Promise((ok, fail) => {
      const im = new Image();
      im.onload = () => { const c = document.createElement("canvas"); c.width = im.naturalWidth; c.height = im.naturalHeight;
        c.getContext("2d").drawImage(im, 0, 0); ok(c.toDataURL("image/png")); };
      im.onerror = () => fail(new Error("icon decode failed")); im.src = "data:image/webp;base64,${b64}";
    })`);
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(file, nativeImage.createFromDataURL(dataUrl).toPNG());
  }
  return nativeImage.createFromPath(file);
}

// Correlation between a candidate's icon and the item in the screenshot. Both are shrunk the same way, and
// the icon may sit a pixel or two off. The label, the counter and the corner marks are left out.
async function iconScore(shot, g, item, box, cacheDir) {
  const k = 2.5, turned = !item.types?.includes("gun") && item.w !== box.w && item.h === box.w;
  const iw = turned ? item.h : item.w, ih = turned ? item.w : item.h;
  const w = iw * g.c, h = Math.min(ih, box.h) * g.c;
  const left = g.x0 + (box.col + 1) * g.c - w + (shot.dx ?? 0), top = g.y0 + box.row * g.c + (shot.dy ?? 0);
  if (left < 0 || top < 0) return -1;
  const sw = Math.round(w / k), sh = Math.round(h / k);
  const key = `${left},${top},${w},${h}`;
  shot.crops ??= new Map();
  if (!shot.crops.has(key)) shot.crops.set(key, shot.image.crop({ x: left, y: top, width: w, height: h }).resize({ width: sw, height: sh, quality: "good" }).toBitmap());
  const A = shot.crops.get(key);
  if (A.length < sw * sh * 4) return -1;
  const fw = Math.round((item.w * g.c) / k), fh = Math.round((item.h * g.c) / k);
  shot.icons ??= new Map();
  const iconKey = `${item.id},${fw},${fh}`;
  if (!shot.icons.has(iconKey)) {
    const icon = await iconImage(item, cacheDir).catch(() => null);
    shot.icons.set(iconKey, icon && !icon.isEmpty() ? icon.resize({ width: fw, height: fh, quality: "good" }).toBitmap() : null);
  }
  const raw = shot.icons.get(iconKey);
  if (!raw) return -1;
  const u = g.c / 84 / k; // one 1440p pixel at this scale
  const at = turned ? (x, y, dir) => (dir ? (x * fw + (fw - 1 - y)) : ((fh - 1 - x) * fw + y)) : (x, y) => y * fw + x;
  let best = -1;
  for (const dir of turned ? [0, 1] : [0]) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
    for (let y = Math.ceil(22 * u) + 1; y < sh - 2; y++) {
      const low = y > sh - 26 * u;
      for (let x = 2; x < sw - 2; x++) {
        if (low && (x < 24 * u || x > sw - 62 * u)) continue;
        const i = (y * sw + x) * 4, j = at(x + dx, y + dy, dir) * 4;
        for (let ch = 0; ch < 3; ch++) { const p = A[i + ch], q = raw[j + ch]; sa += p; sb += q; saa += p * p; sbb += q * q; sab += p * q; n++; }
      }
    }
    if (!n) continue;
    best = Math.max(best, (sab - (sa * sb) / n) / (Math.sqrt((saa - (sa * sa) / n) * (sbb - (sb * sb) / n)) + 1e-6));
  }
  return best;
}

// The found grid can sit a few pixels off the item art. Items already known for sure by name show by how much.
async function alignIcons(shot, g, known, cacheDir) {
  shot.dx = shot.dy = 0;
  if (!known.length) return;
  const at = async (dx, dy) => {
    shot.dx = dx; shot.dy = dy;
    let sum = 0;
    for (const k of known) sum += await iconScore(shot, g, k.item, k.box, cacheDir);
    return sum;
  };
  let best = [0, 0], top = await at(0, 0);
  for (const axis of [1, 0]) {
    const from = [...best];
    for (let d = -5; d <= 5; d++) {
      if (!d) continue;
      const p = [...from]; p[axis] += d;
      const v = await at(...p);
      if (v > top + 0.002 * known.length) { top = v; best = p; }
    }
  }
  [shot.dx, shot.dy] = best;
}

// Reads the text in one spot of the screenshot on its own, enlarged more than the row strips are.
async function readSpot(worker, img, x, y, w, h, floor) {
  x = Math.max(0, Math.round(x)); y = Math.max(0, Math.round(y)); w = Math.min(Math.round(w), img.w - x); h = Math.min(Math.round(h), img.h - y);
  const pad = 10, W = w + 2 * pad, H = h + 2 * pad;
  const out = Buffer.alloc(W * H * 4, 255);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const q = ((y + j) * img.w + x + i) * 4;
    const mn = Math.min(img.px[q], img.px[q + 1], img.px[q + 2]), mx = Math.max(img.px[q], img.px[q + 1], img.px[q + 2]);
    const o = ((j + pad) * W + i + pad) * 4;
    out[o] = out[o + 1] = out[o + 2] = 255 - Math.max(0, Math.min(255, (mn - 0.8 * (mx - mn) - floor) * 2.6));
  }
  const png = nativeImage.createFromBitmap(out, { width: W, height: H }).resize({ width: W * 4, height: H * 4, quality: "best" }).toPNG();
  const { data } = await worker.recognize(png, {}, { blocks: true });
  return (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines.flatMap((l) => l.words)))
    .map((q) => ({ text: q.text, x0: q.bbox.x0 / 4 - pad, x1: q.bbox.x1 / 4 - pad }));
}

// ---------- 6. found in raid ----------

// Best match of the found-in-raid mark in the bottom-right of the item's last cell.
function firScore(img, g, row, col, h) {
  const t = FIR, scale = g.c / t.cell;
  const tw = Math.max(6, Math.round(t.w * scale)), th = Math.max(6, Math.round(t.h * scale));
  const tpl = new Float64Array(tw * th);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) tpl[y * tw + x] = t.px[Math.min(t.h - 1, Math.floor(y / scale)) * t.w + Math.min(t.w - 1, Math.floor(x / scale))];
  const tm = tpl.reduce((a, b) => a + b, 0) / tpl.length;
  let tv = 0;
  for (let i = 0; i < tpl.length; i++) { tpl[i] -= tm; tv += tpl[i] * tpl[i]; }
  const cellX = g.x0 + col * g.c, cellY = g.y0 + (row + h - 1) * g.c;
  const x0 = Math.round(cellX + g.c * 0.45), y0 = Math.round(cellY + g.c * 0.45);
  const x1 = Math.round(cellX + g.c) - tw, y1 = Math.min(img.h - th, Math.round(cellY + g.c) - th);
  let best = -1;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      let pm = 0;
      for (let j = 0; j < th; j++) for (let i = 0; i < tw; i++) pm += lum(img, x + i, y + j);
      pm /= tw * th;
      let num = 0, pv = 0;
      for (let j = 0; j < th; j++) for (let i = 0; i < tw; i++) { const p = lum(img, x + i, y + j) - pm; num += p * tpl[j * tw + i]; pv += p * p; }
      best = Math.max(best, num / (Math.sqrt(pv * tv) + 1e-6));
    }
  }
  return best;
}

// ---------- scan ----------

async function scanStash(file, items, dataDir) {
  const t0 = Date.now();
  const img = loadImage(file);
  const byKey = buildIndex(items);
  const tessDir = path.join(dataDir, "tessdata");
  const g0 = detectGrid(img);
  if (!g0) return { ok: false, reason: "no-grid" };
  const g = snapGrid(img, await pickRows(img, g0, tessDir, byKey));
  const ctx = { img, items, byKey, tessDir, dataDir, image: nativeImage.createFromPath(file) };
  const windows = findWindows(img, g.c);
  const over = (r, k) => windows.some(({ box }) => g.x0 + (k + 1) * g.c > box.x0 && g.x0 + k * g.c < box.x1 && g.y0 + (r + 1) * g.c > box.y0 && g.y0 + r * g.c < box.y1);
  const main = await readGrid(ctx, g, over);
  const cases = [];
  for (const { box, grid } of windows) {
    const r = await readGrid(ctx, grid.cols > 1 && grid.rows > 1 ? snapGrid(img, grid) : grid);
    const known = r.items.filter((i) => i.id).length;
    if (!known || known < r.items.length * 0.6 || r.missed > 0.3) continue; // a window, but not a case we can read
    const title = await readSpot(await getOcr(tessDir), img, box.x0 + 40 * (g.c / 84), box.y0 + 4, Math.min(box.x1 - box.x0 - 130 * (g.c / 84), 6 * g.c), 26 * (g.c / 84), 70);
    cases.push({ ...r, title: title.map((q) => q.text).join(" ").trim() });
  }
  return { ok: true, file: path.basename(file), at: Date.now(), ms: Date.now() - t0, ...main, cases };
}

// Reads every item in one grid: the stash, or an opened case.
async function readGrid({ img, items, byKey, tessDir, dataDir, image }, g, hidden) {
  const rows = await ocrRows(img, g, tessDir);
  const worker = await getOcr(tessDir);
  const iconDir = path.join(dataDir, "icon-cache");
  const shot = { image };

  const labels = rows.flatMap((words, row) => groupLabels(words).map((l) => ({ row, col: Math.min(g.cols - 1, Math.max(0, Math.floor(l.x1 / g.c))), ...l })));
  const boxes = findItems(img, g, hidden);
  const cached = new Set(fs.existsSync(iconDir) ? fs.readdirSync(iconDir).map((f) => f.replace(".png", "")) : []);
  const haveIcon = items.filter((i) => cached.has(i.id));
  const sure = [];
  for (const box of boxes) {
    if (box.cut || sure.length >= 5) continue;
    for (const l of labels) {
      if (l.row !== box.row || l.col !== box.col) continue;
      const hits = (byKey.get(clean(l.text)) ?? []).filter((it) => fits(it, box));
      if (hits.length === 1 && !hits[0].types?.includes("gun") && clean(l.text).length >= 4) { sure.push({ item: hits[0], box }); break; }
    }
  }
  await alignIcons(shot, g, sure, iconDir);

  const out = [];
  for (const box of boxes) {
    // What the row reading saw at this item's top-right, then (unless that's already a real name) a closer look.
    const reads = labels.filter((l) => l.row === box.row && l.col === box.col).map((l) => l.text);
    const real = (t) => (byKey.get(clean(t)) ?? []).some((it) => fits(it, box));
    const left = g.x0 + (box.col + 1 - box.w) * g.c, top = g.y0 + box.row * g.c, u = g.c / 84;
    const lookCloser = async () => {
      for (const floor of [70, 105]) {
        const words = await readSpot(worker, img, left + 2, top + u, box.w * g.c - 3, 20 * u, floor);
        // The label ends at the item's right edge: join what's there, leave out loose bits further left.
        const right = [];
        for (const q of words.reverse()) {
          if (!right.length ? q.x1 < box.w * g.c - 20 * u : right[0].x0 - q.x1 > 14 * u) { if (right.length) break; continue; }
          right.unshift(q);
        }
        const text = right.map((q) => q.text).join(" ").trim();
        if (/[A-Za-z0-9]/.test(text)) reads.push(text);
        if (real(text)) break;
      }
    };
    const looked = !reads.some(real);
    if (looked) await lookCloser();
    let { cands, exact } = candidatesForBox(reads, box, byKey);
    const rate = async (list) => {
      const scored = [];
      for (const k of list) {
        const icon = exact && cands.length === 1 ? 1 : await iconScore(shot, g, k.item, box, iconDir);
        scored.push({ ...k, icon, score: icon - 0.25 * k.cost });
      }
      return scored.sort((a, b) => b.score - a.score);
    };
    const isGun = (x) => x.item.types?.includes("gun");
    const rival = (list) => list.find((x) => family(x.item) !== family(list[0].item));
    let scored = await rate(cands.slice(0, 24));
    // A real name that doesn't look like its item may have lost a letter ("SP7" read as "SP"): read it again.
    if (exact && !looked && scored[0] && !isGun(scored[0]) && scored[0].icon < 0.7) {
      await lookCloser();
      ({ cands, exact } = candidatesForBox(reads, box, byKey));
      scored = await rate(cands.slice(0, 24));
    }
    let confidence = 0, how = "";
    if (scored.length) {
      const top = scored[0], other = rival(scored), margin = top.score - (other?.score ?? -1);
      // Colour versions of one thing ("... (FDE)") are as good as identical for keep-or-sell.
      if (exact && !other) { confidence = 0.95; how = "label"; }
      else if (isGun(top) && scored.every((x) => isGun(x) || x.icon < 0.4)) {
        // Attachments change how a gun looks, so its name counts for more than its picture.
        const named = scored.filter(isGun).sort((a, b) => a.cost - b.cost || b.icon - a.icon);
        const next = rival(named);
        scored = named;
        confidence = !next || next.cost - named[0].cost >= 0.4 || margin >= 0.05 ? 0.8 : 0.45;
        how = "name+size";
      } else {
        confidence = (exact ? (top.icon >= 0.45 && margin >= 0.04) || (top.icon >= 0.3 && margin >= 0.15) : top.icon >= 0.6 && margin >= 0.06) || (top.icon >= 0.9 && margin >= 0.02) ? 0.85 : 0.4;
        how = "picture";
      }
    }
    // Name unreadable or it doesn't look like that item: try everything of this size with a roughly similar
    // name (and dog tags, which show a player's name), and believe only a clear picture match.
    if (!exact && !(scored[0] && (isGun(scored[0]) ? confidence >= 0.5 : scored[0].icon >= 0.6)) && !box.cut) {
      const wide = [...new Map(reads.flatMap((t) => similarNames(clean(t), byKey, box)).map((k) => [k.item, k])).values()].slice(0, 40);
      // Plus everything this size whose icon is already on this PC, so the scanner gets better with use.
      const known = new Set(wide.map((k) => k.item));
      for (const item of haveIcon) if (!known.has(item) && fits(item, box)) wide.push({ item });
      if (box.w === 1 && box.h === 1) for (const item of items) if (DOGTAG.test(item.name)) wide.push({ item });
      const seen = await rate(wide.filter((k) => !isGun(k)).map((k) => ({ item: k.item, cost: 0.08 * Math.min(3, k.cost ?? 3) }))); // the name only breaks ties
      if (seen[0]?.icon >= 0.93 && seen[0].icon - (rival(seen)?.icon ?? 0) >= 0.05) { scored = seen; confidence = 0.8; how = "picture only"; }
      else if (seen[0]?.icon >= 0.88 && !(scored[0]?.icon >= 0.45)) { scored = seen; confidence = 0.4; how = "picture guess"; }
      else if (scored[0] && !isGun(scored[0]) && scored[0].icon < 0.45) scored = [];
    }
    const won = scored[0];
    const near = (t) => (won?.item.short ? fuzzyCost(clean(t), clean(won.item.short)) : 0);
    const label = [...reads].sort((a, b) => near(a) - near(b))[0] ?? "";
    const base = { row: box.row, col: box.col, bw: box.w, bh: box.h, label };
    if (!won) {
      // Runs off the bottom of the screen: nothing useful to show.
      if (box.cut || box.covered) continue;
      out.push({ ...base, id: null, confidence: 0 });
      continue;
    }
    out.push({
      ...base, id: won.item.id, name: won.item.name, w: box.w, h: box.h, how, confidence, icon: Math.round(won.icon * 100) / 100,
      margin: Math.round((won.score - (rival(scored)?.score ?? -1)) * 100) / 100,
      alternatives: scored.length > 1 ? scored.slice(0, 12).map((x) => x.item.id) : [],
    });
  }
  // A top row where nothing could be read is half scrolled out of view: leave it out.
  if (!out.some((i) => i.row === 0 && i.id && i.confidence >= 0.5)) for (let n = out.length - 1; n >= 0; n--) if (out[n].row === 0) out.splice(n, 1);
  // The mark sits in the item's right-most column (where the label is), on its bottom row.
  for (const it of out) if (it.id && g.y0 + (it.row + it.bh) * g.c < img.h) it.fir = firScore(img, g, it.row, it.col, it.bh) > 0.7;
  // Rounds in an ammo stack (or roubles in a pile), bottom-right. Ammo packs show "50/50" and count as one.
  const stacks = new Map(items.filter((i) => i.round || MONEY.has(i.id)).map((i) => [i.id, i.round?.[4] ?? Infinity]));
  const counted = out.filter((it) => stacks.has(it.id) && g.y0 + (it.row + it.bh) * g.c <= g.bottom + 4);
  const u = g.c / 84;
  const readCount = async (it, from, floor) => {
    const words = await readSpot(worker, img, g.x0 + it.col * g.c + from, g.y0 + (it.row + it.bh) * g.c - 23 * u, g.c - 2 * u - from, 20 * u, floor);
    const digits = words.filter((q) => q.x1 + from > g.c - 21 * u).map((q) => q.text).join("").toUpperCase().replace(/[ODQ]/g, "0").replace(/[IL|]/g, "1").replace(/S/g, "5").replace(/B/g, "8").replace(/Z/g, "2");
    return /^\d{1,7}$/.test(digits) && Number(digits) > 0 && Number(digits) <= stacks.get(it.id) ? Number(digits) : 0;
  };
  for (const it of counted) it.count = (await readCount(it, 3 * u, 60)) || undefined;
  // No number, or a single digit (possibly half of one): a cartridge's shiny rim gets in the way. Look again
  // without the left part, for digits only.
  const again = counted.filter((it) => !MONEY.has(it.id) && !(it.count > 9));
  if (again.length) {
    await worker.setParameters({ tessedit_char_whitelist: "0123456789" });
    for (const it of again) for (const floor of [70, 50]) {
      const n = await readCount(it, 34 * u, floor);
      if (n > 9 || (n && !it.count)) { it.count = n; break; }
    }
    await worker.setParameters(OCR_SETTINGS);
  }

  // A picture of just this grid, for drawing the results over.
  const crop = image.crop({ x: g.x0, y: g.y0, width: g.cols * g.c, height: Math.min(img.h - g.y0, g.rows * g.c) });
  return {
    missed: Math.round(boxes.missed * 100) / 100, // share of the grid that no item accounts for
    grid: { cols: g.cols, rows: g.rows, c: g.c, x0: g.x0, y0: g.y0, strength: Math.round(g.strength * 100) / 100 },
    image: `data:image/jpeg;base64,${crop.toJPEG(82).toString("base64")}`,
    items: out,
  };
}

async function shutdown() {
  await ocrWorker?.terminate().catch(() => {});
  ocrWorker = null;
  if (decoder && !decoder.isDestroyed()) decoder.destroy();
}

module.exports = { scanStash, detectGrid, findWindows, loadImage, shutdown, getOcr, clean, fuzzyCost };
