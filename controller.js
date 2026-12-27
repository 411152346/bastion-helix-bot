// Bastion-Helix v2 — Original Combined-Arms Armor Controller for battle.training
// Designed from first principles for Season 3 (s3.0.1: nature, city, giant-bridge) and Season 2.
// Key engineering pillars:
//   1. Clearance-buffered Dijkstra flow fields precomputed in hello() with corner-safe waypoint stepping
//   2. Dedicated multi-unit objective coordination (early flank lock, timed weight-4 centre pivot,
//      2x-capture APC anchor, aggressive contest & hunter-killer pursuit when behind on score)
//   3. Tile-exact LOS + friendly-fire lane guard + 2-iteration velocity-lead ballistic aiming
//   4. Halt-to-fire precision (zeros out s3 moveDispersion) + frontal-glacis armor angling + arty dodge

const FP = 65536;
const FULL = 4096;
const TWO_PI = Math.PI * 2;
const ANG_TO_RAD = TWO_PI / FULL;
const RAD_TO_ANG = FULL / TWO_PI;

const COS = new Float64Array(FULL);
const SIN = new Float64Array(FULL);
for (let i = 0; i < FULL; i++) {
  COS[i] = Math.cos(i * ANG_TO_RAD);
  SIN[i] = Math.sin(i * ANG_TO_RAD);
}

const INF = 65535;
const DIRS = [
  [1, 0, 10], [-1, 0, 10], [0, 1, 10], [0, -1, 10],
  [1, 1, 14], [-1, 1, 14], [1, -1, 14], [-1, -1, 14],
];

let rules, map, side, W, H, N;
let passGrid;     // Uint8Array: 1 if ground passable
let safeGrid;     // Uint8Array: 1 if passable and no orthogonal impassable neighbor
let tileCost;     // Uint8Array: integer terrain weight (0 = impassable)
let objFields;    // Array<Uint16Array>: flow field per objective
let spawnField;   // Uint16Array: flow field to own spawn (for ammo resupply)
let ownSpawn;     // [x, y] Q16.16
let enemySpawn;   // [x, y] Q16.16
let mapCenter;    // [x, y] Q16.16
let objMeta;      // [{ idx, x, y, radius, weight, isCentre, distOwn, distEnemy }]
let centreIdx;    // index of centre objective (or -1)
let nearFlankIdx; // index of closest flank objective to own spawn (or -1)
let farFlankIdx;  // index of farthest flank objective (enemy flank, or -1)
let unitMem;      // Map<id, { stuckTicks, stuckDir, lastX, lastY, resupplying }>
let lastContacts; // Map<id, { id, kind, x, y, heading, speed, hpFrac, tick }>
let lastSayTick;

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function distSq(ax, ay, bx, by) { const dx = bx - ax, dy = by - ay; return dx * dx + dy * dy; }
function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round(Math.atan2(by - ay, bx - ax) * RAD_TO_ANG) & (FULL - 1);
}
function angDiff(a, b) {
  let d = (b - a) & (FULL - 1);
  return d > 2048 ? d - FULL : d;
}

function isTilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return passGrid[ty * W + tx] === 1;
}
function isPointPassable(x, y) {
  return isTilePassable(x >> 16, y >> 16);
}

