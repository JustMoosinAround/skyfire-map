// Panorama engine against the real 1 km terrain. Run: node public_site/tests/pano.test.mjs
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const require = createRequire(import.meta.url);
const P = require("../site/panorama.js");
const meta = JSON.parse(readFileSync(new URL("../site/assets/terrain.json", import.meta.url)));
const buf = readFileSync(new URL("../site/assets/terrain.bin", import.meta.url));
const grid = new P.Grid(meta, new Int16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2));
const PEAKS = [["Denali", 63.0692, -151.007, 6190], ["Foraker", 62.9604, -151.3986, 5304], ["Mount Spurr", 61.2992, -152.2514, 3374],
  ["Pioneer Peak", 61.4544, -148.8689, 1950], ["Flattop Mountain", 61.0886, -149.6703, 1070], ["Mount Marathon", 60.1336, -149.4783, 1405]];
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("ok  ", name); } catch (e) { failed++; console.log("FAIL", name, "\n    ", e.message); } }

const ANC = [61.2181, -149.9003];
const t0 = Date.now();
const eye = grid.at(...ANC) + 2;
const sky = P.skyline(grid, ANC[0], ANC[1], eye);
console.log("     skyline from Anchorage in", Date.now() - t0, "ms; eye", Math.round(eye), "m");

test("terrain lookup: Denali's summit area is the highest point", () => {
  assert.ok(grid.at(63.0692, -151.007) > 5000);
  assert.equal(grid.at(70, -150), null);
});
test("the Chugach rise steeply east of Anchorage; Cook Inlet to the west is open", () => {
  const east = P.rayAt(sky, 95).max, west = P.rayAt(sky, 270).max;
  assert.ok(east > 2, `east ${east}`);
  assert.ok(west < 0.8, `west ${west}`);
});
test("from Anchorage you see Denali and Foraker; Mount Marathon (Seward) is hidden", () => {
  const vis = P.visiblePeaks(grid, sky, PEAKS).map((p) => p.name);
  for (const n of ["Denali", "Foraker", "Mount Spurr"]) assert.ok(vis.includes(n), `${n} in ${vis}`);
  assert.ok(!vis.includes("Mount Marathon"), vis.join(","));
  const den = P.visiblePeaks(grid, sky, PEAKS).find((p) => p.name === "Denali");
  assert.ok(den.km > 200 && den.km < 230 && den.az > 335 && den.az < 350, JSON.stringify(den));
});
test("every azimuth has crests, nearest first", () => {
  assert.equal(sky.rays.length, 720);
  const r = P.rayAt(sky, 95);
  assert.ok(r.crests.length >= 1);
  for (let i = 1; i < r.crests.length; i++) assert.ok(r.crests[i].km > r.crests[i - 1].km);
});
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
