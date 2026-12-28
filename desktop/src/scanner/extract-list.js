// Reads the extract list (double-tap O) off an in-raid screenshot. Like the stash scanner, it only looks at
// the picture Tarkov saved. The list is pinned to the top-right corner, one row per extract:
//   Find an extraction point | 0:34:48     <- raid time left
//   EXFIL01 Dorms V-Ex       | ??:??:??    <- might not be open this raid
//   TRANSIT01 Transit to ... | 0:00:47     <- transits come last
const { nativeImage } = require("electron");
const path = require("path");
const { loadImage, getOcr, clean, fuzzyCost } = require("./stash-scan");

// Layout at 1920x1080, scaled with the screen; x is measured from the right edge.
const ROW = { top: 5, pitch: 47, height: 41 };
const NAME = { from: 492, to: 128 };
const STATUS = { from: 120, to: 8 };
const MAX_ROWS = 20;

// One cell, cleaned up for OCR: bright text kept, everything dimmer dropped, dark-on-light, 2x size.
function cell(img, s, row, col) {
  const x0 = Math.round(img.w - col.from * s), w = Math.round((col.from - col.to) * s);
  const y0 = Math.round((ROW.top + row * ROW.pitch) * s), h = Math.round(ROW.height * s);
  if (y0 + h > img.h || x0 < 0) return null;
  const out = Buffer.alloc(w * h * 4);
  const mask = new Uint8Array(w * h);
  let ink = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = ((y0 + y) * img.w + x0 + x) * 4;
      const v = Math.max(img.px[i], img.px[i + 1], img.px[i + 2]); // max: keeps the red TRANSIT labels too
      if (v > 140) { ink++; mask[y * w + x] = 1; }
      const o = (y * w + x) * 4;
      out[o] = out[o + 1] = out[o + 2] = 255 - Math.max(0, Math.min(255, (v - 70) * 2)); out[o + 3] = 255;
    }
  }
  const k = Math.max(2, Math.round(3 / s)); // same text size for the OCR on any screen
  return { w, h, mask, ink: ink / (w * h), png: () => nativeImage.createFromBitmap(out, { width: w, height: h }).resize({ width: w * k, height: h * k, quality: "best" }).toPNG() };
}

// "??:??:??" in the time column. The OCR can't read this font's question marks, but they're easy to spot:
// six wide shapes that all look the same (a real timer is H:MM:SS, five different digits).
function isUnknown(c) {
  if (!c || c.ink < 0.01 || c.ink > 0.35) return false;
  const glyphs = [];
  for (let x = 0, start = -1; x <= c.w; x++) {
    let on = false;
    for (let y = 0; y < c.h && x < c.w && !on; y++) on = !!c.mask[y * c.w + x];
    if (on && start < 0) start = x;
    if (!on && start >= 0) { glyphs.push({ x: start, w: x - start }); start = -1; }
  }
  const widest = Math.max(...glyphs.map((g) => g.w));
  const wide = glyphs.filter((g) => g.w > widest * 0.6); // leaves out the colons
  if (wide.length !== 6) return false;
  const overlap = (a, b) => {
    let both = 0, any = 0;
    for (let y = 0; y < c.h; y++) for (let x = 0; x < widest; x++) {
      const p = c.mask[y * c.w + a.x + x], q = c.mask[y * c.w + b.x + x];
      both += p & q; any += p | q;
    }
    return both / any;
  };
  return wide.slice(1).every((g) => overlap(wide[0], g) > 0.45);
}

// The extract this text names (and how far off the text was), or null if nothing is clearly closest (ZB-1011/1012/1013 differ by one digit).
function matchExtract(text, extracts) {
  const n = clean(text);
  const scored = extracts.map((e) => ({ e, cost: fuzzyCost(n, clean(e.name)) })).sort((a, b) => a.cost - b.cost);
  const [best] = scored;
  if (!best || best.cost > Math.max(1, clean(best.e.name).length * 0.25)) return null;
  const rival = scored.find((x) => clean(x.e.name) !== clean(best.e.name));
  return rival && rival.cost - best.cost < 0.4 ? null : { extract: best.e, cost: best.cost };
}

// `extracts`: this map's extracts that the player could have. Returns null when the list isn't open.
async function readExtractList(file, extracts, dataDir) {
  const img = loadImage(file);
  const s = Math.min(img.h / 1080, img.w / 1920);
  const worker = await getOcr(path.join(dataDir, "tessdata"));
  const rows = [];
  for (let n = 1; n <= MAX_ROWS; n++) {
    const name = cell(img, s, n, NAME);
    if (!name || name.ink < 0.005 || name.ink > 0.35) break; // no text, or plain scenery
    const text = clean((await worker.recognize(name.png())).data.text.trim());
    const prefix = `EXFIL${String(n).padStart(2, "0")}`;
    if (fuzzyCost(text.slice(0, prefix.length), prefix) > 2) break; // transits, or not the list
    // The OCR can merge or split characters in the prefix, so try the name from a few starting points.
    const tries = [0, -1, 1, -2].map((d) => text.slice(prefix.length + d)).map((t) => ({ text: t, ...matchExtract(t, extracts) }));
    const best = tries.reduce((a, b) => ((b.cost ?? 99) < (a.cost ?? 99) ? b : a));
    rows.push({ text: best.text, extract: best.extract ?? null, unsure: isUnknown(cell(img, s, n, STATUS)) });
  }
  if (!rows.length) return null;

  return rows;
}

module.exports = { readExtractList, matchExtract };
