// The offline worker, run against a fake cache store. Run: node public_site/tests/sw.test.mjs
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";
const SITE = fileURLToPath(new URL("../site", import.meta.url));
const SOURCE = readFileSync(join(SITE, "sw.js"), "utf8");

let passed = 0, failed = 0;
async function test(name, fn) { try { await fn(); passed++; console.log("ok  ", name); } catch (e) { failed++; console.log("FAIL", name, "\n    ", e.message); } }

/** Load sw.js as a browser would, with these caches already on the device. */
function worker(names) {
  const store = new Set(names), on = {};
  const caches = { keys: async () => [...store], delete: async (k) => store.delete(k), open: async (k) => { store.add(k); return { addAll: async () => {} }; } };
  const self = { addEventListener: (type, fn) => { on[type] = fn; }, clients: { claim: async () => {} }, skipWaiting: async () => {} };
  const out = new Function("self", "caches", `${SOURCE}\nreturn { VERSION, SHELL, SHELL_CACHE, DATA_CACHE };`)(self, caches);
  const fire = async (type) => { let done; on[type]({ waitUntil: (p) => { done = p; } }); await done; };
  return { ...out, store, fire };
}

await test("an update clears SkyFire's old copies and leaves other apps' alone", async () => {
  // justmoosinaround.github.io also serves Wild Ice, and every page there shares one cache store.
  const others = ["wildice-shell-v58", "some-other-app"];
  const w = worker(["skyfire-v3-shell", "skyfire-v3-data", ...others]);
  await w.fire("install");
  w.store.add(w.DATA_CACHE);
  await w.fire("activate");
  assert.deepEqual([...w.store].sort(), [w.SHELL_CACHE, w.DATA_CACHE, ...others].sort());
});

await test("every file kept for offline use exists", () => {
  for (const f of worker([]).SHELL) assert.ok(existsSync(join(SITE, f)), f);
});

await test("the page and the worker carry the same version", () => {
  const v = worker([]).VERSION.replace("skyfire-v", ""), html = readFileSync(join(SITE, "index.html"), "utf8");
  const used = [...html.matchAll(/\?v=(\d+)/g)].map((m) => m[1]);
  assert.ok(used.length > 5);
  assert.deepEqual([...new Set(used)], [v]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