// Fast exact binary-heap Dijkstra over 128x128 tile grid (zero GC inside loop)
function computeExactFlowField(goalTx, goalTy) {
  const distArr = new Uint16Array(N);
  distArr.fill(INF);

  let gx = clamp(goalTx, 0, W - 1);
  let gy = clamp(goalTy, 0, H - 1);
  if (!isTilePassable(gx, gy)) {
    let found = false;
    for (let r = 1; r <= 12 && !found; r++) {
      for (let dy = -r; dy <= r && !found; dy++) {
        for (let dx = -r; dx <= r && !found; dx++) {
          if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
          const nx = gx + dx, ny = gy + dy;
          if (isTilePassable(nx, ny)) { gx = nx; gy = ny; found = true; }
        }
      }
    }
  }

  const maxHeap = N * 2;
  const heapNode = new Int32Array(maxHeap);
  const heapDist = new Uint16Array(maxHeap);
  let heapSize = 0;

  const startIdx = gy * W + gx;
  distArr[startIdx] = 0;
  heapNode[0] = startIdx;
  heapDist[0] = 0;
  heapSize = 1;

  while (heapSize > 0) {
    const u = heapNode[0];
    const du = heapDist[0];
    heapSize--;
    if (heapSize > 0) {
      const lastN = heapNode[heapSize];
      const lastD = heapDist[heapSize];
      let i = 0;
      const half = heapSize >> 1;
      while (i < half) {
        const l = (i << 1) + 1;
        const r = l + 1;
        const best = (r < heapSize && heapDist[r] < heapDist[l]) ? r : l;
        if (lastD <= heapDist[best]) break;
        heapNode[i] = heapNode[best];
        heapDist[i] = heapDist[best];
        i = best;
      }
      heapNode[i] = lastN;
      heapDist[i] = lastD;
    }

    if (du > distArr[u]) continue;

    const ux = u % W;
    const uy = (u - ux) / W;

    for (let k = 0; k < 8; k++) {
      const dx = DIRS[k][0], dy = DIRS[k][1];
      const nx = ux + dx, ny = uy + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const ni = ny * W + nx;
      const c = tileCost[ni];
      if (c === 0) continue;
      if (dx !== 0 && dy !== 0) {
        if (passGrid[uy * W + nx] === 0 || passGrid[ny * W + ux] === 0) continue;
      }
      const step = (DIRS[k][2] * c) >> 2;
      const nd = du + (step < 1 ? 1 : step);
      if (nd < distArr[ni] && nd < INF) {
        distArr[ni] = nd;
        if (heapSize < maxHeap - 1) {
          let i = heapSize++;
          while (i > 0) {
            const p = (i - 1) >> 1;
            if (heapDist[p] <= nd) break;
            heapNode[i] = heapNode[p];
            heapDist[i] = heapDist[p];
            i = p;
          }
          heapNode[i] = ni;
          heapDist[i] = nd;
        }
      }
    }
  }
  return distArr;
}

// Check if straight grid line between two tiles is completely passable (prevents corner clipping)
function tileLinePassable(x0, y0, x1, y1) {
  const minX = x0 < x1 ? x0 : x1, maxX = x0 > x1 ? x0 : x1;
  const minY = y0 < y1 ? y0 : y1, maxY = y0 > y1 ? y0 : y1;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!isTilePassable(x, y)) return false;
    }
  }
  return true;
}

// Corner-safe flow-field steering: takes 1-step neighbor, extends to 2-step ONLY if bounding box is clear
function flowHeading(field, ux, uy) {
  const tx = clamp(ux >> 16, 0, W - 1);
  const ty = clamp(uy >> 16, 0, H - 1);
  let bestDist = field[ty * W + tx];
  let bx = tx, by = ty;

  for (let k = 0; k < 8; k++) {
    const dx = DIRS[k][0], dy = DIRS[k][1];
    const nx = tx + dx, ny = ty + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    if (!isTilePassable(nx, ny)) continue;
    if (dx !== 0 && dy !== 0 && (!isTilePassable(nx, ty) || !isTilePassable(tx, ny))) continue;
    const nd = field[ny * W + nx];
    if (nd < bestDist) { bestDist = nd; bx = nx; by = ny; }
  }

  // Try 2nd step only when the whole 2x2/3x3 box is open (never clips a city corner!)
  let fx = bx, fy = by;
  let best2 = bestDist;
  for (let k = 0; k < 8; k++) {
    const dx = DIRS[k][0], dy = DIRS[k][1];
    const nx = bx + dx, ny = by + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    if (!isTilePassable(nx, ny)) continue;
    if (dx !== 0 && dy !== 0 && (!isTilePassable(nx, by) || !isTilePassable(bx, ny))) continue;
    const nd = field[ny * W + nx];
    if (nd < best2 && tileLinePassable(tx, ty, nx, ny)) {
      best2 = nd; fx = nx; fy = ny;
    }
  }

  const wx = fx * FP + (FP >> 1);
  const wy = fy * FP + (FP >> 1);
  return angleTo(ux, uy, wx, wy);
}

