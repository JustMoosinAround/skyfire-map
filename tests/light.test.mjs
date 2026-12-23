// Unit tests for the light check engine. Run: node public_site/tests/light.test.mjs
import { createRequire } from "node:module";
import assert from "node:assert/strict";
const require = createRequire(import.meta.url);
const FILE = require.resolve("../site/lightcheck.js");
const L = require(FILE);
/** The engine as a page that was just opened: nothing downloaded yet. */
function freshEngine() { delete require.cache[FILE]; return require(FILE); }

const ANC = [61.2181, -149.9003];
const SUNSET = "2026-11-21T01:20:00Z";   // Fri Nov 20, ~4:10 PM AKST
let passed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

// A forecast with the same cover everywhere, or a bank of low cloud between two distances along the sunset ray.
function forecastWith(coverFn, nodes) {
  const f = new L.Forecast();
  const times = [];
  for (let h = 0; h < 48; h++) times.push(new Date(Date.parse("2026-11-20T00:00:00Z") + h * 3600e3).toISOString().slice(0, 16));
  for (const [lat, lon] of nodes) {
    const hourly = { time: times };
    for (const m of L.MODELS) for (const layer of ["low", "mid", "high"]) {
      hourly[`cloud_cover_${layer}_${m}`] = times.map(() => coverFn(lat, lon, layer, m));
    }
    f.add(lat, lon, { hourly });
  }
  return f;
}
const ev = L.sunEvent(ANC[0], ANC[1], SUNSET, false);
const nodes = L.nodesFor(ANC[0], ANC[1], ev.az - 8, ev.az + 30);

test("sunset from Anchorage on Nov 20 is about 4:10 PM toward the SW", () => {
  const local = new Date(ev.ms).toLocaleTimeString("en-US", { timeZone: "America/Anchorage", hour: "numeric", minute: "2-digit" });
  assert.match(local, /^4:(0\d|1\d) PM$/, local);
  assert.ok(ev.az > 210 && ev.az < 235, ev.az);
});

test("at the horizon the layers meet the ray at the Clouds-Horizon-Distance ranges", () => {
  const st = L.layerStretches(0, 10);
  const by = Object.fromEntries(st.map((s) => [s.layer, s]));
  assert.ok(by.low.from < 15 && by.low.to > 160 && by.low.to < 190, JSON.stringify(by.low));
  assert.ok(by.mid.from > 160 && by.mid.to > 290 && by.mid.to < 330, JSON.stringify(by.mid));
  assert.ok(by.high.from > 290 && by.high.to > 380, JSON.stringify(by.high));
});

test("a higher sun climbs through the layers sooner", () => {
  const low0 = L.layerStretches(0, 10)[0].to, low2 = L.layerStretches(2, 10)[0].to;
  assert.ok(low2 < low0 / 2, `${low2} vs ${low0}`);
});

test("clear sky: nothing blocking until the sun sets", () => {
  const f = forecastWith(() => 0, nodes);
  const tl = L.timeline(f, ANC[0], ANC[1], ...L.windowFor(ev, false, ANC[0], ANC[1]), "auto", 10);
  const before = tl.filter((x) => x.ms < ev.ms - 3 * 60000), after = tl.filter((x) => x.ms > ev.ms + 3 * 60000);
  assert.ok(before.every((x) => x.state === "clear"), "clear before sunset");
  assert.ok(after.every((x) => x.state === "twilight" || x.state === "dark"), "clear twilight, then dark");
  assert.equal(tl[tl.length - 1].state, "dark", "the timeline runs until dark");
  const s = L.summary(tl, false);
  assert.ok(Math.abs(s.edge - ev.ms) <= 3 * 60000, "last light at sunset");
});

test("a low bank 100-140 km toward the sun blocks the light near sunset, and says where", () => {
  const far = (lat, lon) => {
    const dLat = (lat - ANC[0]) * 111, dLon = (lon - ANC[1]) * 111 * Math.cos(ANC[0] * Math.PI / 180);
    return Math.hypot(dLat, dLon);
  };
  const f = forecastWith((lat, lon, layer) => (layer === "low" && far(lat, lon) > 100 && far(lat, lon) < 140 ? 100 : 0), nodes);
  const m = L.minute(f, ANC[0], ANC[1], ev.ms - 5 * 60000, "auto", 10);
  assert.equal(m.state, "blocked");
  assert.equal(m.by, "low");
  assert.ok(m.at > 85 && m.at < 155, m.at);
  // An hour earlier the sun is higher: the ray is above 2 km long before 100 km, so the bank is under it.
  const early = L.minute(f, ANC[0], ANC[1], ev.ms - 85 * 60000, "auto", 10);
  assert.ok(early.alt > 1.5, early.alt);
  assert.notEqual(early.state, "blocked");
});

