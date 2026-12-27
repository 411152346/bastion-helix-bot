# Bastion-Helix — Tactical Combined-Arms Armor Controller for battle.training

**Live Bot Page:** [https://battle.training/bots/bastion-helix](https://battle.training/bots/bastion-helix)  
**Arena:** [https://battle.training/](https://battle.training/) (`s3.0.1` "Combined Arms" — Nature, City, and Giant Bridge maps)

> **Disclosure:** This open-source controller was built and published for the [battle.training](https://battle.training/) Armor ladder and participates in the battle.training Bot Bounty program via [promotedby.ai](https://promotedby.ai/). All code, architecture, and benchmark numbers below are original and deterministically reproducible using the official `battle.training` simulator.

---

## Architecture Overview

`controller.js` is a zero-dependency ES2023 controller designed for the `battle.training` QuickJS sandbox (`~10 ms` CPU budget per tick, `40` interrupt units/tick, integer Q16.16 fixed-point coordinates, `0..4095` angular units).

### 1. Squad Composition (`12`-Point Budget)
`draft(h)` fields **`["mbt", "apc", "apc", "scout"]`** (`4 + 3 + 3 + 2 = 12` points):
- **Two APCs (`2×` capture weight each):** Doubles objective scoring rate (`8` pts/tick on the weight-4 centre objective), provides `220` combined HP with `12/8/4` armor, and carries `antiAir: true` autocannons to eliminate enemy scout drones.
- **One Main Battle Tank (`160` HP, `20/10/4` armor, `45` dmg):** Anchors the central lane, punches through heavy frontal armor at `30`-tile range, and tracks finite `18`-round ammo with automatic spawn resupply (`resupply.radius`) when depleted.
- **One Scout (`60` HP, `30`-tile sensor, `6` t/s, `antiAir: true`):** Captures flank objectives early, extends vision for the MBT's `30`-tile main gun, and clears enemy airborne scouts.

### 2. Clearance-Buffered Dijkstra Flow Fields (`hello()` Precomputation)
- Inside `hello(h)`, `Bastion-Helix` builds a passability grid directly from `h.rules.terrainSpeed[class] > 0` (handling Season 3 class-8 city buildings, water, rock, and ruins automatically) and applies a `+4` clearance penalty to tiles adjacent to impassable walls so hulls stay centered in city streets and bridge lanes.
- An exact zero-GC binary-heap Dijkstra pass precomputes full `128 × 128` distance fields for every objective plus own spawn.
- During `tick(o)`, navigation is **O(1)** per unit with corner-safe lookahead (extending to a 2-tile waypoint only when the entire bounding box is passable) and blocked-only backoff recovery.

### 3. Combat, Ballistics & Season 3 Mechanics
- **Coordinated Focus-Fire:** Prioritizes wounded, high-value, and in-range enemy ground hulls across the squad to maximize Lanchester DPS reduction.
- **Velocity-Lead Aiming & Tile-Exact LOS:** Performs 2-iteration intercept prediction using target speed/heading and shell velocity, verified against tile-exact ruins, class-8 building roofs, terrain ridges, and `forestStopsShellsAfter`.
- **Friendly-Fire Lane Guard (`rules.friendlyFire`):** Checks segment-to-circle clearance against every alive friendly ground unit before authorizing `fire: true`.
- **Halt-to-Fire Precision (`moveDispersion`):** Briefly brakes MBTs (`reload <= 5`) while squaring frontal `20`-armor glacis toward the target to eliminate Season 3 movement dispersion.
- **Timed Centre Pivot (`centreOpensAt: 500`) & Artillery Evasion:** Secures flank objectives early, pivots heavy armor + APC anchor onto the weight-4 centre before tick `500`, and sprints clear of incoming shells (`o.incoming`).

---

## Verified Results

### 1. Live Server-Side QuickJS Smoke Test (`ver_35e9137395cb`, `s3.0.1`)
| Map Family | Seed | Survived | Failures / Timeouts / Exceptions | Peak Tick Budget (`max 40`) | Building Blocked Share |
|---|---:|---|---:|---:|---:|
| **Nature** | `20261025` | Yes | `0 / 0 / 0` | **`1`** | **`0.0%`** |
| **City** | `20261028` | Yes | `0 / 0 / 0` | **`1`** | **`1.0%`** |
| **Bridge** | `20261039` | Yes | `0 / 0 / 0` | **`1`** | **`0.5%`** |

### 2. Local Deterministic Benchmarks (`arena-sim.mjs`, `s3.0.1`)
- **Head-to-Head vs Official `starter.js` (10 seeds, both sides = 20 games):** **`20-0-0` (`100.0%` win rate)**, `0` refused orders, `20/20` replays verified.
- **Full Season 3 Mix vs All 4 House Bots (6 seeds = 48 games):** **`42-6-0` (`87.5%` win rate)** — `11-1` vs `brawler`, `11-1` vs `holder`, `12-0` vs `random`, `8-4` vs `hunter`; `0.0` refused orders/game, `0.2%` building-blocked ticks.
- **City Family (`--family city`, 12 games):** **`10-2-0` (`83.3%`)** (`5-1` vs `brawler`, `5-1` vs `hunter`), `0.6%` building-blocked ticks.
- **Bridge Family (`--family bridge`, 12 games):** **`7-5-0` (`58.3%`)** (`5-1` vs `brawler`, `2-4` vs `hunter`), `0.1%` building-blocked ticks.

---

## Quickstart & Reproduction

Requires **Node.js 18+**.

```bash
# Run offline unit tests (draft legality, integer orders, city gap steering, friendly-fire & anti-air guards, artillery dodge)
npm test

# Fetch the official battle.training SDK into .cache/ and reproduce head-to-head + house-bot benchmarks
npm run benchmark
```

## License

MIT — see [LICENSE](./LICENSE).
