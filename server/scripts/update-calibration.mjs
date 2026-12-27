// Rebuilds server/public/calibration.json (map art, projection, floors, place names) from tarkov.dev's
// open-source map config (the-hideout/tarkov-dev, MIT). Run after a game patch, then check the maps by eye:
//   node server/scripts/update-calibration.mjs
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const SOURCE = "https://raw.githubusercontent.com/the-hideout/tarkov-dev/main/src/data/maps.json";
const KEEP = ["svgPath", "tilePath", "tileSize", "svgBounds", "svgLayer", "transform", "coordinateRotation", "bounds", "minZoom", "maxZoom", "heightRange", "labels"];

// Maps tarkov.dev has no art for yet: a plain grid in game coordinates, so positions, extracts and pings
// still work. Bounds come from the map's spawn/extract positions. Dropped automatically once art exists.
const GRID_MAPS = {
  "end-of-the-line": { grid: 50, transform: [0.7, 0, 0.7, 0], coordinateRotation: 180, bounds: [[115, -125], [-220, 245]], minZoom: 1, maxZoom: 6 },
};

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
const res = await fetch(SOURCE);
if (!res.ok) throw new Error(`maps.json: HTTP ${res.status}`);
const out = {};
for (const group of await res.json()) {
  for (const m of group.maps.filter((m) => m.projection === "interactive")) {
    out[group.normalizedName] = {
      ...pick(m, KEEP),
      ...(m.layers ? { layers: m.layers.map((l) => ({ ...pick(l, ["name", "svgLayer", "tilePath"]), extents: (l.extents ?? []).map((e) => pick(e, ["height", "bounds"])) })) } : {}),
    };
  }
}
if (Object.keys(out).length < 12) throw new Error(`only ${Object.keys(out).length} maps, refusing to overwrite`);
for (const [name, cal] of Object.entries(GRID_MAPS)) out[name] ??= cal;
await writeFile(fileURLToPath(new URL("../public/calibration.json", import.meta.url)), JSON.stringify(out));
console.log(`${Object.keys(out).length} maps: ${Object.keys(out).join(", ")}`);
