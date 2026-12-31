import { metaParts } from "./meta.js";

// Loads map and quest data from tarkov.dev's JSON API (https://json.tarkov.dev/endpoints) and converts it
// into the shape the map page uses. The JSON API stores names as translation keys and links objects by id,
// so we resolve both here. Shared by the Worker and the daily snapshot job (scripts/snapshot-data.mjs).

// Our mode names -> tarkov.dev's. Every loader takes one of these modes.
const GAME_MODES = { regular: "regular", season: "pvp-season", pve: "pve" };

const getJson = (mode) => async (endpoint) => {
  const path = `${GAME_MODES[mode]}/${endpoint}`;
  const res = await fetch(`https://json.tarkov.dev/${path}`, { headers: { "user-agent": "tarkov-timmy (personal project)" } });
  if (!res.ok) throw new Error(`json.tarkov.dev/${path}: HTTP ${res.status}`);
  const body = await res.json();
  if (!body?.data) throw new Error(`json.tarkov.dev/${path}: no data`);
  return body.data;
};

// Rough "worth a detour" score per container type (1 = filler, 5 = always check). Unlisted types are skipped.
const LOOT_VALUE = {
  safe: 5, "bank-safe": 5, "shturmans-stash": 5, "pc-block": 4, "technical-supply-crate": 4, "buried-barrel-cache": 3, "ground-cache": 3,
  medcase: 3, "medical-supply-crate": 3, "weapon-box": 3, toolbox: 3, "plastic-suitcase": 3, "lab-technician-body": 3,
  jacket: 2, "duffle-bag": 2, "dead-scav": 2, "scav-body": 2, "pmc-body": 2, "civilian-body": 2, "ration-supply-crate": 2,
  "grenade-box": 2, "cash-register": 2, "bank-cash-register": 2,
  medbag: 1, "wooden-ammo-box": 1, drawer: 1, "wooden-crate": 1,
};

const pos = (p) => (p ? { x: p.x, y: p.y, z: p.z } : null);
const outline = (o) => (Array.isArray(o) && o.length ? o.map(pos) : null);

const near = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

// Names tarkov.dev hasn't translated yet (used only while its own translation is missing).
const MOB_NAMES = {
  bossPovadyr: "Povodyr", followerPovadyr: "Follower (Povodyr's guard)",
  untarSecurity: "UNTAR Security", untarPatrolman: "UNTAR Patrol", untarQRF: "UNTAR QRF", untarSniper: "UNTAR Snipers",
};
// Spawns that aren't real bosses (UNTAR, Santa, and PvE's AI PMCs); the page lists these apart.
const mobKind = (id) => (id.startsWith("untar") ? "untar" : id === "gifter" ? "event" : /^pmc(BEAR|USEC)$/.test(id) ? "pmc" : undefined);

// Since patch 1.4 some maps list extracts without saying who can use them. The same extracts exist on the
// map's twin, which does say, so copy from the closest one with the same name there.
const TWIN_MAP = { "night-factory": "factory", "ground-zero-21": "ground-zero" };
function factionOf(e, twin) {
  if (e.faction) return e.faction;
  const match = (twin?.extracts ?? []).filter((x) => x.name === e.name && x.faction).sort((a, b) => near(a.position, e.position) - near(b.position, e.position))[0];
  return match?.faction ?? "shared"; // unknown: better shown to everyone than hidden
}

// Season 2 added extract variants with these name endings: "_UN" (vehicle, paid in euros) and "_vent". tarkov.dev
// lists them for every mode; the patch notes only describe them for PvP Season. (Reserve isn't on the season's
// list of changed maps: its "_vent" is the old Sewer Manhole.)
const isSeasonExtract = (e) => /_(UN|vent)$/.test(e.name);
function extractsFor(mode, extracts) {
  const samePlace = (a, b) => a !== b && near(a.position, b.position) < 5;
  return extracts.filter((e) => mode === "season"
    // The euro version replaces the normal vehicle extract.
    ? isSeasonExtract(e) || !extracts.some((x) => /_UN$/.test(x.name) && samePlace(x, e) && /V-?Ex|auto|car/i.test(e.name))
    // Outside the season, drop a variant that just sits on top of a normal extract.
    : !(isSeasonExtract(e) && extracts.some((x) => !isSeasonExtract(x) && samePlace(x, e))));
}

