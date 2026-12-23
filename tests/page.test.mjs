// Page tests for the public sky map. Run: node public_site/tests/page.test.mjs
// Serves public_site/site from a fake origin with tests/fixtures/data mounted
// as data/; OpenStreetMap tile requests are aborted (no network in tests).
import { createRequire } from "node:module";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const HERE = dirname(fileURLToPath(import.meta.url));
const SITE = join(HERE, "..", "site");
const FIXTURES = join(HERE, "fixtures", "data");
const SHOTS = process.env.SHOT_DIR || join(HERE, "shots");
const ORIGIN = "http://skymap.test";
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };
const SPOT = "Hatcher Pass <North> & Gap";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".webmanifest": "application/manifest+json",
  ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };

const fixture = (name) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const INDEX = fixture("index.json");

/** A fresh index (updated an hour ago) unless the test supplies its own. */
function freshIndex() {
  return { ...INDEX, updated: new Date(Date.now() - 3600e3).toISOString() };
}

// A fake Open-Meteo: cover(lat, lon, layer, model) -> %, for every hour of the requested days.
const CLEAR = () => 0;
const FLAT = () => 0;
function meteoRoute(cover, status = 200, elevation = FLAT, log = null) {
  return async (route) => {
    const now = typeof status === "function" ? await status() : status;   // a function can change its mind, or wait
    if (now !== 200) return route.fulfill({ status: now, body: "error" });
    const url = new URL(route.request().url()), q = url.searchParams;
    const lats = q.get("latitude").split(",").map(Number), lons = q.get("longitude").split(",").map(Number);
    if (log) lats.forEach((lat, i) => log.push(url.pathname.split("/").pop() + " " + lat + "," + lons[i]));
    if (url.pathname === "/v1/elevation") {
      return route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ elevation: lats.map((lat, i) => elevation(lat, lons[i])) }) });
    }
    const start = Date.parse(q.get("start_date") + "T00:00:00Z"), end = Date.parse(q.get("end_date") + "T23:00:00Z");
    const time = [];
    for (let t = start; t <= end; t += 3600e3) time.push(new Date(t).toISOString().slice(0, 16));
    const models = q.get("models").split(",");
    const entries = lats.map((lat, i) => {
      const hourly = { time };
      for (const m of models) for (const l of ["low", "mid", "high"]) hourly[`cloud_cover_${l}_${m}`] = time.map(() => cover(lat, lons[i], l, m));
      if ((q.get("hourly") || "").includes("precipitation")) {
        for (const m of models) hourly[`precipitation_${m}`] = time.map((t) => cover(lat, lons[i], "rain", m, t));
      }
      return { latitude: lat, longitude: lons[i], hourly };
    });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(entries.length === 1 ? entries[0] : entries) });
  };
}

const PRO_API = "https://pro.test";
const PRO_KEY = "sf_0123456789abcdef0123456789abcdef_AAAAAAAAAAAAAAAAAAAAAA";
function proIndex(extra = {}) {
  return { ...freshIndex(), pro: { enabled: true, api: PRO_API, price_month: "$4.99", price_year: "$29", trial_days: 7, tiles_url: "", ...extra } };
}
/** The app's own terrain (assets/terrain.bin) rebuilt from the test's elevation(lat, lon). */
function terrainBin(elevation) {
  const m = JSON.parse(readFileSync(join(SITE, "assets", "terrain.json"), "utf8")), data = new Int16Array(m.rows * m.cols);
  for (let r = 0; r < m.rows; r++) for (let c = 0; c < m.cols; c++) {
    data[r * m.cols + c] = elevation(m.lat0 + (m.lat1 - m.lat0) * r / (m.rows - 1), m.lon0 + (m.lon1 - m.lon0) * c / (m.cols - 1));
  }
  return Buffer.from(data.buffer);
}
/** `files`: test copies of files under data/, by name. `meteoLog`: collects every point asked of Open-Meteo.
 * `elevation`: a made-up ground, used for the app's own terrain too (the real one when left out). */
async function serve(page, { index = freshIndex(), indexStatus = 200, meteo = CLEAR, meteoStatus = 200, elevation = null, proStatus = "active", proLog = null,
  files = {}, meteoLog = null } = {}) {
  await page.route(/tile\.openstreetmap\.org/, (r) => r.abort());
  await page.route(/gibs\.earthdata\.nasa\.gov/, (r) => r.abort());
  await page.route(/basemap\.nationalmap\.gov/, (r) => r.abort());
  await page.route(/ibasemaps-api\.arcgis\.com/, (r) => r.abort());
  const meteoFake = meteoRoute(meteo, meteoStatus, elevation || FLAT, meteoLog);
  await page.route(/api\.open-meteo\.com/, meteoFake);
  await page.route(`${PRO_API}/**`, async (route) => {
    const req = route.request(), url = new URL(req.url()), auth = req.headers()["authorization"] || "";
    if (proLog) proLog.push(req.method() + " " + url.pathname + (auth ? " auth" : ""));
    const send = (status, body) => route.fulfill({ status, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(body) });
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST" } });
    const okKey = auth === "Bearer " + PRO_KEY;
    const st = { status: proStatus, active: ["active", "trialing"].includes(proStatus), period_end: 1800000000, email: "ph…@example.com", plan: "year" };
    if (url.pathname === "/status") return okKey ? send(200, st) : send(401, { error: "That license key isn't valid." });
    if (url.pathname === "/forecast" || url.pathname === "/elevation") {
      if (!okKey) return send(401, { error: "That license key isn't valid." });
      const real = "https://api.open-meteo.com/v1" + url.pathname + url.search;
      return meteoFake({ request: () => ({ url: () => real }), fulfill: (r) => route.fulfill({ ...r, headers: { "Access-Control-Allow-Origin": "*" } }) });
    }
    if (url.pathname === "/activate") return send(200, { key: PRO_KEY, ...st, status: "trialing", active: true });
    if (url.pathname === "/restore") {
      const b = JSON.parse(req.postData() || "{}");
      return b.key === PRO_KEY && b.email === "photo@example.com" ? send(200, { key: PRO_KEY, ...st }) : send(401, { error: "That email and license key don't match a SkyFire Pro purchase." });
    }
    if (url.pathname === "/checkout") return send(200, { url: `${ORIGIN}/pro.html?session=cs_test_1` });
    return send(404, { error: "Not found" });
  });
  await page.route(/services\.swpc\.noaa\.gov/, (route) => {
    const path = new URL(route.request().url()).pathname, t = (min) => new Date(Date.now() - min * 60000).toISOString().slice(0, 19);
    const body = {
      "/json/planetary_k_index_1m.json": [{ time_tag: t(10), estimated_kp: 2.33 }, { time_tag: t(2), estimated_kp: 4.33 }],
      "/products/noaa-planetary-k-index-forecast.json": [0, 3, 6, 9, 12].map((h) => ({ time_tag: t(-h * 60), kp: 3 + h / 10, observed: "predicted" })),
      "/products/summary/solar-wind-mag-field.json": { Bt: "9", Bz: "-7", TimeStamp: t(1).replace("T", " ") },
      "/products/summary/solar-wind-speed.json": { WindSpeed: "540", TimeStamp: t(1).replace("T", " ") },
    }[path];
    return body ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }) : route.fulfill({ status: 404, body: "" });
  });
  await page.route(`${ORIGIN}/**`, async (route) => {
    let path = new URL(route.request().url()).pathname;
    if (path.endsWith("/")) path += "index.html";
    if (path === "/data/index.json") {
      if (indexStatus !== 200) return route.fulfill({ status: indexStatus, body: "error" });
      return route.fulfill({ status: 200, contentType: TYPES[".json"], body: JSON.stringify(index) });
    }
    const own = files[path.replace(/^\/data\//, "")];
    if (own) return route.fulfill({ status: 200, contentType: TYPES[".json"], body: JSON.stringify(own) });
    if (elevation && path === "/assets/terrain.bin") return route.fulfill({ status: 200, body: terrainBin(elevation) });
    const file = path.startsWith("/data/")
      ? join(FIXTURES, normalize(path.slice(6)))
      : join(SITE, normalize(path.slice(1)));
    if (!existsSync(file)) return route.fulfill({ status: 404, body: "not found" });
    return route.fulfill({ status: 200, contentType: TYPES[extname(file)] || "application/octet-stream",
      body: readFileSync(file) });
  });
}

let browser;
async function open(viewport, opts = {}) {
  const context = await browser.newContext({ viewport, ...(opts.context || {}) });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e));
  if (opts.init) await page.addInitScript(opts.init);
  else if (!opts.imperial) await page.addInitScript(() => { try { localStorage.setItem("skymap.units", "metric"); } catch (e) {} });
  if (opts.fixedTime) await page.clock.setFixedTime(opts.fixedTime);
  await serve(page, opts);
  await page.goto(`${ORIGIN}/`);
  return { page, context, errors };
}

const waitDots = (page) => page.waitForSelector("#map[data-dots]", { timeout: 5000 });
const activeTab = (page) => page.locator('#tabs [role="radio"][aria-checked="true"] .fc-name').textContent();
const mapNames = (page) => page.locator("#tabs .fc-name").allTextContents();
/** Open the Layers sheet, act in it, close it again (as a viewer does). */
async function inLayers(page, act) {
  if (await page.locator("#layer-sheet").isHidden()) await page.locator("#btn-layers").click();
  await act(page.locator("#layer-sheet"));
  await page.locator("#layer-close").click();
}
const pickMap = (page, name) => inLayers(page, (sheet) => sheet.getByRole("radio", { name }).click());
/** Tap the map at a place, and wait for its popup. */
async function tapMap(page, lat, lon) {
  const pt = await page.evaluate((q) => { window.skyMap.setView(q, window.skyMap.getZoom(), { animate: false }); return window.skyMap.latLngToContainerPoint(q); }, [lat, lon]);
  const box = await page.locator("#map").boundingBox();
  await page.mouse.click(box.x + pt.x, box.y + pt.y);
  await page.locator(".leaflet-popup-content").waitFor({ timeout: 3000 });
}
const toggleOverlay = (page, id) => inLayers(page, (sheet) => sheet.locator("#" + id).click());

/** Drag the panorama round until it faces away from the sun. */
async function turnFromSun(page) {
  const cv = page.locator("#pano");
  await cv.scrollIntoViewIfNeeded();
  const box = await cv.boundingBox(), y = box.y + box.height / 2;
  const off = async () => {
    const az = +/^(\d+)°/.exec(await page.locator("#pano-caption").textContent())[1];
    const sun = +(await page.locator("#map").getAttribute("data-sun")).split("@")[0];
    return Math.abs(((az - sun + 540) % 360) - 180);
  };
  for (let k = 0; k < 30 && (await off()) < 150; k++) {
    await page.mouse.move(box.x + box.width * 0.9, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.1, y, { steps: 3 });
    await page.mouse.up();
  }
  assert.ok(await off() >= 150, "turned round");
}

