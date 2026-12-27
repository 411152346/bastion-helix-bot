#!/usr/bin/env node
// Reproducible benchmark harness for Bastion-Helix against official battle.training SDK (s3.0.1)
// Downloads arena-sim.mjs, local-test.mjs, and starter.js into .cache/ on first run,
// then runs both head-to-head vs starter.js and full Season 3 house-bot evaluation.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const CACHE = join(ROOT, ".cache");
mkdirSync(CACHE, { recursive: true });

const SDK_FILES = [
  ["arena-sim.mjs", "https://api.battle.training/sdk/arena-sim.mjs"],
  ["local-test.mjs", "https://api.battle.training/sdk/local-test.mjs"],
  ["starter.js", "https://api.battle.training/starters/controller.js"],
];

for (const [name, url] of SDK_FILES) {
  const dest = join(CACHE, name);
  if (!existsSync(dest)) {
    console.log(`Fetching ${url} -> .cache/${name}`);
    const res = await fetch(url, { headers: { "User-Agent": "bastion-helix-benchmark/1.0" } });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    writeFileSync(dest, await res.text(), "utf8");
  }
}

const sim = await import(join(CACHE, "arena-sim.mjs"));
const botSrc = readFileSync(join(ROOT, "controller.js"), "utf8");
const starterSrc = readFileSync(join(CACHE, "starter.js"), "utf8");

function loadController(src) {
  delete globalThis.controller;
  new Function(src)();
  const c = globalThis.controller;
  return {
    ...(typeof c.draft === "function" ? { draft: (h) => c.draft(h) } : {}),
    hello: (h) => c.hello && c.hello(h),
    tick: (o) => {
      const r = c.tick(o);
      return r ? { tick: o.tick, units: r.units ?? [], ...(typeof r.say === "string" ? { say: r.say } : {}) } : { tick: o.tick, units: [] };
    },
  };
}

console.log("\n=== 1. Head-to-Head: Bastion-Helix vs Official starter.js (10 seeds = 20 games, s3.0.1) ===");
let w = 0, l = 0, d = 0, verified = 0, refused = 0;
for (let s = 1; s <= 10; s++) {
  const seed = (s * 2654435761) >>> 0;
  for (const side of [0, 1]) {
    const me = loadController(botSrc);
    const opp = loadController(starterSrc);
    const r = sim.runMatch(seed, side === 0 ? me : opp, side === 0 ? opp : me, {
      rules: sim.RULES_S3_CURRENT,
      names: side === 0 ? ["bastion-helix", "starter"] : ["starter", "bastion-helix"],
      onTick: (_st, ev) => {
        for (const e of ev) if (e.kind === "refused" && e.side === side) refused++;
      },
    });
    const decoded = sim.decodeReplay(sim.encodeReplay(r.replay));
    if (sim.verifyReplay(decoded, { rules: sim.RULES_S3_CURRENT }).ok) verified++;
    if (r.final.winner === side) w++;
    else if (r.final.winner === 1 - side) l++;
    else d++;
  }
}
console.log(`Result: W=${w} L=${l} D=${d} (${((w + 0.5 * d) / 20 * 100).toFixed(1)}%) | refused=${refused} | replays verified=${verified}/20`);

console.log("\n=== 2. Official Harness vs House Bots (6 seeds = 48 games, s3.0.1) ===");
const res = spawnSync(process.execPath, [
  join(CACHE, "local-test.mjs"),
  join(ROOT, "controller.js"),
  "--rules", "s3",
  "--seeds", "6",
  "--vs", "brawler,holder,random,hunter",
  "--quiet",
], { stdio: "inherit" });
if (res.status !== 0) process.exit(res.status ?? 1);