export async function loadMaps(mode = "regular") {
  const get = getJson(mode);
  const [data, en, itemsEn] = await Promise.all([get("maps"), get("maps_en"), get("items_en")]);
  const t = (k) => (k == null ? null : en[k] ?? k);
  const item = (id) => (id ? { name: itemsEn[`${id} Name`] ?? id, shortName: itemsEn[`${id} ShortName`] ?? null } : null);
  const mob = (id) => {
    const name = t(data.mobs?.[id]?.name ?? id);
    return { name: MOB_NAMES[id] && /^(boss|untar)[A-Z]/.test(name) ? MOB_NAMES[id] : name, kind: mobKind(id) };
  };
  const allMaps = Object.values(data.maps);
  const mapRef = (id) => {
    const m = data.maps[id];
    return m ? { name: t(m.name), normalizedName: m.normalizedName } : null;
  };

  const maps = allMaps.map((m) => {
    const switchName = Object.fromEntries((m.switches ?? []).map((s) => [s.id, t(s.name)]));
    // Upstream data sometimes tags every extract on a map with the same switch (e.g. all 28 on Customs).
    // A switch shared by every extract isn't a real requirement, so drop it.
    const extracts = m.extracts ?? [];
    const twin = allMaps.find((x) => x.normalizedName === TWIN_MAP[m.normalizedName]);
    const onEvery = new Set(extracts.length > 2 ? (extracts[0].switches ?? []).filter((id) => extracts.every((e) => e.switches?.includes(id))) : []);
    return {
      id: m.id,
      name: t(m.name),
      nameId: m.nameId,
      normalizedName: m.normalizedName,
      raidDuration: m.raidDuration,
      players: m.players,
      wiki: m.wiki,
      extracts: extractsFor(mode, extracts).map((e) => ({
        id: e.id,
        name: t(e.name),
        faction: factionOf(e, twin),
        season: (m.nameId !== "RezervBase" && isSeasonExtract(e)) || undefined,
        position: pos(e.position),
        outline: outline(e.outline),
        top: e.top,
        bottom: e.bottom,
        switches: (e.switches ?? []).filter((id) => !onEvery.has(id)).map((id) => ({ id, name: switchName[id] ?? "a switch" })),
        transferItem: e.transferItem ? { item: item(e.transferItem.item), count: e.transferItem.count } : null,
      })),
      transits: (m.transits ?? []).map((tr) => ({
        id: tr.id,
        description: /^tr_/.test(t(tr.description) ?? "tr_") ? `Transit to ${mapRef(tr.map)?.name ?? "another map"}` : t(tr.description),
        conditions: /_COND$/i.test(t(tr.conditions) ?? "") ? null : t(tr.conditions), // some are untranslated codes
        map: mapRef(tr.map),
        position: pos(tr.position),
        outline: outline(tr.outline),
      })),
      bosses: (m.bosses ?? []).map((b) => ({
        boss: mob(b.mob),
        spawnChance: b.spawnChance,
        spawnTime: b.spawnTime,
        spawnTimeRandom: b.spawnTimeRandom,
        spawnTrigger: t(b.spawnTrigger),
        spawnLocations: (b.spawnLocations ?? []).map((l) => ({
          spawnKey: l.spawnKey,
          name: t(l.name),
          chance: l.chance,
          positions: (l.positions ?? []).map(pos),
        })),
        escorts: (b.escorts ?? []).map((e) => ({ boss: mob(e.mob), amount: e.amount })),
      })),
      spawns: (m.spawns ?? []).map((s) => ({ zoneName: s.zoneName, position: pos(s.position), sides: s.sides, categories: s.categories })),
      hazards: (m.hazards ?? []).map((h) => ({ hazardType: h.hazardType, name: t(h.name), position: pos(h.position), outline: outline(h.outline), top: h.top, bottom: h.bottom })),
      switches: (m.switches ?? []).map((s) => ({ id: s.id, name: t(s.name), switchType: s.switchType, position: pos(s.position) })),
      locks: (m.locks ?? []).map((l) => ({ lockType: l.lockType, needsPower: l.needsPower, key: item(l.key), position: pos(l.position) })),
      btrStops: (m.btrStops ?? []).map((s) => ({ name: t(s.name), x: s.x, y: s.y, z: s.z })),
      // Loot containers, tagged with how worthwhile they usually are (used for the suggested route).
      loot: (m.lootContainers ?? []).flatMap((c) => {
        const type = data.lootContainers?.[c.lootContainer];
        const value = LOOT_VALUE[type?.normalizedName];
        return value && c.position ? [{ kind: type.normalizedName, name: t(type.name), value, position: pos(c.position) }] : [];
      }),
    };
  });
  if (!maps.length) throw new Error("json.tarkov.dev returned no maps");
  return { maps };
}

