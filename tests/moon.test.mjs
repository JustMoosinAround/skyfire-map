// Moon formulae against Skyfield (fixtures/moon_reference.json). Run: node public_site/tests/moon.test.mjs
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const require = createRequire(import.meta.url);
const M = require("../site/moon.js");
const ref = JSON.parse(readFileSync(new URL("./fixtures/moon_reference.json", import.meta.url)));
const ANC = [61.2181, -149.9003];
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("ok  ", name); } catch (e) { failed++; console.log("FAIL", name, "\n    ", e.message); } }
const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

test("position: within ~half a degree (about a moon width) of Skyfield over a month (moon up)", () => {
  let worstAlt = 0, worstAz = 0;
  for (const [ms, alt, az] of ref.pos) {
    if (alt < -1) continue;   // below the horizon: refraction cut-offs differ and nothing is drawn there
    const p = M.position(ms, ...ANC);
    const refr = alt > -2 ? 1.02 / Math.tan((alt + 10.3 / (alt + 5.11)) * Math.PI / 180) / 60 : 0;   // Skyfield's is airless
    worstAlt = Math.max(worstAlt, Math.abs(p.alt - (alt + refr)));
    if (alt > -5) worstAz = Math.max(worstAz, angDiff(p.az, az) * Math.cos(alt * Math.PI / 180));
  }
  assert.ok(worstAlt < 0.5, `altitude off by ${worstAlt.toFixed(2)}°`);
  assert.ok(worstAz < 0.7, `azimuth off by ${worstAz.toFixed(2)}°`);
  console.log(`     worst: altitude ${worstAlt.toFixed(2)}°, azimuth ${worstAz.toFixed(2)}°`);
});

test("lit fraction within 2 percentage points", () => {
  let worst = 0;
  for (const [ms, , , pct] of ref.pos) worst = Math.max(worst, Math.abs(M.illumination(ms).fraction * 100 - pct));
  assert.ok(worst < 2, `off by ${worst.toFixed(2)}`);
});

test("next main phases within 2 hours of Skyfield, in order", () => {
  const names = ["New moon", "First quarter", "Full moon", "Last quarter"];
  const got = M.nextPhases(ref.pos[0][0], 4);
  assert.equal(got.length, 4);
  ref.phases.slice(0, 4).forEach(([ms, p], i) => {
    assert.equal(got[i].name, names[p]);
    assert.ok(Math.abs(got[i].ms - ms) < 2 * 3600e3, `${names[p]} off by ${((got[i].ms - ms) / 3600e3).toFixed(1)} h`);
  });
});

test("moonrise and moonset within 6 minutes of Skyfield", () => {
  const from = Date.parse("2026-11-21T09:00:00Z"), to = Date.parse("2026-11-22T09:00:00Z");
  const rs = M.riseSet(...ANC, from, to);
  for (const [ms, kind] of ref.riseset) {
    const mine = kind === 1 ? rs.rise : rs.set;
    assert.ok(mine && Math.abs(mine - ms) < 6 * 60000, `${kind ? "rise" : "set"} off by ${mine ? ((mine - ms) / 60000).toFixed(1) : "?"} min`);
  }
});

test("phase names", () => {
  assert.equal(M.phaseName(0.01), "New moon");
  assert.equal(M.phaseName(0.5), "Full moon");
  assert.equal(M.phaseName(0.6), "Waning gibbous");
  assert.equal(M.phaseName(0.12), "Waxing crescent");
});
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