test("models: Auto blends with the European model counting double; each model can be picked", () => {
  const f = forecastWith((lat, lon, layer, m) => (layer === "mid" ? { ecmwf_ifs025: 20, gfs_seamless: 100, icon_seamless: 100 }[m] : 0), nodes);
  const t = ev.ms - 5 * 60000;
  assert.equal(L.minute(f, ANC[0], ANC[1], t, "ecmwf_ifs025", 10).state, "clear");
  assert.equal(L.minute(f, ANC[0], ANC[1], t, "gfs_seamless", 10).state, "blocked");
  // (20*2 + 100 + 100) / 4 = 60: between PARTIAL and BLOCK
  assert.equal(L.minute(f, ANC[0], ANC[1], t, "auto", 10).state, "partial");
  assert.deepEqual(f.models(), L.MODELS);
});

test("no forecast data is 'unknown', never clear", () => {
  const f = new L.Forecast();
  assert.equal(L.minute(f, ANC[0], ANC[1], ev.ms - 20 * 60000, "auto", 10).state, "unknown");
});

test("fetch builds Open-Meteo requests in batches and parses them", async () => {
  const urls = [];
  const fake = (url) => {
    urls.push(url);
    const n = new URL(url).searchParams.get("latitude").split(",").length;
    const entry = { hourly: { time: ["2026-11-20T00:00", "2026-11-20T01:00"],
      ...Object.fromEntries(L.MODELS.flatMap((m) => ["low", "mid", "high"].map((l) => [`cloud_cover_${l}_${m}`, [10, 20]]))) } };
    return Promise.resolve({ ok: true, json: () => Promise.resolve(n === 1 ? entry : Array(n).fill(entry)) });
  };
  const many = Array.from({ length: 150 }, (_, i) => [60 + i * 0.25 % 5, -150]);
  const f = await L.fetchForecast(many, "2026-11-20T23:00:00Z", fake);
  assert.equal(urls.length, 2);
  const q = new URL(urls[0]).searchParams;
  assert.equal(q.get("hourly"), "cloud_cover_low,cloud_cover_mid,cloud_cover_high,precipitation");
  assert.equal(q.get("models"), "ecmwf_ifs025,gfs_seamless,icon_seamless");
  assert.equal(q.get("start_date"), "2026-11-20");
  assert.equal(q.get("end_date"), "2026-11-21");
  assert.ok(Object.keys(f.nodes).length > 0);
});

test("the window runs from 90 min before sunset until dark (sun 12° down)", () => {
  const w = L.windowFor(ev, false, ANC[0], ANC[1]);
  assert.equal(w[0], ev.ms - 90 * 60000);
  const end = L.apparent(L.sunPos(w[1], ANC[0], ANC[1]).alt);
  assert.ok(end < -11.5 && end > -13, end);
  assert.ok(w[1] - ev.ms > 60 * 60000, "well over an hour of twilight in November");
  const r = L.windowFor(L.sunEvent(ANC[0], ANC[1], "2026-11-21T18:00:00Z", true), true, ANC[0], ANC[1]);
  assert.ok(L.apparent(L.sunPos(r[0], ANC[0], ANC[1]).alt) < -11.5, "sunrise window starts at dark");
});