export async function loadTasks(mode = "regular") {
  const get = getJson(mode);
  const [data, en, itemsEn, tradersEn] = await Promise.all([get("tasks"), get("tasks_en"), get("items_en"), get("traders_en")]);
  const t = (k) => (k == null ? null : en[k] ?? k);
  const short = (id) => ({ shortName: itemsEn[`${id} ShortName`] ?? itemsEn[`${id} Name`] ?? id, name: itemsEn[`${id} Name`] ?? id });
  const questItem = (id) => ({ name: t(data.questItems?.[id]?.name ?? id) });
  const ref = (id) => ({ id });

  const tasks = Object.values(data.tasks).map((task) => ({
    id: task.id,
    name: t(task.name),
    wikiLink: task.wikiLink,
    minPlayerLevel: task.minPlayerLevel,
    kappaRequired: task.kappaRequired,
    lightkeeperRequired: task.lightkeeperRequired,
    trader: { name: tradersEn[`${task.trader} Nickname`] ?? task.trader },
    map: task.map ? ref(task.map) : null,
    objectives: (task.objectives ?? []).map((o) => ({
      id: o.id,
      type: o.type,
      description: t(o.description),
      optional: o.optional,
      maps: (o.maps ?? []).map(ref),
      zones: (o.zones ?? []).map((z) => ({ map: ref(z.map), position: pos(z.position), outline: outline(z.outline), top: z.top, bottom: z.bottom })),
      possibleLocations: (o.possibleLocations ?? []).map((l) => ({ map: ref(l.map), positions: (l.positions ?? []).map(pos) })),
      questItem: o.questItem ? questItem(o.questItem) : undefined,
      markerItem: o.markerItem ? short(o.markerItem) : undefined,
      items: o.items ? o.items.map(short) : undefined,
      requiredKeys: o.requiredKeys ? o.requiredKeys.map((alts) => alts.map(short)) : undefined,
      targetNames: o.targetNames,
      count: o.count,
      exitName: o.exitName ? t(o.exitName) : undefined,
    })),
  }));
  if (!tasks.length) throw new Error("json.tarkov.dev returned no tasks");
  return { tasks };
}