// Tile-exact line-of-fire check
function hasClearShot(ux, uy, tx, ty, eyeHeight, targetIsAir) {
  const dx = tx - ux, dy = ty - uy;
  const d = Math.hypot(dx, dy);
  if (d < 1024) return true;

  const steps = Math.max(2, Math.ceil((d / FP) * 1.8));
  const inv = 1 / steps;
  const sTx = clamp(ux >> 16, 0, W - 1);
  const sTy = clamp(uy >> 16, 0, H - 1);
  const eTx = clamp(tx >> 16, 0, W - 1);
  const eTy = clamp(ty >> 16, 0, H - 1);

  const startZ = map.heights[sTy * W + sTx] + eyeHeight;
  const endZ = map.heights[eTy * W + eTx] + (targetIsAir ? 36 : 3);
  const maxForest = rules.forestStopsShellsAfter || 4;
  let forestCount = 0;
  let lastTile = sTy * W + sTx;

  for (let i = 1; i < steps; i++) {
    const t = i * inv;
    const ix = (ux + dx * t) >> 16;
    const iy = (uy + dy * t) >> 16;
    if (ix < 0 || iy < 0 || ix >= W || iy >= H) return false;
    const idx = iy * W + ix;
    if (idx !== lastTile) {
      lastTile = idx;
      const tc = map.terrain[idx];
      if (tc === 6) return false;
      if (tc === 1) {
        forestCount++;
        if (forestCount >= maxForest) return false;
      }
      const rayZ = startZ + (endZ - startZ) * t;
      const gz = map.heights[idx];
      if (tc === 8 && gz > rayZ) return false;
      if (gz > rayZ + 1.5) return false;
    }
  }
  return true;
}

function blocksFriendly(shooter, tx, ty, allies) {
  if (!rules.friendlyFire) return false;
  const ax = shooter.x, ay = shooter.y;
  const dx = tx - ax, dy = ty - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1) return false;
  for (let i = 0; i < allies.length; i++) {
    const a = allies[i];
    if (!a.alive || a.id === shooter.id) continue;
    const aSpec = rules.units[a.kind];
    if (aSpec.air) continue;
    const px = a.x - ax, py = a.y - ay;
    const proj = (px * dx + py * dy) / lenSq;
    if (proj <= 0.02 || proj >= 0.98) continue;
    const cx = ax + dx * proj, cy = ay + dy * proj;
    const clearance = (aSpec.radius || 36000) + 18000;
    if (distSq(a.x, a.y, cx, cy) < clearance * clearance) return true;
  }
  return false;
}

function computeLead(shooter, target, shellSpeed) {
  if (!shellSpeed || shellSpeed <= 0 || !target.speed) return [target.x, target.y];
  const vx = COS[target.heading & 4095] * target.speed;
  const vy = SIN[target.heading & 4095] * target.speed;
  let lx = target.x, ly = target.y;
  for (let iter = 0; iter < 2; iter++) {
    const t = Math.min(12, dist(shooter.x, shooter.y, lx, ly) / shellSpeed);
    lx = clamp(Math.round(target.x + vx * t), FP, (W - 1) * FP);
    ly = clamp(Math.round(target.y + vy * t), FP, (H - 1) * FP);
  }
  return [lx, ly];
}

function expectedArmor(shooter, target) {
  const tSpec = rules.units[target.kind];
  if (!tSpec || !tSpec.armor) return 0;
  const incomingAngle = angleTo(target.x, target.y, shooter.x, shooter.y);
  const diff = Math.abs(angDiff(target.heading, incomingAngle));
  if (diff <= 683) return tSpec.armor[0];
  if (diff <= 1365) return tSpec.armor[1];
  return tSpec.armor[2];
}