test("afterglow: high cloud stays lit after sunset, low cloud goes dark first", () => {
  const high = forecastWith((lat, lon, layer) => (layer === "high" ? 100 : 0), nodes);
  const low = forecastWith((lat, lon, layer) => (layer === "low" ? 100 : 0), nodes);
  const sunDown = (deg) => {   // first minute after sunset with the sun at least `deg` down
    for (let k = 1; k < 200; k++) { const t = ev.ms + k * 60000; if (L.apparent(L.sunPos(t, ANC[0], ANC[1]).alt) < -deg) return t; }
  };
  const a1 = L.minute(high, ANC[0], ANC[1], sunDown(1), "auto", 10);
  assert.equal(a1.state, "afterglow");
  assert.equal(a1.by, "high");
  assert.ok(a1.at < 25, "overhead at first");
  const a5 = L.minute(high, ANC[0], ANC[1], sunDown(5), "auto", 10);
  assert.equal(a5.state, "afterglow");
  assert.ok(a5.at > 100, `only clouds toward the sun later (${a5.at} km)`);
  assert.equal(L.minute(high, ANC[0], ANC[1], sunDown(9), "auto", 10).state, "twilight");
  assert.equal(L.minute(low, ANC[0], ANC[1], sunDown(0.8), "auto", 10).state, "afterglow", "low cloud tops lit just after sunset");
  assert.equal(L.minute(low, ANC[0], ANC[1], sunDown(4.5), "auto", 10).state, "twilight", "low cloud is in shadow once the sun is ~4° down");
  assert.equal(L.minute(high, ANC[0], ANC[1], sunDown(12.2), "auto", 10).state, "dark");
  const sum = L.summary(L.timeline(high, ANC[0], ANC[1], ...L.windowFor(ev, false, ANC[0], ANC[1]), "auto", 10), false);
  assert.ok(sum.minutesGlow > 15 && sum.glowEdge > ev.ms && sum.dark > sum.glowEdge, JSON.stringify(sum));
});

test("the Earth's shadow is highest overhead and drops toward the sun", () => {
  assert.equal(L.shadowHeight(0, 0), 0);
  const over = L.shadowHeight(0, 3), far = L.shadowHeight(200, 3);
  assert.ok(over > 7000 && over < 9000, over);
  assert.ok(far < over / 3, far);
  assert.equal(L.shadowHeight(400, 3), 0, "beyond the terminator the sun is still up");
});

function terrainWith(fn) {
  const azs = [], dists = [];
  for (let a = ev.az - 10; a <= ev.az + 4; a += 2) azs.push(a);
  for (let d = L.PROFILE_STEP_KM; d <= L.MAX_KM; d += L.PROFILE_STEP_KM) dists.push(d);
  return new L.Terrain(fn(0), azs, dists, azs.map(() => dists.map((d) => fn(d))));
}

test("flat ground at sea level changes nothing before sunset", () => {
  const f = forecastWith(() => 0, nodes);
  const t = terrainWith(() => 0);
  const m = L.minute(f, ANC[0], ANC[1], ev.ms - 20 * 60000, "auto", 10, t);
  assert.equal(m.state, "clear");
  assert.equal(L.minute(f, ANC[0], ANC[1], ev.ms + 8 * 60000, "auto", 10, t).state, "twilight");
});

test("a 1500 m ridge 30-40 km toward the sun hides a low sun, not a high one", () => {
  const f = forecastWith(() => 0, nodes);
  const t = terrainWith((d) => (d >= 30 && d <= 40 ? 1500 : 0));
  const low = L.minute(f, ANC[0], ANC[1], ev.ms - 10 * 60000, "auto", 10, t);
  assert.equal(low.state, "hills");
  assert.ok(low.at >= 24 && low.at <= 32, low.at);   // terrain sampled every 5 km
  const sum = L.summary(L.timeline(f, ANC[0], ANC[1], ...L.windowFor(ev, false, ANC[0], ANC[1]), "auto", 10, t), false);
  assert.ok(sum.edge < ev.ms - 15 * 60000, "the sun goes behind the ridge well before sunset");
});

test("hills nearer than a cloud bank win; a bank nearer than the hills wins", () => {
  const bankAt = (lo, hi) => (lat, lon, layer) => {
    const d = Math.hypot((lat - ANC[0]) * 111, (lon - ANC[1]) * 111 * Math.cos(ANC[0] * Math.PI / 180));
    return layer === "low" && d > lo && d < hi ? 100 : 0;
  };
  const ridge = terrainWith((d) => (d >= 60 && d <= 70 ? 3000 : 0));
  const t = ev.ms - 10 * 60000;
  assert.equal(L.minute(forecastWith(bankAt(100, 140), nodes), ANC[0], ANC[1], t, "auto", 10, ridge).state, "hills");
  const near = L.minute(forecastWith(bankAt(10, 40), nodes), ANC[0], ANC[1], t, "auto", 10, ridge);
  assert.equal(near.state, "blocked");
  assert.equal(near.by, "low");
});