// Items for the stash helper: prices, best trader, flea rules, and what each item is needed for
// (quest hand-ins and hideout upgrades), all keyed by item id.
export async function loadItems(mode = "regular") {
  const get = getJson(mode);
  const [itemsData, itemsEn, tasksData, tasksEn, tradersData, tradersEn, hideout, hideoutEn, barters, crafts] = await Promise.all([
    get("items"), get("items_en"), get("tasks"), get("tasks_en"), get("traders"), get("traders_en"), get("hideout"), get("hideout_en"),
    // Nice to have: without them the page just can't mention barters and crafts.
    get("barters").catch(() => []), get("crafts").catch(() => []),
  ]);
  const name = (id) => itemsEn[`${id} Name`] ?? id;
  const trader = (id) => tradersEn[`${id} Nickname`] ?? id;

  // Who can get you another one, as compact rows. task = id of the quest that unlocks the offer, or 0.
  const traders = Object.values(tradersData).map((t) => ({
    id: t.id, name: trader(t.id), image: t.imageLink ?? null,
    levels: (t.levels ?? []).map((l) => l.requiredPlayerLevel ?? 0), // player level needed for loyalty level 1, 2, 3, 4
  }));
  const traderNo = new Map(traders.map((t, n) => [t.id, n]));
  const bartersFor = {}, craftsFor = {};
  for (const b of Object.values(barters)) {
    if (b.offeredItem?.item && traderNo.has(b.trader)) (bartersFor[b.offeredItem.item] ??= []).push([traderNo.get(b.trader), b.minTraderLevel ?? 1, b.taskUnlock ?? 0]);
  }
  for (const c of Object.values(crafts)) if (c.productItem?.item) (craftsFor[c.productItem.item] ??= []).push([c.station, c.level ?? 1]);

  const items = Object.values(itemsData.items)
    .filter((i) => !i.types?.includes("preset") && !i.types?.includes("disabled"))
    .map((i) => {
      const best = (i.sellToTrader ?? []).filter((s) => s.priceRUB > 0).sort((a, b) => b.priceRUB - a.priceRUB)[0];
      return {
        id: i.id,
        name: name(i.id),
        short: itemsEn[`${i.id} ShortName`] ?? null,
        w: i.width ?? 1,
        h: i.height ?? 1,
        flea: i.avg24hPrice || i.lastLowPrice || null,
        fleaLevel: mode === "season" ? null : i.minLevelForFlea ?? null, // the season's flea opens with a task instead
        noFlea: i.types?.includes("noFlea") ?? false,
        offers: i.types?.includes("noFlea") ? null : i.lastOfferCount ?? null, // flea listings at tarkov.dev's last look
        base: i.basePrice ?? 0, // the flea fee is worked out from this
        trader: best ? { name: trader(best.trader), price: best.priceRUB } : null,
        // [trader number, ₽ price, loyalty level, task]
        buy: (i.buyFromTrader ?? []).filter((b) => traderNo.has(b.trader)).map((b) => [traderNo.get(b.trader), b.priceRUB, b.minTraderLevel ?? 1, b.taskUnlock ?? 0]).sort((a, b) => a[1] - b[1]),
        // Rounds only: [penetration, damage, projectiles, caliber, rounds per stack]
        round: i.properties?.propertiesType === "ItemPropertiesAmmo" && i.properties.caliber
          ? [i.properties.penetrationPower ?? 0, i.properties.damage ?? 0, i.properties.projectileCount ?? 1, i.properties.caliber, i.properties.stackMaxSize ?? 1] : undefined,
        barter: bartersFor[i.id], // [trader number, loyalty level, task]
        craft: craftsFor[i.id], // [hideout station id, level]
        types: (i.types ?? []).filter((t) => ["barter", "keys", "ammo", "meds", "provisions", "gun", "mods", "armor", "rig", "backpack", "container", "headphones", "glasses", "helmet", "wearable", "grenade", "suppressor"].includes(t)),
        icon: i.iconLink ?? null,
        grid: i.gridImageLink ?? null, // full-size stash icon, used by the desktop app's stash scanner
        wiki: i.wikiLink ?? null,
      };
    });

  // Quest needs: hand-ins (giveItem/plantItem) and keys a quest requires.
  const quests = {};
  const add = (id, need) => (quests[id] ??= []).push(need);
  for (const task of Object.values(tasksData.tasks)) {
    const taskName = tasksEn[task.name] ?? task.name;
    for (const o of task.objectives ?? []) {
      if ((o.type === "giveItem" || o.type === "plantItem") && o.items?.length) {
        for (const id of o.items) add(id, { task: task.id, taskName, objective: o.id, count: o.count ?? 1, fir: !!o.foundInRaid, kappa: !!task.kappaRequired, alternatives: o.items.length });
      }
      for (const alts of o.requiredKeys ?? []) for (const id of alts) add(id, { task: task.id, taskName, count: 1, fir: false, key: true });
    }
  }

  const stations = Object.values(hideout).map((s) => ({
    id: s.id,
    name: hideoutEn[s.name] ?? s.name,
    levels: (s.levels ?? []).map((l) => ({
      level: l.level,
      items: (l.itemRequirements ?? []).map((r) => ({ id: r.item, count: r.count, fir: !!r.attributes?.foundInRaid })),
    })),
  })).sort((a, b) => a.name.localeCompare(b.name));

  // Gun compatibility, as indexes into `items` to keep it small: which parts fit each item's slots
  // (follow these from a gun to find every attachment for it), and which ammo each gun takes.
  const index = new Map(items.map((it, n) => [it.id, n]));
  const slots = {}, ammo = {};
  // Ammo packs (boxes): which round is inside, so a pack is judged like its rounds.
  for (const raw of Object.values(itemsData.items)) {
    const [inside, ...rest] = raw.containsItems ?? [];
    const pack = items[index.get(raw.id)], r = index.get(inside?.item);
    if (pack && !rest.length && items[r]?.round) pack.pack = r;
  }
  for (const raw of Object.values(itemsData.items)) {
    const n = index.get(raw.id);
    if (n === undefined) continue;
    const fits = new Set();
    for (const s of raw.properties?.slots ?? []) for (const id of s.filters?.allowedItems ?? []) if (index.has(id)) fits.add(index.get(id));
    if (fits.size) slots[n] = [...fits];
    const rounds = (raw.properties?.allowedAmmo ?? []).map((id) => index.get(id)).filter((x) => x !== undefined);
    if (rounds.length) ammo[n] = rounds;
  }

  // Quest names and levels: unlocks for trader offers, and a floor for the player's own level.
  const tasks = {};
  for (const t of Object.values(tasksData.tasks)) tasks[t.id] = [tasksEn[t.name] ?? t.name, t.minPlayerLevel ?? 0];

  if (items.length < 1000) throw new Error(`json.tarkov.dev returned only ${items.length} items`);
  return {
    items, quests, stations, traders, tasks, compat: { slots, ammo, ...metaParts(Object.values(itemsData.items), index) },
    fleaLevel: itemsData.fleaMarket?.minPlayerLevel ?? 15,
    fleaFee: [itemsData.fleaMarket?.sellOfferFeeRate ?? 0.05, itemsData.fleaMarket?.sellRequirementFeeRate ?? 0.05],
  };
}

export const LOADERS = { maps: loadMaps, tasks: loadTasks, items: loadItems };