function safeSteerHeading(u, spec, wantAngle, allies) {
  if (spec.air) return wantAngle;

  // Gentle friendly separation only when very close (< 1.6 tiles) to prevent spawn lock
  let repX = 0, repY = 0;
  for (let i = 0; i < allies.length; i++) {
    const a = allies[i];
    if (!a.alive || a.id === u.id || rules.units[a.kind].air) continue;
    const dx = u.x - a.x, dy = u.y - a.y;
    const d = Math.hypot(dx, dy);
    if (d > 1 && d < FP * 1.65) {
      const push = (FP * 1.65 - d) / (FP * 1.65);
      repX += (dx / d) * push;
      repY += (dy / d) * push;
    }
  }

  let targetAngle = wantAngle;
  if (repX !== 0 || repY !== 0) {
    const vx = COS[wantAngle] + repX * 0.55;
    const vy = SIN[wantAngle] + repY * 0.55;
    if (vx * vx + vy * vy > 0.04) {
      targetAngle = Math.round(Math.atan2(vy, vx) * RAD_TO_ANG) & (FULL - 1);
    }
  }

  const offsets = [0, 220, -220, 440, -440, 683, -683, 1024, -1024, 1365, -1365];
  for (let i = 0; i < offsets.length; i++) {
    const a = (targetAngle + offsets[i]) & (FULL - 1);
    const p1x = u.x + COS[a] * FP * 0.85, p1y = u.y + SIN[a] * FP * 0.85;
    const p2x = u.x + COS[a] * FP * 1.45, p2y = u.y + SIN[a] * FP * 1.45;
    if (isPointPassable(p1x, p1y) && isPointPassable(p2x, p2y)) return a;
  }
  for (let i = 0; i < offsets.length; i++) {
    const a = (targetAngle + offsets[i]) & (FULL - 1);
    if (isPointPassable(u.x + COS[a] * FP * 0.75, u.y + SIN[a] * FP * 0.75)) return a;
  }
  return targetAngle;
}

function driveToward(order, u, spec, wantAngle, allies, mem) {
  const isAir = !!spec.air;
  const safeAngle = safeSteerHeading(u, spec, wantAngle, allies);
  const diff = angDiff(u.heading, safeAngle);
  const turnRate = spec.turnRate || 34;

  // Backoff ONLY when truly blocked against a wall/unit — never while pivoting in place!
  if (!isAir) {
    if (mem.backoffUntil > 0) {
      mem.backoffUntil--;
      order.throttle = -Math.round(FP * 0.75);
      order.steer = mem.stuckDir * FP;
      return;
    }
    if (u.blocked) {
      mem.stuckTicks++;
      if (mem.stuckTicks >= 3) {
        mem.stuckTicks = 0;
        mem.backoffUntil = 10;
        const leftA = (u.heading - 1024) & 4095;
        const rightA = (u.heading + 1024) & 4095;
        const lOk = isPointPassable(u.x + COS[leftA] * FP * 1.2, u.y + SIN[leftA] * FP * 1.2);
        const rOk = isPointPassable(u.x + COS[rightA] * FP * 1.2, u.y + SIN[rightA] * FP * 1.2);
        mem.stuckDir = lOk && !rOk ? -1 : rOk && !lOk ? 1 : ((mem.flip = !mem.flip) ? 1 : -1);
        order.throttle = -Math.round(FP * 0.75);
        order.steer = mem.stuckDir * FP;
        return;
      }
    } else if (mem.stuckTicks > 0) {
      mem.stuckTicks--;
    }
  }

  order.steer = clamp(Math.round((diff / turnRate) * FP), -FP, FP);
  if (Math.abs(diff) > 768) {
    order.throttle = 0;
  } else if (Math.abs(diff) > 380) {
    order.throttle = Math.round(FP * 0.45);
  } else {
    order.throttle = FP;
  }
}

function artilleryDodgeAngle(u, incoming) {
  if (!incoming || incoming.length === 0) return -1;
  let nearest = null, bestD = FP * 4.5;
  for (let i = 0; i < incoming.length; i++) {
    const inc = incoming[i];
    const d = dist(u.x, u.y, inc.x, inc.y);
    if (d < bestD) { bestD = d; nearest = inc; }
  }
  return nearest ? angleTo(nearest.x, nearest.y, u.x, u.y) : -1;
}

