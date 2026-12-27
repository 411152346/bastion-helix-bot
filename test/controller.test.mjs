import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTROLLER_SRC = readFileSync(join(__dirname, "..", "controller.js"), "utf8");
const FP = 65536;

function loadController() {
  delete globalThis.controller;
  new Function(CONTROLLER_SRC)();
  return globalThis.controller;
}

function makeMockHello(overrides = {}) {
  const W = 32, H = 32;
  const terrain = new Array(W * H).fill(0);
  const heights = new Array(W * H).fill(20);
  // Put a class-8 building wall across the middle with a 4-tile street gap at y=14..17
  for (let y = 4; y < 28; y++) {
    if (y >= 14 && y <= 17) continue;
    terrain[y * W + 16] = 8;
    heights[y * W + 16] = 120;
  }
  return {
    side: 0,
    seed: 12345,
    draft: {
      roster: ["scout", "mbt", "artillery", "drone", "missile", "engineer", "apc"],
      costs: { scout: 2, mbt: 4, artillery: 4, drone: 2, missile: 4, engineer: 3, apc: 3 },
      budget: 12,
      min: 3,
      max: 5,
    },
    rules: {
      version: "s3.0.1",
      tickHz: 20,
      maxTicks: 4800,
      width: W,
      height: H,
      terrainSpeed: { 0: FP, 1: 32768, 2: 0, 3: 39322, 4: 0, 5: 104858, 6: 0, 7: FP, 8: 0 },
      forestStopsShellsAfter: 4,
      friendlyFire: true,
      heightAdvantage: { minDelta: 20, rangeBonus: 75366 },
      objectives: { centreOpensAt: 500 },
      resupply: { radius: 3 * FP, ticksPerRound: 40 },
      units: {
        mbt: {
          kind: "mbt", hp: 160, armor: [20, 10, 4], maxSpeed: 11469, turnRate: 34, turretRate: 51,
          eyeHeight: 5, radius: 39322, ammo: 18,
          gun: { mode: "direct", damage: 45, maxRange: 30 * FP, reload: 80, shellSpeed: 3 * FP, aimTolerance: 12.75, antiAir: false, moveDispersion: 40 },
        },
        apc: {
          kind: "apc", hp: 110, armor: [12, 8, 4], maxSpeed: 14746, turnRate: 51, turretRate: 85,
          eyeHeight: 5, radius: 36045, captureWeight: 2,
          gun: { mode: "direct", damage: 10, maxRange: 14 * FP, reload: 30, shellSpeed: 147456, aimTolerance: 21.25, antiAir: true, moveDispersion: 28 },
        },
        scout: {
          kind: "scout", hp: 60, armor: [4, 2, 0], maxSpeed: 19661, turnRate: 102, turretRate: 102,
          eyeHeight: 6, radius: 29491,
          gun: { mode: "direct", damage: 8, maxRange: 18 * FP, reload: 20, shellSpeed: 2 * FP, aimTolerance: 102, antiAir: true, moveDispersion: 23 },
        },
        drone: {
          kind: "drone", hp: 30, armor: [0, 0, 0], maxSpeed: 22938, turnRate: 137, turretRate: 0,
          eyeHeight: 40, radius: 26214, air: true,
          gun: { mode: "none", damage: 0, maxRange: 0, reload: 0, shellSpeed: 0, aimTolerance: 0 },
        },
      },
    },
    map: {
      width: W,
      height: H,
      family: "city",
      terrain,
      heights,
      fog: new Array(W * H).fill(0),
      spawns: [[6, 16], [26, 16]],
    },
    objectives: [
      { x: 16 * FP + FP / 2, y: 16 * FP + FP / 2, radius: 6 * FP, weight: 4, owner: null, state: "empty" },
      { x: 10 * FP + FP / 2, y: 8 * FP + FP / 2, radius: 5 * FP, weight: 1, owner: null, state: "empty" },
      { x: 22 * FP + FP / 2, y: 24 * FP + FP / 2, radius: 5 * FP, weight: 1, owner: null, state: "empty" },
    ],
    ...overrides,
  };
}

test("draft() selects a legal 12-point combined-arms squad", () => {
  const c = loadController();
  const h = makeMockHello();
  const squad = c.draft(h);
  assert.ok(Array.isArray(squad));
  assert.ok(squad.length >= h.draft.min && squad.length <= h.draft.max);
  const totalCost = squad.reduce((sum, k) => sum + h.draft.costs[k], 0);
  assert.ok(totalCost <= h.draft.budget, `cost ${totalCost} exceeds budget`);
  assert.deepEqual(squad, ["mbt", "apc", "apc", "scout"]);
});