/** The fixture index with a Sunrise map too: the sunset file, moved to the next morning. */
const SUNRISE = "2026-11-04T18:05:00Z";
function withSunrise(over = {}) {
  const index = { ...freshIndex(), ...over }, set = index.tabs.find((t) => t.id === "sunset");
  return { ...index, tabs: [...index.tabs, { ...set, id: "sunrise", label: "Sunrise", when: SUNRISE, file: "sunrise.json" }] };
}
const SUNRISE_FILES = { "sunrise.json": { ...fixture("sunset.json"), when: SUNRISE } };
/** An index with sunrise, sunset (sooner first), aurora and Denali maps, as one run would publish it. */
function threeMaps({ updated, sunrise, sunset }) {
  const by = Object.fromEntries(INDEX.tabs.map((t) => [t.id, t]));
  const plus = (iso, h) => new Date(Date.parse(iso) + h * 3600e3).toISOString().replace(".000", "");
  const sky = [["sunrise", "Sunrise", sunrise], ["sunset", "Sunset", sunset]].map(([id, label, when]) =>
    ({ ...by.sunset, id, label, when, until: plus(when, 1), file: `${id}.json` })).sort((a, b) => a.when.localeCompare(b.when));
  return { ...INDEX, updated, tabs: [...sky, { ...by.aurora, when: plus(updated, 12), until: plus(updated, 18) },
    { ...by.denali, when: updated, until: plus(updated, 40) }] };
}
/** The map files of the same run. */
function filesFor(index) {
  const out = {};
  for (const t of index.tabs) {
    const f = fixture(t.id === "sunrise" ? "sunset.json" : `${t.id}.json`);
    out[t.file] = { ...f, when: t.when, updated: index.updated };
    if (f.hours) out[t.file].hours = f.hours.map((_, i) => new Date(Date.parse(t.when) + i * 3600e3).toISOString().replace(".000", ""));
  }
  return out;
}
/** Leave the app (another app in front), and come back to it at `back`. */
async function away(page, back) {
  const show = (hidden) => page.evaluate((h) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await show(true);
  await page.clock.setFixedTime(back);
  await show(false);
}
/** Drag the pin somewhere (as Leaflet reports a finished drag). */
const movePinTo = (page, lat, lon) => page.evaluate(([la, lo]) => {
  let p = null;
  window.skyMap.eachLayer((l) => { if (l.options && l.options.pane === "pin") p = l; });
  p.fire("dragstart"); p.setLatLng([la, lo]); p.fire("drag"); p.fire("dragend");
}, [lat, lon]);

/** The fixture dot drawn on top: highest q, last in file order among ties. */
function topDot(file) {
  const spot = INDEX.spots[0];
  const dots = fixture(file).dots.filter((d) => d[2] !== "blocked"
    && Math.hypot(d[0] - spot.lat, d[1] - spot.lon) > 0.4);
  return dots.reduce((best, d) => (d[4] >= best[4] ? d : best));
}

const cases = {
  async "renders tabs and dots"(vp) {
    const { page, errors } = await open(vp);
    await waitDots(page);
    const labels = await mapNames(page);
    assert.deepEqual(labels, ["Sunset", "Aurora", "Denali View"]);
    assert.equal(await activeTab(page), "Sunset");
    const when = await page.locator("#when").textContent();
    assert.match(when, / AK$/);
    assert.match(when, /^Sunset Tue Nov 3, 4:51 PM/);
    assert.equal(await page.locator("#stale").isVisible(), false);
    assert.equal(await page.locator("#map").getAttribute("data-dots"), String(fixture("sunset.json").dots.length));
    assert.equal(await page.locator(".site-credits").textContent(), INDEX.credits);
    assert.match(await page.locator(".leaflet-control-attribution").textContent(), /© OpenStreetMap contributors/);
    assert.deepEqual(errors, []);
  },

  async "layers sheet: forecasts and overlays on one map"(vp) {
    const { page, errors } = await open(vp);
    await waitDots(page);
    assert.equal(await page.locator("#layer-sheet").isVisible(), false);
    assert.equal(await page.locator("#layers-label").textContent(), "Sunset");
    await page.locator("#btn-layers").click();
    assert.equal(await page.locator("#btn-layers").getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator("#ov-sun").isChecked(), true);
    assert.equal(await page.locator("#ov-shade").isChecked(), true);
    await page.locator("#layer-sheet").getByRole("radio", { name: "Aurora" }).click();
    await page.waitForSelector('#map[data-tab="aurora"][data-dots]');
    assert.equal(await page.locator("#layers-label").textContent(), "Aurora");
    assert.equal(await page.locator("#ov-lights").isChecked(), true, "night lights on by default at night");
    assert.equal(await page.locator("#layer-sheet").isVisible(), true, "the sheet stays open while choosing");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#layer-sheet").isVisible(), false);
    // hillshade off, remembered
    await toggleOverlay(page, "ov-shade");
    assert.equal(await page.locator(".leaflet-shade-pane img").count(), 0);
    await page.reload();
    await waitDots(page);
    assert.equal(await page.locator(".leaflet-shade-pane img").count(), 0, "hillshade choice remembered");
    assert.deepEqual(errors, []);
  },

  async "base maps: SkyFire or USGS Topo, remembered"(vp) {
    const { page, errors } = await open(vp);
    await waitDots(page);
    assert.equal(await page.locator("#map").getAttribute("data-base"), "skyfire");
    await page.locator("#btn-layers").click();
    assert.deepEqual(await page.locator("#bases .fc-name").allTextContents(), ["SkyFire", "Topo"]);
    assert.equal(await page.locator('#bases [aria-checked="true"] .fc-name').textContent(), "SkyFire");
    await page.locator("#layer-sheet").getByRole("radio", { name: "Topo", exact: true }).click();
    assert.equal(await page.locator("#map").getAttribute("data-base"), "topo");
    assert.match(await page.locator(".leaflet-control-attribution").textContent(), /USGS The National Map/);
    assert.equal(await page.locator(".leaflet-labels-pane .town").count(), 0, "the topo map has its own labels");
    assert.equal(await page.locator("#ov-sun").isChecked(), true, "the forecast and overlays stay");
    await page.reload();
    await waitDots(page);
    assert.equal(await page.locator("#map").getAttribute("data-base"), "topo", "remembered");
    await page.locator("#btn-layers").click();
    await page.locator("#layer-sheet").getByRole("radio", { name: "SkyFire" }).click();
    assert.equal(await page.locator("#map").getAttribute("data-base"), "skyfire");
    assert.doesNotMatch(await page.locator(".leaflet-control-attribution").textContent(), /USGS/);
    assert.deepEqual(errors, []);
  },

  async "only the OpenStreetMap layer is turned dark; Topo and Satellite keep their colours"(vp) {
    const { page } = await open(vp, { index: { ...freshIndex(), esri_key: "test_key-1.x" } });
    await waitDots(page);
    await page.evaluate(() => window.skyMap.setZoom(10, { animate: false }));
    // every filter between a tile layer and the page
    const filters = (cls) => page.evaluate((c) => {
      const out = [];
      for (let e = document.querySelector(".leaflet-tile-pane ." + c); e && e !== document.body; e = e.parentElement) {
        const f = getComputedStyle(e).filter;
        if (f !== "none") out.push(f);
      }
      return document.querySelector(".leaflet-tile-pane ." + c) ? out.join(" ") : "no such layer";
    }, cls);
    assert.match(await filters("osm-tiles"), /invert\(1\)/);
    for (const [name, cls] of [["Topo", "base-topo"], ["Satellite", "base-satellite"]]) {
      await inLayers(page, (sheet) => sheet.getByRole("radio", { name }).click());
      const f = await filters(cls);
      assert.match(f, /brightness/, name);
      assert.doesNotMatch(f, /invert|hue-rotate/, name);
    }
  },

  async "base maps: Esri satellite when the site has a key"(vp) {
    const tiles = [];
    const { page, errors } = await open(vp, { index: { ...freshIndex(), esri_key: "AAPTtest_key-1" } });
    page.on("request", (r) => { if (/ibasemaps-api\.arcgis\.com/.test(r.url())) tiles.push(r.url()); });
    await waitDots(page);
    await page.locator("#btn-layers").click();
    assert.deepEqual(await page.locator("#bases .fc-name").allTextContents(), ["SkyFire", "Topo", "Satellite"]);
    await page.locator("#layer-sheet").getByRole("radio", { name: "Satellite" }).click();
    assert.equal(await page.locator("#map").getAttribute("data-base"), "satellite");
    assert.match(await page.locator(".leaflet-control-attribution").textContent(), /Powered by Esri/);
    assert.ok(await page.locator(".leaflet-labels-pane .town, .leaflet-labels-pane .peak").count() > 0, "our labels on the imagery");
    await page.waitForTimeout(300);
    assert.ok(tiles.some((u) => /World_Imagery\/MapServer\/tile\/\d+\/\d+\/\d+\?token=AAPTtest_key-1$/.test(u)), "imagery tiles carry the key");
    assert.deepEqual(errors, []);
  },

  async "panorama and section open by default, closing remembered"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    assert.equal(await page.locator("#light-pano-btn").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#light-section-btn").getAttribute("aria-pressed"), "true");
    await page.waitForSelector("#pano[data-drawn]", { timeout: 10000 });
    await page.waitForSelector("#section[data-drawn]", { timeout: 10000 });
    await page.locator("#light-section-btn").click();
    assert.equal(await page.locator("#section-wrap").isVisible(), false);
    await page.reload();
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    assert.equal(await page.locator("#section-wrap").isVisible(), false, "closed stays closed");
    assert.equal(await page.locator("#pano-wrap").isVisible(), true);
  },

  async "tab choice remembered"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    await pickMap(page, "Aurora");
    await page.waitForSelector('#map[data-tab="aurora"][data-dots]');
    assert.equal(await activeTab(page), "Aurora");
    assert.match(await page.locator("#when").textContent(), /^Aurora /);
    await page.reload();
    await page.waitForSelector('#map[data-tab="aurora"][data-dots]');
    assert.equal(await activeTab(page), "Aurora");
  },

  async "dot popup"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    const dot = topDot("sunset.json");
    const pt = await page.evaluate(([lat, lon]) => {
      window.skyMap.setView([lat, lon], window.skyMap.getZoom(), { animate: false });
      return window.skyMap.latLngToContainerPoint([lat, lon]);
    }, [dot[0], dot[1]]);
    const box = await page.locator("#map").boundingBox();
    await page.mouse.click(box.x + pt.x, box.y + pt.y);
    const popup = page.locator(".leaflet-popup-content");
    await popup.waitFor({ timeout: 3000 });
    const text = await popup.innerText();
    const label = INDEX.legend.sky.find((l) => l[0] === dot[2])[2];
    const grade = dot[5][0].toUpperCase() + dot[5].slice(1);
    assert.ok(text.includes(label), `label ${label} in ${text}`);
    assert.ok(text.includes(grade), `grade ${grade} in ${text}`);
    assert.ok(/Poor|Okay|Good|Exceptional/.test(text));
    if (dot[6]) assert.ok(text.includes("models disagree"));
    assert.ok(text.includes("Sunset Tue 4:51 PM"), text);
    assert.ok(text.includes(`Light blocked ${dot[7].block}% · Cloud canvas ${dot[7].canvas}%`), text);
    assert.ok(text.includes(`Sunset: ${dot[7].chance}% chance`), text);
  },

  async "popup: a cloudy spot with a real chance isn't called blocked or poor"(vp) {
    const under = { index: { ...freshIndex(), legend: { ...INDEX.legend, sky: [...INDEX.legend.sky, ["under", "#B07C97", "Light may get under the cloud"]] } },
      files: { "sunset.json": { ...fixture("sunset.json"), dots: fixture("sunset.json").dots.map((d) =>
        [d[0], d[1], "under", "#B07C97", 0.17, null, false, { block: 79, canvas: 45, chance: 50 }]) } } };
    const { page } = await open(vp, under);
    await waitDots(page);
    await tapMap(page, 61.3, -149.6);
    const popup = page.locator(".leaflet-popup-content"), text = await popup.innerText();
    assert.ok(text.includes("Sunset: 50% chance") && text.includes("Light may get under the cloud"), text);
    assert.ok(!/Poor|Blocked/.test(text), text);
    assert.notEqual(await popup.locator(".pop-swatch").evaluate((e) => e.style.background), "rgb(176, 124, 151)",
      "the page's own colour for this kind, not the alert picture's");
  },

  async "night popup has no grade word"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    await pickMap(page, "Aurora");
    await page.waitForSelector('#map[data-tab="aurora"][data-dots]');
    const dot = topDot("aurora.json");
    const pt = await page.evaluate(([lat, lon]) => {
      window.skyMap.setView([lat, lon], window.skyMap.getZoom(), { animate: false });
      return window.skyMap.latLngToContainerPoint([lat, lon]);
    }, [dot[0], dot[1]]);
    const box = await page.locator("#map").boundingBox();
    await page.mouse.click(box.x + pt.x, box.y + pt.y);
    const popup = page.locator(".leaflet-popup-content");
    await popup.waitFor({ timeout: 3000 });
    const text = await popup.innerText();
    assert.ok(text.includes(INDEX.legend.aurora.find((l) => l[0] === dot[2])[2]), text);
    assert.ok(!/Poor|Okay|Good|Exceptional/.test(text), text);
    assert.ok(text.includes(`Cloud overhead ${dot[7].overhead}% · to the north ${dot[7].north}%`), text);
  },

  async "colour key follows the tab"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    const ticks = () => page.locator("#key-ticks span").allTextContents();
    assert.deepEqual(await ticks(), ["0%", "25%", "50%", "75%", "100%"]);
    assert.match(await page.locator("#key-bar").evaluate((e) => e.style.background), /linear-gradient/);
    await pickMap(page, "Aurora");
    await page.waitForSelector('#map[data-tab="aurora"][data-dots]');
    assert.deepEqual(await ticks(), ["Cloudy", "Patchy", "Twilight", "Clear north", "Clear and dark"]);
  },

  async "stale banner"(vp) {
    const updated = Date.parse(INDEX.updated);
    const { page } = await open(vp, { index: INDEX, fixedTime: updated + 13 * 3600e3 });
    await waitDots(page);
    const banner = page.locator("#stale");
    assert.equal(await banner.isVisible(), true);
    assert.match(await banner.textContent(), /Out of date \(updated .*\)/);
    assert.equal(await page.locator("#map").getAttribute("data-opacity"), "0.4");
  },

  // ---- never an old forecast shown as the current one. Times: Tue Nov 3 2026, Alaska = UTC-9 ----
  async "opens on the next map, not on one that is over"(vp) {
    // Wed 11:30 AM: the last run was at 5:07 AM, its sunrise (9:05 AM) is over, the sunset is still ahead.
    const index = threeMaps({ updated: "2026-11-04T14:07:00Z", sunrise: "2026-11-04T18:05:00Z", sunset: "2026-11-05T01:49:00Z" });
    const files = filesFor(index), fixedTime = Date.parse("2026-11-04T20:30:00Z");
    let { page, context } = await open(vp, { index, files, fixedTime });
    await waitDots(page);
    assert.equal(await activeTab(page), "Sunset");
    await context.close();
    ({ page, context } = await open(vp, { index, files, fixedTime, init: () => localStorage.setItem("skymap.tab", "sunrise") }));
    await waitDots(page);
    assert.equal(await activeTab(page), "Sunset", "also when Sunrise was the last map you picked");
    await pickMap(page, "Sunrise");
    await page.waitForSelector('#map[data-tab="sunrise"][data-dots]');   // still there if you ask for it
    await context.close();
    ({ page } = await open(vp, { index, files, fixedTime: Date.parse("2026-11-04T18:40:00Z") }));
    await waitDots(page);
    assert.equal(await activeTab(page), "Sunrise", "35 min after sunrise the glow isn't over");
  },

  async "Denali View starts at the current hour, and Best is never a past one"(vp) {
    const { page } = await open(vp, { fixedTime: Date.parse("2026-11-03T20:20:00Z") });   // hours: 10, 11 AM, 12 PM; now 11:20 AM
    await waitDots(page);
    await pickMap(page, "Denali View");
    await page.waitForSelector("#map[data-denali]");
    const chips = page.locator("#hours .hour");
    assert.deepEqual(await chips.allTextContents(), ["Tue11 AM", "12 PM"]);
    assert.equal(await chips.first().getAttribute("aria-pressed"), "true");
    assert.match(await page.locator(".sun-head").textContent(), /Tue 11 AM$/);
    assert.match(await page.locator("#when").textContent(), /^Denali View Tue Nov 3, 11:00 AM · /);
    assert.doesNotMatch(await page.locator("#sunbox").textContent(), /Best: Tue 10 AM/);   // 10 AM was the clear one
    await chips.nth(1).click();
    assert.equal(await chips.nth(1).getAttribute("aria-pressed"), "true");
    assert.match(await page.locator(".sun-head").textContent(), /Tue 12 PM$/);
    assert.match(await page.locator("#when").textContent(), /^Denali View Tue Nov 3, 12:00 PM · /);
  },

  async "coming back to the app loads the newer forecast"(vp) {
    const index = threeMaps({ updated: "2026-11-03T22:07:00Z", sunset: "2026-11-04T01:51:00Z", sunrise: "2026-11-04T18:05:00Z" });
    const files = filesFor(index);
    const { page, errors } = await open(vp, { index, files, fixedTime: Date.parse("2026-11-03T23:00:00Z") });
    await waitDots(page);
    assert.match(await page.locator("#when").textContent(), /^Sunset Tue Nov 3, 4:51 PM · updated 1:07 PM AK$/);
    // Overnight a new run is published; the app is opened again at 7 AM without a reload.
    const next = threeMaps({ updated: "2026-11-04T14:07:00Z", sunrise: "2026-11-04T18:05:00Z", sunset: "2026-11-05T01:49:00Z" });
    Object.assign(index, next); Object.assign(files, filesFor(next));
    await away(page, Date.parse("2026-11-04T16:00:00Z"));
    await page.waitForFunction(() => /updated 5:07 AM AK$/.test(document.querySelector("#when").textContent));
    await waitDots(page);
    assert.match(await page.locator("#when").textContent(), /^Sunrise Wed Nov 4, 9:05 AM/, "the next map, not last night's sunset");
    assert.equal(await page.locator("#tabs [role=radio]").count(), 4, "one button per map");
    assert.equal(await page.locator("#stale").isVisible(), false);
    assert.deepEqual(errors, []);
  },

  async "coming back with no newer forecast says how old it is, with the date"(vp) {
    const index = threeMaps({ updated: "2026-11-03T22:07:00Z", sunset: "2026-11-04T01:51:00Z", sunrise: "2026-11-04T18:05:00Z" });
    const { page } = await open(vp, { index, files: filesFor(index), fixedTime: Date.parse("2026-11-03T23:00:00Z") });
    await waitDots(page);
    assert.equal(await page.locator("#stale").isVisible(), false);
    await away(page, Date.parse("2026-11-04T16:00:00Z"));   // 18 h after the run
    await page.waitForFunction(() => !document.querySelector("#stale").hidden);
    assert.match(await page.locator("#stale").textContent(), /Out of date \(updated Tue Nov 3, 1:07 PM\)/);
    assert.equal(await page.locator("#map").getAttribute("data-opacity"), "0.4");
    await page.waitForFunction(() => /^Sunrise .* · updated Tue Nov 3, 1:07 PM AK$/.test(document.querySelector("#when").textContent));
  },

  async "Denali View keeps the hour you picked when a new run comes in, and drops hours gone by"(vp) {
    const times = { sunset: "2026-11-04T01:51:00Z", sunrise: "2026-11-04T18:05:00Z" };
    const index = threeMaps({ updated: "2026-11-03T19:00:00Z", ...times }), files = filesFor(index);   // hours 10, 11 AM, 12 PM
    const { page } = await open(vp, { index, files, fixedTime: Date.parse("2026-11-03T19:10:00Z") });
    await waitDots(page);
    await pickMap(page, "Denali View");
    const chips = page.locator("#hours .hour");
    await chips.nth(2).click();   // 12 PM
    const next = threeMaps({ updated: "2026-11-03T20:00:00Z", ...times });   // hours 11 AM, 12, 1 PM
    Object.assign(index, next); Object.assign(files, filesFor(next));
    await away(page, Date.parse("2026-11-03T20:10:00Z"));
    await page.waitForFunction(() => /updated 11:00 AM AK$/.test(document.querySelector("#when").textContent) && document.querySelector("#map").dataset.denali);
    assert.deepEqual(await chips.allTextContents(), ["Tue11 AM", "12 PM", "1 PM"]);
    assert.match(await page.locator(".sun-head").textContent(), /Tue 12 PM$/, "still noon");
    await away(page, Date.parse("2026-11-03T22:10:00Z"));   // 1:10 PM, no new run
    await page.waitForFunction(() => document.querySelectorAll("#hours .hour").length === 1);
    assert.match(await page.locator(".sun-head").textContent(), /Tue 1 PM$/);
  },

  async "a quick look at another app changes nothing"(vp) {
    const index = threeMaps({ updated: "2026-11-04T14:07:00Z", sunrise: "2026-11-04T18:05:00Z", sunset: "2026-11-05T01:49:00Z" });
    const { page } = await open(vp, { index, files: filesFor(index), fixedTime: Date.parse("2026-11-04T20:30:00Z") });
    await waitDots(page);
    await pickMap(page, "Sunrise");   // over, but asked for
    await page.waitForSelector('#map[data-tab="sunrise"][data-dots]');
    await away(page, Date.parse("2026-11-04T20:32:00Z"));
    await page.waitForTimeout(300);
    assert.equal(await activeTab(page), "Sunrise");
  },

  async "an older map under a newer date says so, and shows its own date"(vp) {
    // No signal: the phone has the new index, but its copy of the map is yesterday's.
    const index = threeMaps({ updated: "2026-11-04T22:07:00Z", sunset: "2026-11-05T01:49:00Z", sunrise: "2026-11-05T18:08:00Z" });
    const old = threeMaps({ updated: "2026-11-03T22:07:00Z", sunset: "2026-11-04T01:51:00Z", sunrise: "2026-11-04T18:05:00Z" });
    const files = { ...filesFor(index), "sunset.json": filesFor(old)["sunset.json"] };
    const { page } = await open(vp, { index, files, fixedTime: Date.parse("2026-11-04T23:00:00Z") });
    await waitDots(page);
    assert.match(await page.locator("#stale").textContent(), /older forecast \(updated Tue Nov 3, 1:07 PM\)/);
    assert.equal(await page.locator("#stale").isVisible(), true);
    assert.equal(await page.locator("#map").getAttribute("data-opacity"), "0.4");
    assert.match(await page.locator("#when").textContent(), /^Sunset Tue Nov 3, 4:51 PM · updated Tue Nov 3, 1:07 PM AK$/);
    await pickMap(page, "Sunrise");   // this one is the new one
    await page.waitForSelector('#map[data-tab="sunrise"][data-dots]');
    assert.equal(await page.locator("#stale").isVisible(), false);
    assert.equal(await page.locator("#map").getAttribute("data-opacity"), "0.92");
    // back in signal
    Object.assign(files, filesFor(index));
    await pickMap(page, "Sunset");
    await page.waitForFunction(() => !document.querySelector("#stale").hidden);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForFunction(() => document.querySelector("#stale").hidden);
    assert.match(await page.locator("#when").textContent(), /^Sunset Wed Nov 4, 4:49 PM · updated 1:07 PM AK$/);
  },

  async "an older map from before files carried their run is caught by its date"(vp) {
    const index = threeMaps({ updated: "2026-11-04T22:07:00Z", sunset: "2026-11-05T01:49:00Z", sunrise: "2026-11-05T18:08:00Z" });
    const files = { ...filesFor(index), "sunset.json": fixture("sunset.json") };   // Tue Nov 3, no "updated"
    const { page } = await open(vp, { index, files, fixedTime: Date.parse("2026-11-04T23:00:00Z") });
    await waitDots(page);
    assert.match(await page.locator("#stale").textContent(), /older forecast \(for Tue Nov 3, 4:51 PM\)/);
  },

  async "a map newer than the page's index brings the new index in"(vp) {
    const index = threeMaps({ updated: "2026-11-03T22:07:00Z", sunset: "2026-11-04T01:51:00Z", sunrise: "2026-11-04T18:05:00Z" });
    const files = filesFor(index);
    const { page } = await open(vp, { index, files, fixedTime: Date.parse("2026-11-04T04:00:00Z") });
    await page.waitForSelector("#map[data-dots]");
    const next = threeMaps({ updated: "2026-11-04T04:10:00Z", sunrise: "2026-11-04T18:05:00Z", sunset: "2026-11-05T01:49:00Z" });
    Object.assign(index, next); Object.assign(files, filesFor(next));
    await pickMap(page, "Denali View");
    await page.waitForFunction(() => /updated 7:10 PM AK$/.test(document.querySelector("#when").textContent));
    assert.equal(await activeTab(page), "Denali View");
    assert.equal(await page.locator("#stale").isVisible(), false);
  },

  async "tab error state"(vp) {
    const index = freshIndex();
    index.tabs = index.tabs.map((t) => (t.id === "aurora"
      ? { ...t, file: null, error: "This map could not be drawn." } : t));
    const { page } = await open(vp, { index });
    await waitDots(page);
    assert.equal(await page.locator("#map-note").isVisible(), false);
    await pickMap(page, "Aurora");
    const note = page.locator("#map-note");
    await note.waitFor({ state: "visible", timeout: 3000 });
    assert.equal(await note.textContent(), "This map could not be drawn.");
    await pickMap(page, "Sunset");
    await note.waitFor({ state: "hidden", timeout: 3000 });
  },

  async "index load failure"(vp) {
    const { page } = await open(vp, { indexStatus: 500 });
    await page.getByText("The sky forecast is unavailable right now").waitFor({ timeout: 3000 });
    const link = page.getByRole("link", { name: "Contact me" });
    assert.equal(await link.isVisible(), true);
    assert.equal(await link.getAttribute("target"), "_top");
  },

  async "embedded on a phone: one finger scrolls the page, two move the map"(vp) {
    const context = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: vp.width < 600 });
    const page = await context.newPage();
    await page.addInitScript(() => { try { localStorage.setItem("skymap.units", "metric"); } catch (e) {} });
    await serve(page, {});
    await page.route(`${ORIGIN}/embed-host.html`, (r) => r.fulfill({ contentType: "text/html",
      body: `<!doctype html><body style="margin:0"><div style="height:300px">Site header</div><iframe src="${ORIGIN}/" style="width:100%;height:700px;border:0"></iframe></body>` }));
    await page.goto(`${ORIGIN}/embed-host.html`);
    const frame = page.frames().find((f) => f !== page.mainFrame());
    await frame.waitForSelector("#map[data-dots]", { timeout: 5000 });
    const drag = () => frame.evaluate(() => document.getElementById("map").classList.contains("leaflet-touch-drag"));
    assert.equal(await drag(), false, "one-finger map dragging is off inside the embed");
    assert.equal(await frame.locator("#map-hint").count(), 1);
    await frame.locator("#btn-full").click();
    await frame.waitForFunction(() => document.body.classList.contains("full"));
    assert.equal(await drag(), true, "full screen moves the map with one finger again");
    await context.close();
  },

  async "contact link"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    const link = page.getByRole("link", { name: INDEX.contact_label });
    assert.equal(await link.getAttribute("target"), "_top");
    assert.equal(await link.getAttribute("href"), INDEX.contact_url);
    assert.match(await link.getAttribute("rel"), /noopener/);
  },

  async "escapes spot names"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    const label = page.locator(".spot-label");
    assert.equal(await label.count(), 1);
    assert.equal(await label.textContent(), SPOT);
    assert.equal(await page.locator("north").count(), 0);
    await page.evaluate(([lat, lon]) => window.skyMap.setView([lat, lon], 8, { animate: false }), [INDEX.spots[0].lat, INDEX.spots[0].lon]);
    await page.locator(".spot-marker").click();
    const popup = page.locator(".leaflet-popup-content");
    await popup.waitFor({ timeout: 3000 });
    assert.ok((await popup.innerText()).includes(SPOT));
    assert.ok((await popup.innerText()).includes("Sunset Tue 4:51 PM"));
    assert.equal(await page.locator("north").count(), 0);
  },

  async "shows Alaska time in another zone"(vp) {
    const { page } = await open(vp, { context: { timezoneId: "Europe/London" } });
    await waitDots(page);
    assert.equal(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), "Europe/London");
    const when = await page.locator("#when").textContent();
    assert.match(when, /^Sunset Tue Nov 3, 4:51 PM · updated .* AK$/);
  },

  async "works when localStorage throws"(vp) {
    const { page, errors } = await open(vp, {
      init: () => Object.defineProperty(window, "localStorage", {
        get() { throw new DOMException("denied", "SecurityError"); },
      }),
    });
    await waitDots(page);
    assert.deepEqual(await mapNames(page), ["Sunset", "Aurora", "Denali View"]);
    await pickMap(page, "Aurora");
    await page.waitForSelector('#map[data-tab="aurora"][data-dots]');
    assert.deepEqual(errors, []);
  },

  async "smooth colour layer, no dots"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    const img = page.locator(".leaflet-field-pane img.field");
    assert.equal(await img.count(), 1);
    assert.match(await img.getAttribute("src"), /^data:image\/png;base64,/);
    assert.equal(await page.locator("#btn-pts").count(), 0, "no dot toggle");
  },

  async "explainer follows the tab"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    const how = page.locator(".site-footer .how");
    assert.match(await how.textContent(), /Tap the map/);
    await pickMap(page, "Aurora");
    await page.waitForSelector('#map[data-tab="aurora"][data-dots]');
    assert.match(await how.textContent(), /Look north/);
    await pickMap(page, "Denali View");
    await page.waitForSelector('#map[data-tab="denali"][data-dots]');
    assert.match(await how.textContent(), /Tap the map/);
    await pickMap(page, "Sunset");
    await page.waitForSelector('#map[data-tab="sunset"][data-dots]');
    assert.match(await how.textContent(), /Tap the map/);
  },

  async "starts near Anchorage and can zoom out to the whole area"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    const got = await page.evaluate(() => {
      const map = window.skyMap, c = map.getCenter();
      const all = L.latLngBounds([59.4, -153.3], [64.1, -145.8]);
      return { lat: c.lat, lng: c.lng, zoom: map.getZoom(), min: map.getMinZoom(), fits: map.getBoundsZoom(all) };
    });
    assert.ok(Math.abs(got.lat - 61.3) < 0.3 && Math.abs(got.lng + 149.8) < 0.5, JSON.stringify(got));
    assert.ok(got.zoom >= 7.5, JSON.stringify(got));
    assert.ok(got.min <= got.fits, `whole area reachable: ${JSON.stringify(got)}`);
  },

  async "sun line from the pin"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    const head = page.locator(".sun-head");
    // Sunset from Anchorage on 2026-11-03: about 4:5x PM toward the SW.
    assert.match(await head.textContent(), /^Sunset 4:5\d PM · 2\d\d° (SW|SSW|WSW)$/);
    assert.equal(await page.locator(".leaflet-pin-pane .pin").count(), 1);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    assert.equal(await page.locator(".hz").count(), 0, "the minute-by-minute ray replaces the fixed bands");
    assert.equal(await page.locator("#sunbox").isVisible(), false, "the panel under the map replaces the box");
    const before = await page.locator("#map").getAttribute("data-sun");
    const pinBox = await page.locator(".leaflet-pin-pane .pin").boundingBox();
    await page.mouse.move(pinBox.x + 13, pinBox.y + 13);
    await page.mouse.down();
    await page.mouse.move(pinBox.x + 13, pinBox.y - 120, { steps: 8 });
    await page.mouse.up();
    assert.notEqual(await page.locator("#map").getAttribute("data-sun"), before, "moving the pin moves the line");
    await toggleOverlay(page, "ov-sun");
    assert.equal(await page.locator(".leaflet-pin-pane .pin").count(), 0);
    await pickMap(page, "Aurora");
    await page.waitForSelector('#map[data-tab="aurora"][data-dots]');
    assert.equal(await page.locator("#sunbox").isVisible(), false, "no empty box on the aurora tab");
  },

  async "Denali View: line, hours and terrain"(vp) {
    const { page, errors } = await open(vp);
    await waitDots(page);
    await pickMap(page, "Denali View");
    await page.waitForSelector('#map[data-tab="denali"][data-dots="3"]');
    // Hour 1 (clear everywhere) from downtown Anchorage: the mountain shows, 100 %.
    assert.equal(await page.locator("#map").getAttribute("data-denali"), "100");
    assert.match(await page.locator(".sun-head").textContent(), /^Denali: 100% chance · Tue 10 AM$/);
    assert.match(await page.locator("#sunbox").textContent(), /2\d\d km · 3\d\d° (N|NNW|NW) · top [\d,]+ m visible/);
    assert.equal(await page.locator("#line-label").textContent(), "Denali line");
    assert.equal(await page.locator(".denali-mark").count(), 1);
    assert.deepEqual(await page.locator("#key-ticks span").allTextContents(),
      ["Hills in the way", "0%: cloud in the way", "50%", "100%: clear view"]);
    // Hours: three chips, the day named once.
    const chips = page.locator("#hours .hour");
    assert.equal(await chips.count(), 3);
    assert.deepEqual(await chips.allTextContents(), ["Tue10 AM", "11 AM", "12 PM"]);
    await chips.nth(1).click();   // overcast hour
    await page.waitForFunction(() => document.querySelector("#map").dataset.denali === "0");
    assert.match(await page.locator("#sunbox").textContent(), /Best: Tue 10 AM \(100%\)/);
    // Seward: hills in the way.
    await page.evaluate(() => {
      const map = window.skyMap; let pinLayer = null;
      map.eachLayer((l) => { if (l.options && l.options.pane === "pin") pinLayer = l; });
      pinLayer.setLatLng([60.10, -149.44]); pinLayer.fire("drag");
    });
    await page.waitForFunction(() => document.querySelector("#map").dataset.denali === "hidden");
    assert.match(await page.locator(".sun-head").textContent(), /^Hills hide Denali from here/);
    // Tapping the map gives the % there.
    await page.evaluate(() => window.skyMap.setView([61.2181, -149.9003], 8, { animate: false }));
    const box = await page.locator("#map").boundingBox();
    const pt = await page.evaluate(() => window.skyMap.latLngToContainerPoint([61.30, -150.2]));
    await page.mouse.click(box.x + pt.x, box.y + pt.y);
    await page.locator(".leaflet-popup-content").waitFor({ timeout: 3000 });
    assert.match(await page.locator(".leaflet-popup-content").innerText(), /Denali: \d+% chance|Hills hide Denali/);
    // Back to a sky tab: hours hidden, sun line back.
    await pickMap(page, "Sunset");
    await page.waitForSelector('#map[data-tab="sunset"][data-dots]');
    assert.equal(await page.locator("#hours").isVisible(), false);
    assert.equal(await page.locator("#line-label").textContent(), "Sun line");
    assert.deepEqual(errors, []);
  },

  async "light check: minute by minute from the pin"(vp) {
    // A low bank more than ~100 km SW of Anchorage; nothing else.
    const bank = (lat, lon, layer) => (layer === "low" && lon < -151.2 ? 100 : 0);
    const { page, errors } = await open(vp, { meteo: bank });
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    // 10 min before sunset the sun is low: the ray stays under 2 km out past 100 km and hits the bank.
    assert.equal(await page.locator("#map").getAttribute("data-verdict"), "blocked:low");
    assert.match(await page.locator("#light-verdict").textContent(), /^4:4\d PMBlocked by low clouds \d+ km away$/);
    assert.ok((await page.locator("#light-bar i").count()) > 140, "90 min before sunset until dark");
    assert.ok(await page.locator(".ray-label").count() === 1, "cross at the bank");
    // 90 min before sunset the sun is high enough to clear it.
    await page.locator("#light-slider").fill("0");
    assert.equal(await page.locator("#map").getAttribute("data-verdict"), "clear");
    assert.match(await page.locator("#light-verdict").textContent(), /Nothing blocking$/);
    assert.ok((await page.locator("#light-bar i.clear").count()) > 10, "some minutes of light");
    // Details: sunset time, last light, rings, one button per model plus Auto.
    await page.locator("#light-more").click();
    assert.match(await page.locator("#light-info").textContent(), /^Sunset 4:5\d PM · last light \d+:\d\d PM · \d+ min of light/);
    assert.match(await page.locator("#light-rings").textContent(), /Low 0–\d+ km/);
    assert.deepEqual((await page.locator("#light-models .model b").allTextContents()).map((t) => t.trim()),
      ["Auto", "European", "US", "German"]);
    await page.locator("#light-models .model").nth(2).click();
    assert.equal(await page.locator("#light-models .model").nth(2).getAttribute("aria-pressed"), "true");
    // Not on the aurora tab.
    await pickMap(page, "Aurora");
    await page.waitForSelector('#map[data-tab="aurora"][data-dots]');
    assert.equal(await page.locator("#light").isVisible(), false);
    assert.deepEqual(errors, []);
  },

  async "section view and hills"(vp) {
    // A 2500 m range 40-60 km SW of Anchorage (roughly toward the sunset).
    const km = (lat, lon) => Math.hypot((lat - 61.2181) * 111, (lon + 149.9003) * 111 * Math.cos(61.2 * Math.PI / 180));
    const ridge = (lat, lon) => (lat < 61.2 && lon < -149.9 && km(lat, lon) > 40 && km(lat, lon) < 60 ? 2500 : 30);
    const { page, errors } = await open(vp, { elevation: ridge });
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    // 10 min before sunset: behind the hills, ~40 km out.
    assert.equal(await page.locator("#map").getAttribute("data-verdict"), "hills:hills");
    assert.match(await page.locator("#light-verdict").textContent(), /Behind hills (3\d|4\d) km away$/);
    assert.ok((await page.locator("#light-bar i.hills").count()) > 5);
    // An hour and a half before, the sun is above them.
    await page.locator("#light-slider").fill("0");
    assert.equal(await page.locator("#map").getAttribute("data-verdict"), "clear");
    // Section: open by default, draws, follows the slider.
    assert.equal(await page.locator("#section-wrap").isVisible(), true);
    await page.waitForSelector("#section[data-drawn]");
    const first = await page.locator("#section").getAttribute("data-drawn");
    await page.locator("#light-slider").fill("60");
    assert.notEqual(await page.locator("#section").getAttribute("data-drawn"), first);
    assert.match(await page.locator("#section-caption").textContent(), /^\d+° [NSEW]+ · heights ×\d+/);
    const ink = await page.locator("#section").evaluate((c) => {
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] > 150 && d[i + 2] < 160) n++;   // the yellow ray
      return n;
    });
    assert.ok(ink > 50, `ray drawn (${ink} px)`);
    assert.deepEqual(errors, []);
  },

  async "an older cached page layout still draws the lines"(vp) {
    // After an update a phone may briefly pair the new script with an older page: no light panel,
    // no line toggle, no hour picker. The pin, the sun line and the Denali line must still appear.
    const context = await browser.newContext({ viewport: vp });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e));
    await serve(page);
    await page.route(`${ORIGIN}/`, async (route) => {
      let html = readFileSync(join(SITE, "index.html"), "utf8");
      html = html.replace(/<section id="light"[\s\S]*?<\/section>/, "")
        .replace(/<label class="overlay-opt"><input type="checkbox" id="ov-sun"[\s\S]*?<\/label>/, "")
        .replace(/<div id="hours"[^>]*><\/div>/, "");
      return route.fulfill({ status: 200, contentType: "text/html", body: html });
    });
    await page.goto(`${ORIGIN}/`);
    await waitDots(page);
    assert.equal(await page.locator(".leaflet-pin-pane .pin").count(), 1, "sun pin");
    assert.ok(await page.locator("#map").getAttribute("data-sun"), "sun line drawn");
    await pickMap(page, "Denali View");
    await page.waitForSelector('#map[data-tab="denali"][data-dots]');
    await page.waitForSelector("#map[data-denali]");
    assert.equal(await page.locator(".denali-mark").count(), 1, "Denali line");
    assert.deepEqual(errors, []);
  },

  async "light check: a small move or a switch back downloads only what's missing"(vp) {
    const meteoLog = [];
    const { page } = await open(vp, { index: withSunrise(), files: SUNRISE_FILES, meteoLog });
    const ready = () => page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    await waitDots(page);
    await ready();
    const first = meteoLog.splice(0).length;
    assert.ok(first > 150 && first < 330, `first check: ${first} points`);   // was ~440: the app's own terrain counts now
    await movePinTo(page, 61.25, -149.85);
    await ready();
    const moved = meteoLog.splice(0).length;
    assert.ok(moved < 100, `a 4 km move: ${moved} points`);
    await pickMap(page, "Sunrise");
    await page.waitForSelector('#map[data-tab="sunrise"][data-light="ready"]', { timeout: 10000 });
    meteoLog.length = 0;
    await pickMap(page, "Sunset");
    await page.waitForSelector('#map[data-tab="sunset"][data-light="ready"]', { timeout: 10000 });
    assert.deepEqual(meteoLog, [], "back to a checked sunset: nothing to download");
  },

  async "light check: nothing of the last spot stays while the next one loads or fails"(vp) {
    let hold = null, status = 200;
    const rainy = (lat, lon, layer) => (layer === "rain" ? 2 : layer === "low" && lon < -151.2 ? 100 : 0);
    const { page, errors } = await open(vp, { meteo: rainy, meteoStatus: async () => { await hold; return status; } });
    const ready = () => page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    await waitDots(page);
    await ready();
    await page.locator("#light-more").click();
    await page.waitForSelector("#pano[data-drawn]");
    await page.waitForSelector("#section[data-drawn]");
    const shown = () => page.evaluate(() => {
      const ink = (id) => { const c = document.getElementById(id); return c.getContext("2d").getImageData(0, 0, c.width || 1, c.height || 1).data.some((v) => v > 0); };
      const text = (id) => document.getElementById(id).textContent;
      let ray = 0;
      window.skyMap.eachLayer((l) => { if (l.options && l.options.pane === "sun" && (l.options.color === "#ff9b5c" && !l.options.band || l.options.icon && l.options.icon.options.className === "ray-label")) ray++; });
      return { ray, pano: ink("pano"), section: ink("section"), rain: document.querySelectorAll("#rain-bar i").length > 0, info: text("light-info"), rings: text("light-rings"),
        models: text("light-models"), panoCap: text("pano-caption"), sectionCap: text("section-caption"), verdict: document.getElementById("map").dataset.verdict || "" };
    });
    const none = { ray: 0, pano: false, section: false, rain: false, info: "", rings: "", models: "", panoCap: "", sectionCap: "", verdict: "" };
    const before = await shown();
    for (const k of Object.keys(none)) assert.ok(before[k], `${k} shown for the first spot`);
    // still downloading the next spot
    let go; hold = new Promise((r) => { go = r; });
    await movePinTo(page, 62.6, -150.0);
    assert.equal(await page.locator("#map").getAttribute("data-light"), "loading");
    assert.deepEqual(await shown(), none, "while loading");
    go(); hold = null;
    await ready();
    assert.ok((await shown()).pano, "drawn again for the new spot");
    // a download that fails
    status = 500;
    await movePinTo(page, 60.2, -147.0);
    await page.waitForSelector('#map[data-light="error"]', { timeout: 10000 });
    assert.deepEqual(await shown(), none, "after a failure");
    assert.deepEqual(errors, []);
  },

  async "panorama turns to the sun when switching between sunset and sunrise"(vp) {
    const { page } = await open(vp, { index: withSunrise(), files: SUNRISE_FILES });
    const facing = async (tab) => {
      await page.waitForSelector(`#map[data-tab="${tab}"][data-light="ready"]`, { timeout: 10000 });
      await page.waitForSelector("#pano[data-drawn]");
      const az = +/^(\d+)°/.exec(await page.locator("#pano-caption").textContent())[1];
      const sun = +(await page.locator("#map").getAttribute("data-sun")).split("@")[0];
      return { az, sun, off: Math.abs(((az - sun + 540) % 360) - 180) };
    };
    const set = await facing("sunset");
    assert.ok(set.off < 5, JSON.stringify(set));
    await pickMap(page, "Sunrise");
    const rise = await facing("sunrise");
    assert.ok(rise.sun < 180 && rise.off < 5, `faces the sunrise: ${JSON.stringify(rise)}`);
    await pickMap(page, "Sunset");
    const back = await facing("sunset");
    assert.ok(back.off < 5, `faces the sunset again: ${JSON.stringify(back)}`);
  },

  async "light check: download failure says so"(vp) {
    const { page } = await open(vp, { meteoStatus: 500 });
    await waitDots(page);
    await page.waitForSelector('#map[data-light="error"]', { timeout: 10000 });
    assert.match(await page.locator("#light-verdict").textContent(), /Couldn't load the forecast/);
  },

  async "aurora tab: live Kp, Bz and solar wind"(vp) {
    const { page, errors } = await open(vp);
    await waitDots(page);
    assert.equal(await page.locator("#space").isVisible(), false, "only on the aurora tab");
    await pickMap(page, "Aurora");
    await page.waitForSelector("#map[data-space]");
    const text = await page.locator("#space").innerText();
    assert.match(text, /4\.3\s+Kp now · 2 min ago/);
    assert.match(text, /-7\.0 nT\s+Bz south/);
    assert.match(text, /540 km\/s\s+Solar wind/);
    assert.match(text, /Kp forecast: 3\.\d/);
    assert.equal(await page.locator(".sw-item.good").count(), 3);
    await pickMap(page, "Sunset");
    await page.waitForSelector('#map[data-tab="sunset"][data-dots]');
    assert.equal(await page.locator("#space").isVisible(), false);
    assert.deepEqual(errors, []);
  },

  async "tapping the map moves the pin and its line"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    const before = await page.locator("#map").getAttribute("data-sun");
    const box = await page.locator("#map").boundingBox();
    const tap = { x: box.width * 0.3, y: box.height * 0.3 };
    const want = await page.evaluate(([x, y]) => window.skyMap.containerPointToLatLng([x, y]), [tap.x, tap.y]);
    await page.mouse.click(box.x + tap.x, box.y + tap.y);
    await page.waitForFunction((b) => document.querySelector("#map").dataset.sun !== b, before, { polling: 100 });
    const got = await page.evaluate(() => { let p = null; window.skyMap.eachLayer((l) => { if (l.options && l.options.pane === "pin") p = l.getLatLng(); }); return p; });
    assert.ok(Math.abs(got.lat - want.lat) < 0.01 && Math.abs(got.lng - want.lng) < 0.01, `pin at the tap: ${JSON.stringify(got)} vs ${JSON.stringify(want)}`);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    // Denali View: tap Seward, where hills hide the mountain.
    await pickMap(page, "Denali View");
    await page.waitForSelector("#map[data-denali]");
    await page.evaluate(() => window.skyMap.setView([59.9, -149.44], 8, { animate: false }));
    const pt = await page.evaluate(() => window.skyMap.latLngToContainerPoint([60.1, -149.44]));
    const box2 = await page.locator("#map").boundingBox();   // the hour row above the map moves it down
    await page.mouse.click(box2.x + pt.x, box2.y + pt.y);
    await page.waitForFunction(() => document.querySelector("#map").dataset.denali === "hidden");
  },

  async "after sunset: afterglow, twilight, then dark"(vp) {
    const { page } = await open(vp, { meteo: (lat, lon, layer) => (layer === "high" ? 100 : 0) });
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    assert.ok((await page.locator("#light-bar i.afterglow").count()) > 10, "high cloud lit after sunset");
    assert.ok((await page.locator("#light-bar i.dark").count()) >= 1, "runs until dark");
    const n = await page.locator("#light-bar i").count();
    await page.locator("#light-slider").fill(String(n - 1));
    assert.equal(await page.locator("#map").getAttribute("data-verdict"), "dark");
    await page.locator("#light-slider").fill("100");   // ~10 min after sunset
    assert.match(await page.locator("#light-verdict").textContent(), /Afterglow: high clouds (overhead|\d+–\d+ km toward the sun) still in sunlight/);
    await page.locator("#light-more").click();
    assert.match(await page.locator("#light-info").textContent(), /afterglow until \d+:\d\d PM · dark at \d+:\d\d PM/);
    await page.waitForSelector("#section[data-drawn]");
    assert.match(await page.locator("#section-caption").textContent(), /^\d+° \w+ · heights/);
  },

  async "units: miles and feet by default, metric on a tap, remembered"(vp) {
    const bank = (lat, lon, layer) => (layer === "low" && lon < -151.2 ? 100 : 0);
    const { page } = await open(vp, { imperial: true, meteo: bank });
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    assert.equal(await page.locator("#units-label").textContent(), "mi / ft");
    assert.match(await page.locator("#light-verdict").textContent(), /Blocked by low clouds \d+ mi away$/);
    await page.locator("#btn-units").click();
    assert.equal(await page.locator("#units-label").textContent(), "km / m");
    assert.match(await page.locator("#light-verdict").textContent(), /Blocked by low clouds \d+ km away$/);
    await page.reload();
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    assert.equal(await page.locator("#units-label").textContent(), "km / m", "remembered");
    await pickMap(page, "Denali View");
    await page.waitForSelector("#map[data-denali]");
    assert.match(await page.locator("#sunbox").textContent(), /\d+ km · \d+° \w+ · top [\d,]+ m visible/);
    await page.locator("#btn-units").click();
    assert.match(await page.locator("#sunbox").textContent(), /\d+ mi · \d+° \w+ · top [\d,]+ ft visible/);
  },

  async "panorama: skyline, peaks and the sun"(vp) {
    const { page, errors } = await open(vp);
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    await page.waitForSelector("#pano[data-drawn]", { timeout: 10000 });
    assert.match(await page.locator("#pano-caption").textContent(), /^\d+° \w+ · /);
    // Facing the sun (SW) from Anchorage: Spurr and the Alaska Range are in view.
    assert.ok(+(await page.locator("#pano").getAttribute("data-peaks")) > 5, "peaks visible from Anchorage");
    const facing = async () => +(/^(\d+)°/.exec(await page.locator("#pano-caption").textContent())[1]);
    const a0 = await facing();
    await page.locator("#pano").scrollIntoViewIfNeeded();
    const box = await page.locator("#pano").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    assert.notEqual(await facing(), a0, "dragging turns the view");
    await page.locator("#pano-sun").click();
    assert.equal(await facing(), a0, "☀ faces the sun again");
    const ink = await page.locator("#pano").evaluate((c) => {
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let ridge = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 110 && d[i + 1] > 120 && d[i + 2] > 150 && Math.abs(d[i] - d[i + 1]) < 40) ridge++;
      return ridge;
    });
    assert.ok(ink > 200, `ridge lines drawn (${ink} px)`);
    assert.deepEqual(errors, []);
  },

  async "panorama: no alpenglow on ridges toward the sun, or when cloud keeps the light off"(vp) {
    const glow = async (page) => +(await page.locator("#pano").getAttribute("data-glow"));
    const look = async (page) => { await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 }); await page.waitForSelector("#pano[data-drawn]", { timeout: 10000 }); };
    const { page } = await open(vp);   // clear sky
    await waitDots(page);
    await look(page);
    await page.locator("#light-slider").fill("88");   // ~2 min before sunset, facing it: the Alaska Range is a silhouette
    assert.equal(await glow(page), 0, "ridges in front of the sun show their shaded side");
    await turnFromSun(page);
    assert.ok(await glow(page) > 0, "the Chugach behind you is lit");
    await page.context().close();
    const cloudy = await open(vp, { meteo: (lat, lon, layer) => (layer === "low" && lon < -151.2 ? 100 : 0) });
    await waitDots(cloudy.page);
    await look(cloudy.page);
    await cloudy.page.locator("#light-slider").fill("88");
    await turnFromSun(cloudy.page);
    assert.equal(await glow(cloudy.page), 0, "a thick bank toward the sun keeps the light off the Chugach");
    assert.ok(!/alpenglow/.test(await cloudy.page.locator("#pano-caption").textContent()));
  },

  async "panorama: alpenglow on sunlit ridges, and full screen"(vp) {
    const { page, errors } = await open(vp);
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    await page.waitForSelector("#pano[data-drawn]", { timeout: 10000 });
    const glow = async () => +(await page.locator("#pano").getAttribute("data-glow"));
    // face east toward the Chugach (sunlit summits at sunset), around sunset
    await page.locator("#light-slider").fill("92");
    await page.locator("#pano-in").click();
    const box0 = await page.locator("#pano").boundingBox();
    await page.locator("#pano").scrollIntoViewIfNeeded();
    const box = await page.locator("#pano").boundingBox();
    // turn round ~180° by dragging (several drags)
    for (let k = 0; k < 6; k++) {
      await page.mouse.move(box.x + box.width * 0.9, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.1, box.y + box.height / 2, { steps: 4 });
      await page.mouse.up();
    }
    let lit = 0;
    for (let k = 0; k < 18 && !lit; k++) {   // look around until some ridge is lit
      lit = await glow();
      if (!lit) {
        await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width * 0.2, box.y + box.height / 2, { steps: 3 });
        await page.mouse.up();
      }
    }
    assert.ok(lit > 0, "some ridges in alpenglow around sunset");
    assert.match(await page.locator("#pano-caption").textContent(), /alpenglow/);
    // dark: no alpenglow anywhere
    const n = await page.locator("#light-bar i").count();
    await page.locator("#light-slider").fill(String(n - 1));
    assert.equal(await glow(), 0);
    // full screen: the panel fills the window, the skyline grows, the slider stays
    await page.locator("#pano-full").click();
    await page.waitForFunction(() => document.querySelector("#light").classList.contains("pano-full"));
    const full = await page.locator("#pano").boundingBox();
    assert.ok(full.height > box0.height * 1.5, `taller: ${full.height} vs ${box0.height}`);
    assert.equal(await page.locator("#light-slider").isVisible(), true);
    assert.equal(await page.locator("#light-verdict").isVisible(), true);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("#light").classList.contains("pano-full"));
    assert.deepEqual(errors, []);
  },

  async "moon card: phase, position, rise/set, next phases"(vp) {
    const { page, errors } = await open(vp);
    await waitDots(page);
    await page.waitForSelector("#map[data-moon]");
    const card = page.locator("#moon");
    assert.equal(await card.isVisible(), true);
    // 2026-11-04 01:51 UTC (fixture sunset): a waning crescent (last quarter Nov 1, new moon Nov 9)
    assert.match(await page.locator("#moon-name").textContent(), /^Waning crescent · 2\d% lit$/);
    assert.match(await page.locator("#moon-at").textContent(), /^Sunset Tue 4:51 PM: (\d+° up [NSEW]+|below the horizon)$/);
    assert.match(await page.locator("#moon-rs").textContent(), /^Tue: (Rises \d+:\d\d [AP]M|No moonrise) · (sets \d+:\d\d [AP]M|no moonset)$/);
    const next = await page.locator("#moon-next b").allTextContents();
    assert.equal(next.length, 2);
    next.forEach((n) => assert.ok(["First quarter", "Full moon", "Last quarter", "New moon"].includes(n), n));
    const iconInk = await page.locator("#moon-icon").evaluate((c) => {
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 220 && d[i + 1] > 210) n++;
      return n;
    });
    assert.ok(iconInk > 100, "lit part of the moon drawn");
    await pickMap(page, "Aurora");
    await page.waitForSelector('#map[data-tab="aurora"][data-dots]');
    assert.match(await page.locator("#moon-note").textContent(), /moon/i);
    assert.deepEqual(errors, []);
  },

  async "aurora: dark-sky tonight bar and night lights"(vp) {
    const { page, errors } = await open(vp);
    await waitDots(page);
    assert.equal(await page.locator("#map").getAttribute("data-lights"), "false", "no lights layer on sunset by default");
    assert.equal(await page.locator("#dark-wrap").isVisible(), false);
    await pickMap(page, "Aurora");
    await page.waitForSelector('#map[data-tab="aurora"][data-dots]');
    await page.waitForSelector("#map[data-dark]");
    assert.equal(await page.locator("#map").getAttribute("data-lights"), "true", "lights on for the aurora");
    assert.match(await page.locator(".leaflet-control-attribution").textContent(), /NASA/, "credited while shown");
    assert.ok(await page.locator(".leaflet-lights-pane img, .leaflet-lights-pane .leaflet-tile-container").count() >= 1, "tiles requested");
    assert.equal(await page.locator("#dark-wrap").isVisible(), true);
    assert.ok((await page.locator("#dark-bar i").count()) > 100, "dusk to dawn in 5-minute steps");
    // Nov 3-4: waning crescent (~25% lit) - a mostly dark night
    assert.match(await page.locator("#dark-text").textContent(), /^Darkest: \d+:\d\d [AP]M–\d+:\d\d [AP]M/);
    assert.ok((await page.locator("#dark-bar i.dark").count()) > 30);
    assert.match(await page.locator("#moon-rs").textContent(), /^Tonight: (Moon (up|down) at dusk( · (rises|sets) \d+:\d\d [AP]M)*|Moon (up|down) all night)$/);
    assert.match(await page.locator("#dark-start").textContent(), /PM$/);
    assert.match(await page.locator("#dark-end").textContent(), /AM$/);
    // the viewer can turn the lights off; remembered for night tabs only
    await toggleOverlay(page, "ov-lights");
    assert.equal(await page.locator("#map").getAttribute("data-lights"), "false");
    await pickMap(page, "Sunset");
    await page.waitForSelector('#map[data-tab="sunset"][data-dots]');
    assert.equal(await page.locator("#map").getAttribute("data-lights"), "false");
    await pickMap(page, "Aurora");
    await page.waitForSelector('#map[data-tab="aurora"][data-dots]');
    assert.equal(await page.locator("#map").getAttribute("data-lights"), "false", "the off choice is remembered");
    assert.deepEqual(errors, []);
  },

  async "panorama shows the moon"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    await page.waitForSelector("#pano[data-drawn]", { timeout: 10000 });
    assert.match(await page.locator("#pano").getAttribute("data-moon"), /^\d+,-?\d+$/);
  },

  async "panorama compass mode follows the phone"(vp) {
    const { page, errors } = await open(vp);
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    await page.waitForSelector("#pano[data-drawn]", { timeout: 10000 });
    const facing = async () => +(/^(\d+)°/.exec(await page.locator("#pano-caption").textContent())[1]);
    await page.locator("#pano-compass").click();
    assert.equal(await page.locator("#pano-compass").getAttribute("aria-pressed"), "true");
    // Phone held upright (beta 90), magnetic heading 270 (W): true heading ≈ 270 + 14° declination.
    const send = (alpha) => page.evaluate((a) => {
      const e = new Event("deviceorientationabsolute");
      Object.assign(e, { absolute: true, alpha: a, beta: 90, gamma: 0 });
      window.dispatchEvent(e);
    }, alpha);
    await send(90);
    await page.waitForFunction(() => /^28\d°/.test(document.querySelector("#pano-caption").textContent));
    assert.ok(Math.abs((await facing()) - 284) <= 2, String(await facing()));
    assert.match(await page.locator("#pano-caption").textContent(), /compass on/);
    // Turn to magnetic north-east (alpha 315 → heading 45): the view swings round smoothly.
    for (let i = 0; i < 25; i++) await send(315);
    await page.waitForFunction(() => { const m = /^(\d+)°/.exec(document.querySelector("#pano-caption").textContent); return m && Math.abs(+m[1] - 59) <= 3; });
    await page.locator("#pano-compass").click();
    assert.equal(await page.locator("#pano-compass").getAttribute("aria-pressed"), "false");
    assert.deepEqual(errors, []);
  },

  async "panorama compass mode explains when there is no compass"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    await page.waitForSelector("#pano[data-drawn]", { timeout: 10000 });
    await page.locator("#pano-compass").click();
    await page.waitForFunction(() => /No compass/.test(document.querySelector("#pano-caption").textContent), null, { timeout: 6000 });
    assert.equal(await page.locator("#pano-compass").getAttribute("aria-pressed"), "false");
  },

  async "rain at your spot: strip, verdict and details"(vp) {
    // Rain everywhere from 02:00 UTC (5 PM AKST on Nov 3), 1.5 mm/h; dry before (hours are blended).
    const wet = (lat, lon, layer, m, t) => (layer === "rain" ? (t >= "2026-11-04T02:00" ? 1.5 : 0) : 0);
    const { page, errors } = await open(vp, { meteo: wet });
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    assert.equal(await page.locator("#rain-bar").isVisible(), true);
    assert.ok((await page.locator('#rain-bar i[style*="background"]').count()) > 20, "rainy minutes marked");
    // default minute is 10 min before sunset (~4:41 PM): raining
    assert.match(await page.locator("#light-verdict").textContent(), / · light rain$/);
    await page.locator("#light-slider").fill("0");   // 3:21 PM: dry
    assert.doesNotMatch(await page.locator("#light-verdict").textContent(), /rain/);
    await page.locator("#light-more").click();
    assert.match(await page.locator("#light-info").textContent(), /rain from 4:0\d PM/);
    assert.deepEqual(errors, []);
  },

  async "panel sizes: minimal, standard, extended, remembered"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    const label = page.locator("#light-size-label");
    assert.equal(await label.textContent(), "Standard");
    assert.equal(await page.locator("#light-bar").isVisible(), true);
    assert.equal(await page.locator("#light-details").isVisible(), false);
    await page.locator("#light-size").click();
    assert.equal(await label.textContent(), "Extended");
    assert.equal(await page.locator("#light-details").isVisible(), true);
    await page.locator("#light-size").click();
    assert.equal(await label.textContent(), "Minimal");
    assert.equal(await page.locator("#light-bar").isVisible(), false);
    assert.equal(await page.locator("#light-section-btn").isVisible(), false);
    assert.equal(await page.locator("#light-slider").isVisible(), true, "the slider stays");
    assert.equal(await page.locator("#light-verdict").isVisible(), true);
    const mapMin = (await page.locator("#map").boundingBox()).height;
    await page.reload();
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    assert.equal(await label.textContent(), "Minimal", "remembered");
    // swipe up on the handle: bigger
    await page.locator("#light-size").scrollIntoViewIfNeeded();
    const h = await page.locator("#light-size").boundingBox();
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await page.mouse.down();
    await page.mouse.move(h.x + h.width / 2, h.y - 40, { steps: 5 });
    await page.mouse.up();
    assert.equal(await label.textContent(), "Standard");
    assert.ok((await page.locator("#map").boundingBox()).height <= mapMin + 1, "minimal leaves the map at least as big");
    // Details button goes to extended and back
    await page.locator("#light-more").click();
    assert.equal(await label.textContent(), "Extended");
    await page.locator("#light-more").click();
    assert.equal(await label.textContent(), "Standard");
  },

  async "send a sky photo: the upload link opens in a new tab"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    const link = page.getByRole("link", { name: "Send a sky photo" });
    assert.equal(await link.isVisible(), true);
    assert.equal(await link.getAttribute("href"), "https://www.dropbox.com/request/w9qyfhhkx9bqnb2c4g07");
    assert.equal(await link.getAttribute("target"), "_blank");
  },

  async "send a sky photo: the form sends the photo with the pin's place"(vp) {
    const sent = [];
    const { page } = await open(vp, { index: { ...freshIndex(), photo_upload: "https://upload.test/photo" } });
    await page.route("https://upload.test/photo", (r) => {
      sent.push(r.request().postDataBuffer().toString("latin1"));
      r.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: '{"ok":true}' });
    });
    await waitDots(page);
    assert.equal(await page.locator("#photo-hint").isVisible(), false, "no Dropbox-app hint when the form is used");
    await page.getByRole("link", { name: "Send a sky photo" }).click();
    const dlg = page.getByRole("dialog", { name: "Send a sky photo" });
    await dlg.waitFor();
    await dlg.getByRole("button", { name: "Send" }).click();
    assert.match(await page.locator("#pf-status").textContent(), /Choose a photo/);
    await page.locator("#pf-files").setInputFiles([{ name: "sky.jpg", mimeType: "image/jpeg", buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) }]);
    await page.locator("#pf-name").fill("Liz");
    await dlg.getByRole("button", { name: "Send" }).click();
    await page.waitForFunction(() => /Thank you/.test(document.getElementById("pf-status").textContent));
    assert.equal(sent.length, 1);
    const pinAt = await page.locator("#pf-pin-text").textContent();
    const [, lat, lon] = /\((-?[\d.]+), (-?[\d.]+)\)/.exec(pinAt);
    const field = (n) => (new RegExp(`name="${n}"\\r\\n\\r\\n([^\\r]*)`).exec(sent[0]) || [])[1];
    assert.equal((+field("lat")).toFixed(3), lat);
    assert.equal((+field("lon")).toFixed(3), lon);
    assert.equal(field("place"), "pin");
    assert.equal(field("name"), "Liz");
    assert.match(sent[0], /filename="sky.jpg"/);
  },

  async "send a sky photo: without the upload service, the link explains how to keep the location"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    assert.match(await page.locator("#photo-hint").textContent(), /Dropbox app/);
    assert.equal(await page.locator("#photo-dlg").isVisible(), false);
  },

  async "pro off (as now): everything free, Open-Meteo direct, OpenStreetMap detail"(vp) {
    const proLog = [];
    const { page } = await open(vp, { proLog });
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    assert.equal(await page.locator("#light-pro").isVisible(), false);
    assert.equal(await page.locator("#pro-link").isVisible(), false);
    assert.deepEqual(proLog, [], "no Pro server calls");
    assert.match(await page.locator(".leaflet-control-attribution").textContent(), /OpenStreetMap/);
  },

  async "pro on, no licence: the light check is offered, not run; free maps unchanged; no OSM tiles"(vp) {
    const proLog = [], meteoCalls = [];
    const { page, context, errors } = await open(vp, { index: proIndex(), proLog });
    page.on("request", (r) => { if (/open-meteo/.test(r.url())) meteoCalls.push(r.url()); });
    await waitDots(page);
    await page.waitForSelector('#map[data-light="locked"]', { timeout: 10000 });
    assert.equal(await page.locator("#light-pro").isVisible(), true);
    assert.match(await page.locator("#light-pro").innerText(), /Will the light reach you\?/);
    assert.equal(await page.getByRole("link", { name: "Start free trial" }).getAttribute("href"), "pro.html");
    assert.equal(await page.locator("#light-slider").isVisible(), false);
    assert.equal(await page.locator("#light-pano-btn").isVisible(), false);
    assert.equal(await page.locator(".leaflet-pin-pane .pin").count(), 1, "the free sun line and pin stay");
    assert.deepEqual(meteoCalls, [], "no forecast calls for locked users");
    assert.equal(await page.locator("#pro-link").isVisible(), true);
    assert.doesNotMatch(await page.locator(".leaflet-control-attribution").textContent(), /OpenStreetMap/);
    await page.evaluate(() => window.skyMap.setZoom(10, { animate: false }));
    assert.ok(await page.locator(".town").count() > 0, "our own labels stay at close zoom without tiles");
    assert.deepEqual(errors, []);
  },

  async "pro on, active licence: the light check runs through the Pro server with the key"(vp) {
    const proLog = [], meteoDirect = [];
    const { page, errors } = await open(vp, { index: proIndex(), proLog,
      init: () => { localStorage.setItem("skymap.units", "metric");
                    localStorage.setItem("skyfire.pro.key", "sf_0123456789abcdef0123456789abcdef_AAAAAAAAAAAAAAAAAAAAAA");
                    localStorage.setItem("skyfire.pro.status", JSON.stringify({ active: true, status: "active", checked: Date.now() })); } });
    page.on("request", (r) => { if (/api\.open-meteo\.com/.test(r.url())) meteoDirect.push(r.url()); });
    await waitDots(page);
    await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 });
    assert.equal(await page.locator("#light-pro").isVisible(), false);
    assert.ok(proLog.some((l) => l === "GET /forecast auth"), proLog.join(" | "));
    assert.deepEqual(meteoDirect, [], "never Open-Meteo directly when Pro is on");
    assert.deepEqual(errors, []);
  },

  async "pro on, expired licence: locked again"(vp) {
    const { page } = await open(vp, { index: proIndex(), proStatus: "canceled",
      init: () => { localStorage.setItem("skyfire.pro.key", "sf_0123456789abcdef0123456789abcdef_AAAAAAAAAAAAAAAAAAAAAA");
                    localStorage.setItem("skyfire.pro.status", JSON.stringify({ active: true, status: "active", checked: 0 })); } });
    await waitDots(page);
    await page.waitForSelector('#map[data-light="locked"]', { timeout: 10000 });
  },

  async "full screen fills the window"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    await page.locator("#btn-full").click();
    await page.waitForFunction(() => document.body.classList.contains("full"));
    assert.equal(await page.locator(".site-header").isVisible(), false);
    const box = await page.locator("#map").boundingBox();
    assert.ok(box.height > vp.height * 0.6, `map height ${box.height}`);   // the light-check panel and colour key stay below it
    assert.equal(await page.locator("#light-size-label").textContent(), "Minimal", "panel shrinks for full screen");
    await page.locator("#btn-full").click();
    await page.waitForFunction(() => !document.body.classList.contains("full"));
    assert.equal(await page.locator("#light-size-label").textContent(), "Standard", "and comes back after");
    assert.equal(await page.locator(".site-header").isVisible(), true);
  },

  async "no horizontal scroll"(vp) {
    const { page } = await open(vp);
    await waitDots(page);
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(sw <= vp.width, `scrollWidth ${sw} > ${vp.width}`);
    const mapH = (await page.locator("#map").boundingBox()).height;
    assert.ok(mapH >= 420, `map height ${mapH}`);
  },
};