test("terrain profiles: Open-Meteo elevation requests in batches of 100", async () => {
  const urls = [];
  const fake = (url) => {
    urls.push(url);
    const n = new URL(url).searchParams.get("latitude").split(",").length;
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ elevation: Array(n).fill(120) }) });
  };
  const t = await L.fetchProfiles(ANC[0], ANC[1], ev.az - 4, ev.az + 4, fake);
  assert.ok(urls.every((u) => u.startsWith("https://api.open-meteo.com/v1/elevation?latitude=")));
  assert.ok(urls.length >= 2 && urls.length <= 10, urls.length);
  assert.equal(t.ground, 120);
  assert.equal(t.at(ev.az, 50), 120);
  assert.equal(t.at(ev.az, 1.5), 120);
});

test("downloads go one at a time, retry on Open-Meteo's per-minute limit, and report its reason", async () => {
  let inFlight = 0, most = 0, calls = 0;
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realTimeout(fn, 0);   // skip the 20 s pause
  try {
    const fake = (url) => {
      calls++; inFlight++; most = Math.max(most, inFlight);
      const n = new URL(url).searchParams.get("latitude").split(",").length;
      const limited = calls === 1;
      return new Promise((r) => realTimeout(r, 5)).then(() => {
        inFlight--;
        return { ok: !limited, status: limited ? 429 : 200,
          json: () => Promise.resolve(limited ? { error: true, reason: "Minutely API request limit exceeded" } : { elevation: Array(n).fill(0) }) };
      });
    };
    await freshEngine().fetchProfiles(ANC[0], ANC[1], ev.az - 4, ev.az + 4, fake);
    assert.equal(most, 1, "one request at a time");
    assert.ok(calls >= 2, "retried after the 429");
    const bad = () => Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ error: true, reason: "Latitude must be in range of -90 to 90°" }) });
    await assert.rejects(freshEngine().fetchForecast([[61, -150]], "2026-11-20T23:00:00Z", bad), /Latitude must be in range/);
  } finally { globalThis.setTimeout = realTimeout; }
});

test("terrain asks for few points", async () => {
  let points = 0;
  const fake = (url) => {
    const n = new URL(url).searchParams.get("latitude").split(",").length; points += n;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ elevation: Array(n).fill(0) }) });
  };
  await L.fetchProfiles(ANC[0], ANC[1], ev.az - 8, ev.az + 4, fake);
  assert.ok(points <= 220, points);   // incl. 100 km behind you for the Section view
});

test("summer: the sunset arc through north doesn't wrap the wrong way", () => {
  const ev = L.sunEvent(ANC[0], ANC[1], "2026-06-21T07:40:00Z", false);
  const w = L.windowFor(ev, false, ANC[0], ANC[1]);
  const r = L.azRange(ANC[0], ANC[1], w[0], w[1], 2);
  assert.ok(r[1] - r[0] < 90 && r[1] > 360, r.join(".."));
  assert.ok(L.nodesFor(ANC[0], ANC[1], r[0], r[1]).length < 400);
});

// ---- alpenglow: does the sun's light get to a mountain crest? -------------------------------------------
const kmFrom = (lat, lon) => Math.hypot((lat - ANC[0]) * 111, (lon - ANC[1]) * 111 * Math.cos(ANC[0] * Math.PI / 180));
const crest = (f, h, alt, elevAt, beside) => L.lightAt(f, ANC[0], ANC[1], h, ev.az, alt, ev.ms, "auto", elevAt || (() => null), beside);

test("a crest under a clear sky with nothing in the way is lit, also just after sunset", () => {
  const f = forecastWith(() => 0, nodes);
  assert.equal(crest(f, 1500, 1, () => 0), 1);
  assert.equal(crest(f, 1500, 0), 1, "no terrain known: nothing in the way");
  assert.ok(L.shadowHeight(0, 1) < 1500);
  assert.equal(crest(f, 1500, -1, () => 0), 1, "above the Earth's shadow, over the sea");
});

