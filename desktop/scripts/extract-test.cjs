// Dev tool: read the extract list off in-raid screenshots and log the result to <dataDir>/extract-test.log.
//   npx electron scripts/extract-test.cjs <dataDir> <map nameId> <pmc|scav> <screenshot.png> [more.png...]
const { app } = require("electron");
const fs = require("fs");
const path = require("path");
const [dataDir, map, faction, ...files] = process.argv.slice(process.argv.findIndex((a) => a.endsWith("extract-test.cjs")) + 1);
const logFile = path.join(dataDir, "extract-test.log");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(logFile, "");
const log = (...a) => fs.appendFileSync(logFile, a.join(" ") + "\n");
app.whenReady().then(async () => {
  try {
    const { readExtractList } = require("../src/scanner/extract-list");
    const { maps } = JSON.parse(fs.readFileSync(path.join(__dirname, "../../data/maps.json"), "utf8"));
    const extracts = maps.find((m) => m.nameId === map).extracts.filter((e) => e.faction === faction || e.faction === "shared");
    for (const f of files) {
      const t = Date.now();
      const rows = await readExtractList(f, extracts, dataDir);
      log(`${path.basename(f)}: ${rows ? `${rows.length} rows` : "list not open"} (${Date.now() - t} ms)`);
      for (const r of rows ?? []) log(`   ${r.text} -> ${r.extract?.name ?? "NO MATCH"}${r.unsure ? "  (???)" : ""}`);
    }
  } catch (e) { log("FAILED", e.stack); }
  await require("../src/scanner/stash-scan").shutdown();
  app.quit();
});