// Assign explicit objective targets across the squad so units dominate the 4-pt centre AND flanks
function assignSquadObjectives(o) {
  const assignments = new Map();
  const objs = o.objectives || [];
  if (objs.length === 0) return assignments;

  const centreOpensAt = (rules.objectives && rules.objectives.centreOpensAt) || 0;
  // Start marching main force to centre ~240 ticks before it unlocks so they arrive on tick 500
  const centrePivot = centreIdx >= 0 && o.tick >= Math.max(0, centreOpensAt - 240);

  const alive = o.units.filter(u => u.alive && !rules.units[u.kind].air);
  const mbts = alive.filter(u => u.kind === "mbt");
  const apcs = alive.filter(u => u.kind === "apc");
  const scouts = alive.filter(u => u.kind === "scout");
  const others = alive.filter(u => u.kind !== "mbt" && u.kind !== "apc" && u.kind !== "scout");

  const nearHeld = nearFlankIdx >= 0 && objs[nearFlankIdx].owner === side && objs[nearFlankIdx].state === "held";
  const farHeld = farFlankIdx >= 0 && objs[farFlankIdx].owner === side && objs[farFlankIdx].state === "held";
  const centreHeld = centreIdx >= 0 && objs[centreIdx].owner === side && objs[centreIdx].state === "held";

  // Helper: pick best unheld/contested objective for a unit
  function bestUnheldObj(u, allowCentre) {
    let best = -1, bestSc = -1e9;
    const tx = clamp(u.x >> 16, 0, W - 1), ty = clamp(u.y >> 16, 0, H - 1);
    const tidx = ty * W + tx;
    for (let i = 0; i < objs.length; i++) {
      if (i === centreIdx && !allowCentre && objs.length > 1) continue;
      const ob = objs[i];
      const dTiles = objFields[i] && objFields[i][tidx] < INF ? objFields[i][tidx] / 10 : dist(u.x, u.y, ob.x, ob.y) / FP;
      let sc = ob.weight * 140 - dTiles * 1.8;
      if (ob.owner === side && ob.state === "held") sc -= 280;
      else if (ob.state === "contested") sc += 140;
      else if (ob.owner !== null && ob.owner !== side) sc += 120;
      if (sc > bestSc) { bestSc = sc; best = i; }
    }
    return best;
  }

  // 1. Primary Anchor (APC #0): grabs near flank quickly pre-unlock, then anchors weight-4 centre for 2x (8 pts/tick!)
  if (apcs.length > 0) {
    if (centrePivot) {
      assignments.set(apcs[0].id, centreIdx);
    } else if (nearFlankIdx >= 0 && !nearHeld) {
      assignments.set(apcs[0].id, nearFlankIdx);
    } else if (centreIdx >= 0) {
      assignments.set(apcs[0].id, centreIdx);
    } else {
      assignments.set(apcs[0].id, bestUnheldObj(apcs[0], true));
    }
  }

  // 2. Second APC (APC #1): secures near flank then pressures far flank or reinforces contested centre
  if (apcs.length > 1) {
    if (nearFlankIdx >= 0 && !nearHeld) {
      assignments.set(apcs[1].id, nearFlankIdx);
    } else if (centrePivot && !centreHeld && objs[centreIdx].state === "contested") {
      assignments.set(apcs[1].id, centreIdx);
    } else if (farFlankIdx >= 0 && !farHeld) {
      assignments.set(apcs[1].id, farFlankIdx);
    } else if (centreIdx >= 0 && !centreHeld) {
      assignments.set(apcs[1].id, centreIdx);
    } else {
      assignments.set(apcs[1].id, nearFlankIdx >= 0 ? nearFlankIdx : bestUnheldObj(apcs[1], true));
    }
  }

  // 3. MBTs: escort and dominate weight-4 centre once pivot begins; early game contest near/far flanks
  for (let i = 0; i < mbts.length; i++) {
    const m = mbts[i];
    if (centrePivot && (!centreHeld || objs[centreIdx].state === "contested" || i === 0)) {
      assignments.set(m.id, centreIdx);
    } else {
      const targetObj = bestUnheldObj(m, centrePivot || centreIdx < 0);
      assignments.set(m.id, targetObj >= 0 ? targetObj : (centreIdx >= 0 ? centreIdx : 0));
    }
  }

  // 4. Scouts: fast early cap on near flank (if no APC2), then raid enemy flank to force split / 2x swing!
  for (let i = 0; i < scouts.length; i++) {
    const sc = scouts[i];
    if (i === 0 && nearFlankIdx >= 0 && !nearHeld && apcs.length < 2) {
      assignments.set(sc.id, nearFlankIdx);
    } else if (farFlankIdx >= 0 && !farHeld) {
      assignments.set(sc.id, farFlankIdx);
    } else {
      const t = bestUnheldObj(sc, centrePivot);
      assignments.set(sc.id, t >= 0 ? t : (centreIdx >= 0 ? centreIdx : 0));
    }
  }

  for (let i = 0; i < others.length; i++) {
    assignments.set(others[i].id, bestUnheldObj(others[i], centrePivot));
  }

  return assignments;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d || !d.roster || !d.costs) return undefined;
    const has = (k) => d.roster.includes(k);
    // 1x MBT (4) + 2x APC (6) + 1x Scout (2) = 12 pts!
    // 440 total ground HP (all 4 capture objectives!), TWO 2x-capture APCs,
    // 3 antiAir units (shreds enemy drones), plus MBT 45-dmg heavy cannon for enemy MBTs!
    let pick;
    if (has("mbt") && has("apc") && has("scout")) {
      pick = ["mbt", "apc", "apc", "scout"];
    } else if (has("mbt") && has("scout")) {
      pick = ["mbt", "mbt", "scout", "scout"];
    } else {
      return undefined;
    }
    const cost = pick.reduce((sum, k) => sum + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.length >= d.min && pick.length <= d.max ? pick : undefined;
  },

  hello(h) {
    rules = h.rules;
    map = h.map;
    side = h.side;
    W = map.width;
    H = map.height;
    N = W * H;

    passGrid = new Uint8Array(N);
    safeGrid = new Uint8Array(N);
    tileCost = new Uint8Array(N);
    const tSpeed = rules.terrainSpeed || {};

    for (let i = 0; i < N; i++) {
      const spd = tSpeed[map.terrain[i]] ?? 0;
      if (spd > 0) {
        passGrid[i] = 1;
        let c = Math.round((FP * 4) / spd);
        if (c < 2) c = 2;
        if (c > 12) c = 12;
        tileCost[i] = c;
      }
    }

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const idx = y * W + x;
        if (passGrid[idx] === 0) continue;
        const nearWall =
          (x > 0 && passGrid[idx - 1] === 0) ||
          (x + 1 < W && passGrid[idx + 1] === 0) ||
          (y > 0 && passGrid[idx - W] === 0) ||
          (y + 1 < H && passGrid[idx + W] === 0);
        if (nearWall) {
          tileCost[idx] = Math.min(16, tileCost[idx] + 4);
        } else {
          safeGrid[idx] = 1;
        }
      }
    }

    const sp0 = map.spawns[side];
    const sp1 = map.spawns[1 - side];
    ownSpawn = [sp0[0] * FP + (FP >> 1), sp0[1] * FP + (FP >> 1)];
    enemySpawn = [sp1[0] * FP + (FP >> 1), sp1[1] * FP + (FP >> 1)];
    mapCenter = [(W >> 1) * FP + (FP >> 1), (H >> 1) * FP + (FP >> 1)];

    const objs = h.objectives || [];
    objFields = [];
    objMeta = [];
    centreIdx = -1;
    nearFlankIdx = -1;
    farFlankIdx = -1;

    for (let i = 0; i < objs.length; i++) {
      const ob = objs[i];
      const dCenter = dist(ob.x, ob.y, mapCenter[0], mapCenter[1]);
      const isCentre = dCenter < FP * 10;
      const dOwn = dist(ob.x, ob.y, ownSpawn[0], ownSpawn[1]);
      const dEnemy = dist(ob.x, ob.y, enemySpawn[0], enemySpawn[1]);
      objMeta.push({ idx: i, x: ob.x, y: ob.y, radius: ob.radius, weight: ob.weight, isCentre, distOwn: dOwn, distEnemy: dEnemy });
      objFields.push(computeExactFlowField(ob.x >> 16, ob.y >> 16));
      if (isCentre) {
        centreIdx = i;
      } else {
        if (nearFlankIdx < 0 || dOwn < objMeta[nearFlankIdx].distOwn) nearFlankIdx = i;
        if (farFlankIdx < 0 || dOwn > objMeta[farFlankIdx].distOwn) farFlankIdx = i;
      }
    }
    if (nearFlankIdx === farFlankIdx) farFlankIdx = -1;

    spawnField = computeExactFlowField(sp0[0], sp0[1]);
    unitMem = new Map();
    lastContacts = new Map();
    lastSayTick = -100;
  },

  tick(o) {
    const units = o.units;
    const contacts = o.contacts || [];
    const incoming = o.incoming || [];
    const orders = [];

    for (let i = 0; i < contacts.length; i++) {
      const c = contacts[i];
      lastContacts.set(c.id, {
        id: c.id, kind: c.kind, x: c.x, y: c.y,
        heading: c.heading, speed: c.speed, hpFrac: c.hpFrac, tick: o.tick,
      });
    }

    // Coordinated focus-fire target among ground contacts
    let focusTargetId = -1, bestFocusVal = -1e9;
    const aliveArmed = [];
    for (let i = 0; i < units.length; i++) {
      if (units[i].alive && rules.units[units[i].kind].gun.mode === "direct") aliveArmed.push(units[i]);
    }
    for (let i = 0; i < contacts.length; i++) {
      const c = contacts[i];
      const cSpec = rules.units[c.kind];
      let inRange = 0, minD = Infinity;
      for (let j = 0; j < aliveArmed.length; j++) {
        const u = aliveArmed[j];
        const uSpec = rules.units[u.kind];
        if (cSpec && cSpec.air && uSpec.gun.antiAir === false) continue;
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < minD) minD = d;
        if (d <= uSpec.gun.maxRange) inRange++;
      }
      if (inRange === 0) continue;
      const wounded = (FP - c.hpFrac) / FP;
      let pri = inRange * 50 + wounded * 80 - (minD / FP) * 1.5;
      if (c.kind === "apc") pri += 45;
      else if (c.kind === "missile" || c.kind === "artillery") pri += 55;
      else if (c.kind === "scout") pri += 30;
      else if (c.kind === "mbt") pri += 25;
      if (pri > bestFocusVal) { bestFocusVal = pri; focusTargetId = c.id; }
    }

    const objAssign = assignSquadObjectives(o);

    for (let ui = 0; ui < units.length; ui++) {
      const u = units[ui];
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };

      let mem = unitMem.get(u.id);
      if (!mem) {
        mem = { stuckTicks: 0, backoffUntil: 0, stuckDir: 1, flip: false, resupplying: false };
        unitMem.set(u.id, mem);
      }

      // 1. Target selection
      let bestTarget = null, bestLead = null, bestDist = Infinity, bestScore = -1e9, hasShot = false;
      const canHitAir = spec.gun && spec.gun.antiAir !== false;

      if (spec.gun && spec.gun.mode === "direct") {
        const effRange = spec.gun.maxRange * (rules.heightAdvantage ? 1.12 : 1.0);
        for (let ci = 0; ci < contacts.length; ci++) {
          const c = contacts[ci];
          const cSpec = rules.units[c.kind];
          if (cSpec && cSpec.air && !canHitAir) continue;
          const d = dist(u.x, u.y, c.x, c.y);
          if (d > effRange * 1.3) continue;

          const lead = computeLead(u, c, spec.gun.shellSpeed);
          const clear = d <= effRange &&
            hasClearShot(u.x, u.y, lead[0], lead[1], spec.eyeHeight || 5, !!(cSpec && cSpec.air)) &&
            !blocksFriendly(u, lead[0], lead[1], units);

          const armor = expectedArmor(u, c);
          const estDmg = Math.max(1, spec.gun.damage - armor) * (cSpec && cSpec.air ? 2 : 1);
          const wounded = (FP - c.hpFrac) / FP;
          let sc = (clear ? 500 : 0) + estDmg * 6 + wounded * 110 - (d / FP) * 2.5;
          if (c.id === focusTargetId) sc += 90;
          if (cSpec && cSpec.air && canHitAir) sc += 120;
          if (c.kind === "apc") sc += 50;

          if (sc > bestScore) {
            bestScore = sc; bestTarget = c; bestLead = lead; bestDist = d; hasShot = clear;
          }
        }
      }

      // 2. Aiming & Firing
      let haltingForShot = false;
      if (bestTarget && spec.gun && spec.gun.mode === "direct") {
        const aimPt = hasShot ? bestLead : [bestTarget.x, bestTarget.y];
        order.aimAt = [Math.round(aimPt[0]), Math.round(aimPt[1])];

        const aimAng = angleTo(u.x, u.y, aimPt[0], aimPt[1]);
        const turretErr = Math.abs(angDiff(u.turret, aimAng));
        const tol = Math.max(8, Math.floor(spec.gun.aimTolerance || 12));

        const uTx = clamp(u.x >> 16, 0, W - 1), uTy = clamp(u.y >> 16, 0, H - 1);
        const tTx = clamp(aimPt[0] >> 16, 0, W - 1), tTy = clamp(aimPt[1] >> 16, 0, H - 1);
        let maxR = spec.gun.maxRange;
        if (rules.heightAdvantage && (map.heights[uTy * W + uTx] - map.heights[tTy * W + tTx]) >= rules.heightAdvantage.minDelta) {
          maxR = Math.floor((maxR * rules.heightAdvantage.rangeBonus) / FP);
        }

        const inRange = bestDist <= maxR;
        if (hasShot && inRange && u.ammo !== 0 && u.reload <= 5 && u.kind === "mbt" && spec.gun.moveDispersion > 0 && bestDist > FP * 7) {
          haltingForShot = true;
        }
        const speedOk = u.kind !== "mbt" || !spec.gun.moveDispersion || Math.abs(u.speed) < (spec.maxSpeed * 0.5) || bestDist < FP * 11;
        if (hasShot && inRange && u.reload === 0 && u.ammo !== 0 && turretErr <= tol && speedOk) {
          order.fire = true;
        }
      } else if (spec.gun && spec.gun.mode === "direct") {
        let watchPt = enemySpawn, minSeen = Infinity;
        for (const lc of lastContacts.values()) {
          if (o.tick - lc.tick > 260) continue;
          const d = dist(u.x, u.y, lc.x, lc.y);
          if (d < minSeen) { minSeen = d; watchPt = [lc.x, lc.y]; }
        }
        order.aimAt = [Math.round(watchPt[0]), Math.round(watchPt[1])];
      }

      // 3. Movement
      if (o.canMove) {
        const dodgeAng = artilleryDodgeAngle(u, incoming);
        if (dodgeAng >= 0) {
          driveToward(order, u, spec, dodgeAng, units, mem);
        } else {
          if (spec.ammo && spec.ammo > 0) {
            if (u.ammo === 0) mem.resupplying = true;
            else if (mem.resupplying && u.ammo >= 6) mem.resupplying = false;
          }

          const objIdx = objAssign.has(u.id) ? objAssign.get(u.id) : -1;
          const obj = objIdx >= 0 ? o.objectives[objIdx] : null;
          const meta = objIdx >= 0 ? objMeta[objIdx] : null;
          const dObj = meta ? dist(u.x, u.y, meta.x, meta.y) : Infinity;
          const insideObj = meta ? dObj <= meta.radius * 0.72 : false;

          if (mem.resupplying) {
            const dSpawn = dist(u.x, u.y, ownSpawn[0], ownSpawn[1]);
            const resRad = (rules.resupply && rules.resupply.radius) || (FP * 2.5);
            if (dSpawn <= resRad * 0.75) { order.throttle = 0; order.steer = 0; }
            else driveToward(order, u, spec, flowHeading(spawnField, u.x, u.y), units, mem);
          } else if (haltingForShot) {
            const faceDiff = angDiff(u.heading, angleTo(u.x, u.y, bestTarget.x, bestTarget.y));
            order.throttle = 0;
            order.steer = Math.abs(faceDiff) > 100
              ? clamp(Math.round((faceDiff / (spec.turnRate || 34)) * FP), -FP, FP)
              : 0;
          } else if (insideObj && obj && (obj.owner === side || obj.state === "contested" || (objIdx === centreIdx && o.tick >= 420))) {
            // Hold position inside objective and angle frontal armor toward strongest threat!
            const threat = bestTarget ? [bestTarget.x, bestTarget.y] : enemySpawn;
            const faceDiff = angDiff(u.heading, angleTo(u.x, u.y, threat[0], threat[1]));
            order.throttle = 0;
            order.steer = Math.abs(faceDiff) > 90
              ? clamp(Math.round((faceDiff / (spec.turnRate || 34)) * FP), -FP, FP)
              : 0;
          } else if (objIdx >= 0) {
            // Drive directly to objective along precomputed corner-safe Dijkstra flow field!
            const want = dObj < FP * 3.5 && isPointPassable(meta.x, meta.y)
              ? angleTo(u.x, u.y, meta.x, meta.y)
              : flowHeading(objFields[objIdx], u.x, u.y);
            driveToward(order, u, spec, want, units, mem);
          } else if (bestTarget) {
            driveToward(order, u, spec, angleTo(u.x, u.y, bestTarget.x, bestTarget.y), units, mem);
          }
        }
      }

      orders.push(order);
    }

    const res = { units: orders };
    if (o.tick === 40 && o.tick - lastSayTick >= 20) {
      res.say = "Bastion-Helix v2: APC 2x capture anchor + MBT centre push";
      lastSayTick = o.tick;
    }
    return res;
  },
};