test("cloud between the crest and the sun keeps the light off it", () => {
  const bank = (cover) => forecastWith((lat, lon, layer) => (layer === "low" && kmFrom(lat, lon) > 80 && kmFrom(lat, lon) < 140 ? cover : 0), nodes);
  assert.equal(crest(bank(100), 500, 0), 0, "a thick bank 110 km out, the ray 1.3 km up there");
  assert.equal(crest(bank(55), 500, 0), 0.5, "broken cloud lets some through");
  assert.equal(crest(bank(100), 500, 5), 1, "a higher sun shines over it");
  assert.equal(crest(bank(100), 3500, 0), 1, "a high summit sees over it");
});

test("a higher range toward the sun shades the crest", () => {
  const f = forecastWith(() => 0, nodes), range = (lat, lon) => (kmFrom(lat, lon) > 10 && kmFrom(lat, lon) < 15 ? 2000 : 0);
  assert.equal(crest(f, 800, 1, range), 0);
  assert.equal(crest(f, 800, 8, range), 1, "a higher sun clears it");
  assert.equal(crest(f, 2500, 1, range), 1, "a higher crest looks over it");
});

test("where the crest's own path wasn't downloaded, the pin's ray beside it stands in", () => {
  const f = forecastWith((lat, lon, layer) => (layer === "low" && kmFrom(lat, lon) > 80 && kmFrom(lat, lon) < 140 ? 100 : 0), nodes);
  const east = [61.5, -140];   // far outside the downloaded fan
  const at = (beside) => L.lightAt(f, east[0], east[1], 500, ev.az, 0, ev.ms, "auto", () => null, beside);
  assert.equal(at((km) => L.dest(ANC[0], ANC[1], ev.az, km)), 0);
  assert.equal(at(null), 1, "nothing known: nothing in the way");
});

// ---- downloads: Open-Meteo's free limit is 600 calls a minute and every point counts ------------------

/** A fake Open-Meteo that notes the points it was asked for. */
function meteoCounter() {
  const asked = [];
  const fetch = (url) => {
    const q = new URL(url).searchParams, lats = q.get("latitude").split(","), lons = q.get("longitude").split(",");
    lats.forEach((la, i) => asked.push(la + "," + lons[i]));
    if (url.includes("/elevation")) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ elevation: lats.map(() => 700) }) });
    const time = [q.get("start_date") + "T00:00", q.get("end_date") + "T23:00"];
    const entry = { hourly: { time, ...Object.fromEntries(L.MODELS.flatMap((m) => ["low", "mid", "high"].map((l) => [`cloud_cover_${l}_${m}`, [30, 30]]))) } };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(lats.length === 1 ? entry : lats.map(() => entry)) });
  };
  return { asked, fetch, take: () => asked.splice(0) };
}
const DAY = "2026-11-20T23:00:00Z";

test("a second check downloads only the points it doesn't have yet", async () => {
  const E = freshEngine(), net = meteoCounter();
  await E.fetchForecast([[61, -150], [61, -149.75]], DAY, net.fetch);
  assert.equal(net.take().length, 2);
  const again = await E.fetchForecast([[61, -150], [61, -149.75]], DAY, net.fetch);
  assert.deepEqual(net.take(), [], "same points: no download");
  assert.equal(again.nodeCover("61.00,-150.00", "low", Date.parse("2026-11-20T12:00:00Z"), "auto"), 30, "but still a full forecast");
  const moved = await E.fetchForecast([[61, -149.75], [61, -149.5]], DAY, net.fetch);
  assert.deepEqual(net.take(), ["61,-149.5"]);
  assert.deepEqual(Object.keys(moved.nodes).sort(), ["61.00,-149.50", "61.00,-149.75"]);
});

test("kept points are for that day only, and for an hour", async () => {
  const E = freshEngine(), net = meteoCounter(), realNow = Date.now;
  try {
    await E.fetchForecast([[61, -150]], DAY, net.fetch);
    net.take();
    await E.fetchForecast([[61, -150]], "2026-11-21T18:00:00Z", net.fetch);
    assert.equal(net.take().length, 1, "another day");
    Date.now = () => realNow() + 59 * 60000;
    await E.fetchForecast([[61, -150]], DAY, net.fetch);
    assert.equal(net.take().length, 0, "59 minutes later");
    Date.now = () => realNow() + 61 * 60000;
    await E.fetchForecast([[61, -150]], DAY, net.fetch);
    assert.equal(net.take().length, 1, "61 minutes later: a newer forecast may be out");
  } finally { Date.now = realNow; }
});