test("tick() emits strictly integer order fields and steers through building gap", () => {
  const c = loadController();
  const h = makeMockHello();
  c.hello(h);

  const obs = {
    tick: 520,
    side: 0,
    canMove: true,
    score: [0, 0],
    hillOwner: null,
    objectives: h.objectives,
    smokes: [],
    mines: [],
    incoming: [],
    contacts: [],
    units: [
      { id: 1, side: 0, kind: "mbt", x: 14 * FP, y: 10 * FP, heading: 0, turret: 0, speed: 0, hp: 160, maxHp: 160, reload: 0, reload2: 0, alive: true, blocked: false, ammo: 18 },
      { id: 2, side: 0, kind: "apc", x: 14 * FP, y: 16 * FP, heading: 0, turret: 0, speed: 0, hp: 110, maxHp: 110, reload: 0, reload2: 0, alive: true, blocked: false, ammo: -1 },
    ],
  };

  const out = c.tick(obs);
  assert.equal(out.units.length, 2);
  for (const ord of out.units) {
    assert.ok(Number.isInteger(ord.id));
    if (ord.throttle !== undefined) {
      assert.ok(Number.isInteger(ord.throttle));
      assert.ok(ord.throttle >= -FP && ord.throttle <= FP);
    }
    if (ord.steer !== undefined) {
      assert.ok(Number.isInteger(ord.steer));
      assert.ok(ord.steer >= -FP && ord.steer <= FP);
    }
    if (ord.aimAt !== undefined) {
      assert.ok(Number.isInteger(ord.aimAt[0]) && Number.isInteger(ord.aimAt[1]));
    }
  }
  // Unit 1 is north of the building gap (y=10, wall at x=16, gap at y=14..17); should steer south (+steer) toward the gap
  assert.ok(out.units[0].steer > 0, `expected MBT to steer south toward city gap, got steer=${out.units[0].steer}`);
});

test("friendlyFire guard prevents MBT from firing through an allied APC", () => {
  const c = loadController();
  const h = makeMockHello();
  c.hello(h);

  const obs = {
    tick: 600,
    side: 0,
    canMove: true,
    score: [0, 0],
    hillOwner: null,
    objectives: h.objectives,
    smokes: [],
    mines: [],
    incoming: [],
    contacts: [
      { id: 10, kind: "mbt", x: 24 * FP, y: 16 * FP, heading: 2048, speed: 0, hpFrac: FP, seenBy: [1, 2] },
    ],
    units: [
      { id: 1, side: 0, kind: "mbt", x: 10 * FP, y: 16 * FP, heading: 0, turret: 0, speed: 0, hp: 160, maxHp: 160, reload: 0, reload2: 0, alive: true, blocked: false, ammo: 18 },
      // Ally APC directly in the line of fire between x=10 and x=24 on y=16
      { id: 2, side: 0, kind: "apc", x: 17 * FP, y: 16 * FP, heading: 0, turret: 0, speed: 0, hp: 110, maxHp: 110, reload: 0, reload2: 0, alive: true, blocked: false, ammo: -1 },
    ],
  };

  const out = c.tick(obs);
  const mbtOrder = out.units.find((u) => u.id === 1);
  assert.notEqual(mbtOrder.fire, true, "MBT must not fire through friendly APC");
});

test("MBT skips airborne drones when antiAir is false while APC engages them", () => {
  const c = loadController();
  const h = makeMockHello();
  c.hello(h);

  const obs = {
    tick: 620,
    side: 0,
    canMove: true,
    score: [0, 0],
    hillOwner: null,
    objectives: h.objectives,
    smokes: [],
    mines: [],
    incoming: [],
    contacts: [
      { id: 11, kind: "drone", x: 19 * FP, y: 16 * FP, heading: 2048, speed: 0, hpFrac: FP, seenBy: [1, 2] },
    ],
    units: [
      { id: 1, side: 0, kind: "mbt", x: 12 * FP, y: 16 * FP, heading: 0, turret: 0, speed: 0, hp: 160, maxHp: 160, reload: 0, reload2: 0, alive: true, blocked: false, ammo: 18 },
      { id: 2, side: 0, kind: "apc", x: 12 * FP, y: 15 * FP, heading: 0, turret: 92, speed: 0, hp: 110, maxHp: 110, reload: 0, reload2: 0, alive: true, blocked: false, ammo: -1 },
    ],
  };

  const out = c.tick(obs);
  const mbtOrder = out.units.find((u) => u.id === 1);
  const apcOrder = out.units.find((u) => u.id === 2);
  assert.notEqual(mbtOrder.fire, true, "MBT (antiAir=false) must not fire at airborne drone");
  assert.equal(apcOrder.fire, true, "APC (antiAir=true) should engage airborne drone within range");
});

test("incoming artillery triggers immediate evasive movement", () => {
  const c = loadController();
  const h = makeMockHello();
  c.hello(h);

  const obs = {
    tick: 700,
    side: 0,
    canMove: true,
    score: [0, 0],
    hillOwner: null,
    objectives: h.objectives,
    smokes: [],
    mines: [],
    incoming: [{ x: 16 * FP, y: 16 * FP, ticks: 20 }],
    contacts: [],
    units: [
      // Parked inside centre objective (normally would hold still), but artillery is incoming at its tile!
      { id: 2, side: 0, kind: "apc", x: 15 * FP, y: 16 * FP, heading: 2048, turret: 0, speed: 0, hp: 110, maxHp: 110, reload: 0, reload2: 0, alive: true, blocked: false, ammo: -1 },
    ],
  };

  const out = c.tick(obs);
  const apcOrder = out.units[0];
  assert.ok(apcOrder.throttle > 0, `expected APC to sprint away from incoming artillery, got throttle=${apcOrder.throttle}`);
});