const once = {
  async "pro page: coming soon when off; plans, checkout, activation and restore when on"() {
    let ctx = await browser.newContext({ viewport: PHONE }), page = await ctx.newPage();
    await serve(page);
    await page.goto(`${ORIGIN}/pro.html`);
    await page.locator("#soon").waitFor({ state: "visible" });
    await ctx.close();
    ctx = await browser.newContext({ viewport: PHONE }); page = await ctx.newPage();
    const errors = []; page.on("pageerror", (e) => errors.push(e));
    await serve(page, { index: proIndex() });
    await page.goto(`${ORIGIN}/pro.html`);
    await page.locator("#buy").waitFor({ state: "visible" });
    assert.equal(await page.locator("#p-month").textContent(), "$4.99");
    assert.match(await page.locator("#trial").textContent(), /7-day free trial/);
    await page.locator('.plan[data-plan="year"]').click();             // fake checkout returns straight to activation
    await page.locator("#mine").waitFor({ state: "visible", timeout: 5000 });
    assert.match(await page.locator("#msg").textContent(), /You're all set/);
    assert.equal(await page.locator("#mine-key").textContent(), PRO_KEY);
    assert.match(await page.locator("#mine-status").textContent(), /Free trial/);
    assert.equal(await page.evaluate(() => localStorage.getItem("skyfire.pro.key")), PRO_KEY);
    await page.locator("#forget").click();
    assert.equal(await page.evaluate(() => localStorage.getItem("skyfire.pro.key")), null);
    await page.fill("#r-email", "photo@example.com"); await page.fill("#r-key", "sf_wrong");
    await page.locator('#restore-form button[type="submit"]').click();
    await page.waitForFunction(() => /don't match/.test(document.querySelector("#msg").textContent));
    await page.fill("#r-key", PRO_KEY);
    await page.locator('#restore-form button[type="submit"]').click();
    await page.waitForFunction(() => /SkyFire Pro is on for this device/.test(document.querySelector("#msg").textContent));
    assert.deepEqual(errors, []);
    for (const f of ["terms.html", "privacy.html"]) assert.equal(await page.evaluate(async (u) => (await fetch(u)).status, f), 200);
    await ctx.close();
  },
  async "installable app manifest"() {
    const { page } = await open(PHONE);
    await waitDots(page);
    const href = await page.locator('link[rel="manifest"]').getAttribute("href");
    const m = await page.evaluate(async (h) => (await fetch(h)).json(), href);
    assert.equal(m.name, "SkyFire");
    assert.equal(m.display, "standalone");
    assert.equal(m.start_url, "./");
    const sizes = m.icons.map((i) => i.sizes + ":" + i.purpose);
    assert.ok(sizes.includes("192x192:any") && sizes.includes("512x512:any") && sizes.includes("512x512:maskable"), sizes);
    for (const icon of m.icons) {
      const res = await page.evaluate(async (src) => (await fetch(src)).status, icon.src);
      assert.equal(res, 200, icon.src);
    }
    for (const f of ["sw.js", "icons/apple-touch-icon.png", "icons/favicon-32.png"]) {
      assert.equal(await page.evaluate(async (src) => (await fetch(src)).status, f), 200, f);
    }
    assert.equal(await page.locator("#btn-install").isVisible(), false, "no install button on a computer until the browser offers it");
  },
  async "install page picks the right steps for each device"() {
    const devices = [
      ["Mozilla/5.0 (Linux; Android 15; SM-S908U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36", "#android", /Install app/],
      ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", "#ios", /Add to Home Screen/],
      ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36", "#desktop", /Scan this/],
    ];
    for (const [ua, id, text] of devices) {
      const context = await browser.newContext({ viewport: PHONE, userAgent: ua });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(e));
      await serve(page);
      await page.goto(`${ORIGIN}/install.html`);
      for (const other of ["#android", "#ios", "#desktop"]) {
        assert.equal(await page.locator(other).isVisible(), other === id, `${id}: ${other}`);
      }
      assert.match(await page.locator(id).innerText(), text);
      assert.equal(await page.locator("#android-app").isVisible(), id === "#android", "the app download shows on Android");
      if (id === "#android") {
        assert.equal(await page.getByRole("link", { name: "Download SkyFire for Android" }).getAttribute("href"),
          "https://github.com/JustMoosinAround/skyfire-map/releases/latest/download/skyfire.apk");
      }
      assert.equal(await page.getByRole("link", { name: "Open the map" }).getAttribute("href"), "./");
      assert.equal(await page.getByRole("link", { name: "Send feedback" }).getAttribute("href"), "https://www.ypsak.com/contact");
      assert.equal(await page.evaluate(async () => (await fetch("icons/install-qr.svg")).status), 200);
      assert.equal(await page.locator('link[rel="manifest"]').count(), 1);
      assert.deepEqual(errors, []);
      await context.close();
    }
    const sw = readFileSync(join(SITE, "sw.js"), "utf8");
    for (const f of ["install.html", "icons/install-qr.svg"]) assert.ok(sw.includes(`"${f}"`), `${f} cached for offline`);
  },
  async "install button on a phone explains the browser menu"() {
    const ua = "Mozilla/5.0 (Linux; Android 15; SM-S908U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
    const { page } = await open(PHONE, { context: { userAgent: ua } });
    await waitDots(page);
    const btn = page.locator("#btn-install");
    assert.equal(await btn.isVisible(), true);
    await btn.click();
    assert.match(await page.locator("#map-note").textContent(), /Tap ⋮, then “Install app”/);
  },

  async "no horizontal scroll at 320 px"() {
    const { page } = await open({ width: 320, height: 700 });
    await waitDots(page);
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(sw <= 320, `scrollWidth ${sw}`);
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, "phone-320.png") });
  },
  async "screenshots"() {
    mkdirSync(SHOTS, { recursive: true });
    for (const [name, vp, scheme] of [["phone", PHONE, "light"], ["desktop", DESKTOP, "light"],
      ["phone-dark", PHONE, "dark"]]) {
      const { page } = await open(vp, { context: { colorScheme: scheme } });
      await waitDots(page);
      await page.screenshot({ path: join(SHOTS, `${name}.png`) });
      if (name === "phone") { await page.waitForSelector('#map[data-light="ready"]', { timeout: 10000 }).catch(() => {}); await page.screenshot({ path: join(SHOTS, "phone-full.png"), fullPage: true }); }
    }
  },
};

browser = await chromium.launch();
let failed = 0, passed = 0;
const ONLY = process.env.ONLY;   // optional substring filter on case names
async function run(name, fn) {
  if (ONLY && !name.includes(ONLY)) return;
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e.message).split("\n").join("\n     ")}`); }
  finally { for (const c of browser.contexts()) await c.close(); }
}
for (const [name, fn] of Object.entries(cases)) {
  for (const vp of [PHONE, DESKTOP]) await run(`${name} @${vp.width}x${vp.height}`, () => fn(vp));
}
for (const [name, fn] of Object.entries(once)) await run(name, fn);
await browser.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