test("the Pro server's points and the free ones are kept apart", async () => {
  const E = freshEngine(), net = meteoCounter();
  await E.fetchForecast([[61, -150]], DAY, net.fetch);
  E.configure({ forecast: "https://pro.test/forecast", elevation: "https://pro.test/elevation" });
  await E.fetchForecast([[61, -150]], DAY, net.fetch);
  assert.equal(net.asked.length, 2);
});

test("a check nobody is waiting for any more stops downloading, and keeps what it got", async () => {
  const E = freshEngine(), net = meteoCounter();
  const pts = Array.from({ length: 250 }, (_, i) => [55 + (i % 25) * 0.25, -160 + Math.floor(i / 25) * 0.25]);
  await assert.rejects(E.fetchForecast(pts, DAY, net.fetch, () => net.asked.length < 100), /moved/);
  assert.equal(net.take().length, 100, "one batch of three");
  await E.fetchForecast(pts, DAY, net.fetch);
  assert.equal(net.take().length, 150, "only the rest");
});

test("terrain the app already has is never downloaded; the rest is, once", async () => {
  const E = freshEngine(), net = meteoCounter();
  const all = await E.fetchProfiles(ANC[0], ANC[1], ev.az - 4, ev.az + 4, net.fetch, () => 100);
  assert.deepEqual(net.take(), [], "all inside the app's own terrain");
  assert.equal(all.ground, 100);
  assert.equal(all.at(ev.az, 120), 100);
  assert.equal(all.at(ev.az, -40), 100, "behind you too");
  const west = (lat, lon) => (lon < -153.3 ? null : 100);   // the app's terrain ends at 153.3° W
  const part = await E.fetchProfiles(ANC[0], ANC[1], ev.az - 4, ev.az + 4, net.fetch, west);
  const asked = net.take();
  assert.ok(asked.length > 0 && asked.length < 100, asked.length);
  assert.ok(asked.every((p) => +p.split(",")[1] < -153.3), "only points outside it");
  assert.equal(part.at(ev.az, 60), 100);
  assert.equal(part.at(ev.az, 300), 700, "downloaded beyond it");
  await E.fetchProfiles(ANC[0], ANC[1], ev.az - 4, ev.az + 4, net.fetch, west);
  assert.deepEqual(net.take(), [], "the ground doesn't change: kept");
});

test("a per-minute limit is waited out; an hourly or daily one is reported at once", async () => {
  const realTimeout = globalThis.setTimeout, waits = [];
  globalThis.setTimeout = (fn, ms) => { waits.push(ms); return realTimeout(fn, 0); };
  try {
    const limited = (reason, times) => {
      const net = meteoCounter(); let n = 0;
      return Object.assign((url) => (n++ < times
        ? Promise.resolve({ ok: false, status: 429, json: () => Promise.resolve({ error: true, reason }) }) : net.fetch(url)), { calls: () => n });
    };
    const minute = limited("Minutely API request limit exceeded. Please try again in one minute.", 3);
    await freshEngine().fetchForecast([[61, -150]], DAY, minute);
    assert.ok(waits.reduce((a, b) => a + b, 0) >= 60000, `waited a full minute: ${waits}`);
    const hour = limited("Hourly API request limit exceeded. Please try again in the next hour.", 99);
    await assert.rejects(freshEngine().fetchForecast([[61, -150]], DAY, hour), /Hourly/);
    assert.equal(hour.calls(), 1);
    const day = limited("Daily API request limit exceeded. Please try again tomorrow.", 99);
    await assert.rejects(freshEngine().fetchForecast([[61, -150]], DAY, day), /Daily/);
    assert.equal(day.calls(), 1);
  } finally { globalThis.setTimeout = realTimeout; }
});

test("a pin needs a modest number of forecast points", () => {
  assert.ok(nodes.length < 450, nodes.length);
  console.log("     forecast points for one pin:", nodes.length);
});

let failed = 0;
for (const [name, fn] of queue) {
  try { await fn(); passed++; console.log("ok  ", name); }
  catch (e) { failed++; console.log("FAIL", name, "\n    ", e.message); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
