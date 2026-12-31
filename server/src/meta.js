// Works out which attachments are actually worth having ("meta parts"): for every gun, the best full build
// by recoil and ergonomics, following the game's own slot rules (gun → handguard → foregrip ...).
//
// Two builds per gun, because people build both ways: lowest recoil, and a balance of recoil and ergonomics.
// Parts almost as good as the best count too, so colour versions and close rivals aren't called junk.
// Parts that block each other are respected when they're mounted side by side (e.g. a mini stock and a full
// stock on one buffer tube). Not judged: sights, magazines, lights and lasers (taste and capacity, not stats),
// and suppressors with the parts they mount on (you fit those to be quiet; on recoil a plain brake always wins).

const GOALS = [
  { recoil: 1, ergo: 0.15 }, // lowest recoil
  { recoil: 1, ergo: 0.4 }, // balanced: 2.5 ergonomics are worth 1% recoil
];
const DEPTH = 7; // longest useful chain of parts on parts
const NEAR = 0.4; // "almost as good" for a whole chain of parts, in points of recoil
const GOOD = 3; // still a good part: worth keeping while you can't easily buy it or something better
const USEFUL = 0.7; // a part that adds less than this itself (adapters, bare mounts) is not worth calling meta
const SKIP = /scope|sight|magazine|tactical|flashlight|laser|charge|cartridge|patron|camora|launcher|bipod/i;

// raws: tarkov.dev items; index: item id -> number. Returns { meta: { partNumber: [gunNumber, ...] },
// good: the same for parts within GOOD points of the best (and not meta for that gun),
// judged: [partNumber, ...] } where judged = every part this could have an opinion on (so the rest isn't called bad).
export function metaParts(raws, index) {
  const blocks = new Map(); // number -> Set of numbers it can't be combined with
  const block = (a, b) => blocks.set(a, (blocks.get(a) ?? new Set()).add(b));
  const parts = new Map(); // number -> { recoil, ergo, slots: [{ required, options }] }
  for (const raw of raws) {
    const n = index.get(raw.id);
    if (n === undefined) continue;
    for (const id of raw.conflictingItems ?? []) if (index.has(id)) { block(n, index.get(id)); block(index.get(id), n); }
    const slots = (raw.properties?.slots ?? [])
      .filter((s) => !SKIP.test(s.nameId ?? ""))
      .map((s) => ({ muzzle: /muzzle/i.test(s.nameId ?? ""), required: !!s.required, options: (s.filters?.allowedItems ?? []).map((id) => index.get(id)).filter((x) => x !== undefined) }))
      .filter((s) => s.options.length);
    parts.set(n, { gun: !!raw.types?.includes("gun"), quiet: !!raw.types?.includes("suppressor"), recoil: raw.recoilModifier ?? 0, ergo: raw.ergonomicsModifier ?? 0, slots });
  }

  const meta = {}, good = {};
  for (const goal of GOALS) {
    const own = (p) => (p.gun ? 0 : -p.recoil * goal.recoil + p.ergo * goal.ergo);
    // value[n] = how much part n adds with the best parts on it. Each pass allows one more part in the chain.
    let value = new Map([...parts].map(([n, p]) => [n, own(p)]));
    // Best option for one slot next to the parts already chosen for the others; null = leave it empty.
    const choose = (s, v, others) => {
      let top = null, score = s.required ? -Infinity : 0;
      for (const o of s.options) {
        const x = v.get(o) ?? -Infinity;
        if (x > score && !others.some((k) => blocks.get(o)?.has(k))) { top = o; score = x; }
      }
      return { part: top, score: score === -Infinity ? 0 : score };
    };
    // Best total for a set of slots, optionally with one slot's part decided already.
    const total = (slots, v, tops, fixed = -1, part = null) => {
      const pick = slots.map((s, i) => (i === fixed ? { part, score: v.get(part) } : tops[i]));
      for (let tries = 0; tries < 12; tries++) {
        let a = -1, b = -1;
        for (let i = 0; i < pick.length && a < 0; i++) for (let j = i + 1; j < pick.length; j++) {
          if (pick[i].part !== null && pick[j].part !== null && blocks.get(pick[i].part)?.has(pick[j].part)) { a = i; b = j; break; }
        }
        if (a < 0) break;
        const swap = (i) => (i === fixed ? null : choose(slots[i], v, pick.filter((p, k) => k !== i && p.part !== null).map((p) => p.part)));
        const x = swap(a), y = swap(b);
        if (!y || (x && x.score - pick[a].score > y.score - pick[b].score)) pick[a] = x;
        else pick[b] = y;
      }
      return pick.reduce((sum, p) => sum + p.score, 0);
    };
    const topsOf = (p, v) => p.slots.map((s) => choose(s, v, []));
    for (let pass = 1; pass < DEPTH; pass++) {
      const next = new Map();
      for (const [n, p] of parts) next.set(n, p.slots.length ? own(p) + total(p.slots, value, topsOf(p, value)) : own(p));
      value = next;
    }
    // For each part with slots: which options cost how much compared with its best setup.
    const costs = new Map();
    const optionsOf = (n) => {
      if (!costs.has(n)) {
        const p = parts.get(n), tops = topsOf(p, value), top = total(p.slots, value, tops), out = [];
        p.slots.forEach((s, i) => {
          for (const o of s.options) {
            const v = value.get(o);
            if (v === undefined || !(v > 0) || tops[i].score - v > 60) continue;
            const cost = top - total(p.slots, value, tops, i, o);
            if (cost <= GOOD) out.push([o, cost]);
          }
        });
        costs.set(n, out);
      }
      return costs.get(n);
    };
    for (const [g, gun] of parts) {
      if (!gun.gun) continue;
      // slack = how much worse than the very best build this branch may still be
      const slack = new Map([[g, GOOD]]), queue = [g];
      while (queue.length) {
        const from = queue.shift(), left = slack.get(from);
        for (const [o, cost] of optionsOf(from)) {
          const rest = left - Math.max(0, cost);
          if (rest < 0 || rest <= (slack.get(o) ?? -1)) continue;
          slack.set(o, rest);
          queue.push(o);
          if (own(parts.get(o)) >= USEFUL) ((GOOD - rest <= NEAR ? meta : good)[o] ??= new Set()).add(g);
        }
      }
    }
  }
  const fitted = new Set([...parts.values()].flatMap((p) => p.slots.flatMap((s) => s.options)));
  const onMuzzle = new Set([...parts.values()].flatMap((p) => p.slots.filter((s) => s.muzzle).flatMap((s) => s.options)));
  const judged = [...fitted].filter((n) => {
    const p = parts.get(n);
    if (p?.quiet || (onMuzzle.has(n) && p?.slots.some((s) => s.options.some((o) => parts.get(o)?.quiet)))) return false;
    return p && !p.gun && GOALS.some((goal) => -p.recoil * goal.recoil + p.ergo * goal.ergo >= USEFUL);
  });
  const lists = (o) => Object.fromEntries(Object.entries(o).map(([n, guns]) => [n, [...guns]]).filter(([, guns]) => guns.length));
  for (const [n, guns] of Object.entries(good)) for (const g of meta[n] ?? []) guns.delete(g);
  return { meta: lists(meta), good: lists(good), judged };
}
