/* SkyFire light check: will the sun's light reach your spot, minute by minute?
 *
 * For each minute around sunrise or sunset, follow the sun's ray from the pin toward the sun. Because the Earth
 * curves away, the ray climbs: it passes through the low cloud layer first, then mid, then high. If a layer has a
 * thick bank where the ray crosses it, the light is blocked. (The Clouds-Horizon-Distance idea, run per minute.)
 *
 * Pure functions plus one fetch; no DOM. Exposed as window.SkyLight (and module.exports for tests).
 */
(function (root) {
  "use strict";

  var R_KM = 6371, RAD = Math.PI / 180, K = 0.13;          // Earth radius; standard refraction coefficient
  var GRID = 0.25;                                          // forecast grid step (degrees), as in SkyFire
  // Cloud layers by height (m), following the models' pressure levels (~800 and ~450 hPa).
  var LAYERS = [
    { id: "low", label: "Low clouds", bottom: 0, top: 2000 },
    { id: "mid", label: "Mid clouds", bottom: 2000, top: 6500 },
    { id: "high", label: "High clouds", bottom: 6500, top: 11000 },
  ];
  var MAX_KM = 400;          // furthest the ray is followed (the high layer meets the horizon ~300-380 km out)
  var NEAR_KM = 150;         // forecast nodes are blended (4 around each sample) this far out; nearest one beyond
  var STEP_KM = 10;          // ray sample spacing
  var BLOCK = 70, PARTIAL = 40;   // cover (%) along a layer's stretch: blocks / thins the light
  var MODELS = ["ecmwf_ifs025", "gfs_seamless", "icon_seamless"];
  var MODEL_NAMES = { auto: "Auto", ecmwf_ifs025: "European", gfs_seamless: "US", icon_seamless: "German" };
  var WEIGHTS = { ecmwf_ifs025: 2, gfs_seamless: 1, icon_seamless: 1 };   // Auto blend, as in SkyFire's %
  var API = "https://api.open-meteo.com/v1/forecast";
  var ELEV_API = "https://api.open-meteo.com/v1/elevation";   // 90 m Copernicus DEM, up to 100 points a call
  // Open-Meteo's free tier counts every point (600 a minute per user), so terrain is sampled sparingly:
  // three profiles across the window's azimuths, every 5 km out to 300 km (~180 points).
  var PROFILE_STEP_KM = 5, PROFILE_MAX_KM = 300, PROFILES = 3;
  var HIGHEST_M = 6200;   // nothing on the ground is higher (Denali)
  var BEHIND_KM = 100;   // the Section view also shows this far behind you

  // ---- sun -------------------------------------------------------------------------------------
  function sunPos(ms, lat, lon) {   // low-precision solar position (~0.1°); alt is geometric
    var n = (ms - 946728000000) / 86400000;
    var L0 = (280.460 + 0.9856474 * n) % 360, g = ((357.528 + 0.9856003 * n) % 360) * RAD;
    var lam = (L0 + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RAD, eps = (23.439 - 0.0000004 * n) * RAD;
    var ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam)), dec = Math.asin(Math.sin(eps) * Math.sin(lam));
    var gmst = (18.697374558 + 24.06570982441908 * n) % 24;
    var H = (gmst * 15 + lon) * RAD - ra, la = lat * RAD;
    var alt = Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(H));
    var az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(la) - Math.tan(dec) * Math.cos(la)) / RAD + 180;
    return { alt: alt / RAD, az: (az + 360) % 360 };
  }
  // Refraction lifts the sun near the horizon (Bennett's formula, degrees).
  function apparent(alt) { return alt + 1.02 / Math.tan((alt + 10.3 / (alt + 5.11)) * RAD) / 60; }

  // Sunrise or sunset nearest `iso` (within ±4 h) at a spot: { ms, az } or null.
  function sunEvent(lat, lon, iso, rising) {
    var t0 = Date.parse(iso), best = null;
    var h = function (m) { return sunPos(t0 + m * 60000, lat, lon).alt + 0.833; };
    var prev = h(-240);
    for (var m = -240; m < 240; m++) {
      var next = h(m + 1);
      if ((rising ? prev < 0 && next >= 0 : prev > 0 && next <= 0) && (best === null || Math.abs(m) < Math.abs(best))) {
        best = m + prev / (prev - next);
      }
      prev = next;
    }
    if (best === null) return null;
    var ms = t0 + best * 60000;
    return { ms: ms, az: sunPos(ms, lat, lon).az };
  }

  // ---- geometry --------------------------------------------------------------------------------
  function dest(lat, lon, az, km) {
    var d = km / R_KM, la = lat * RAD, lo = lon * RAD, b = az * RAD;
    var la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(b));
    var lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
    return [la2 / RAD, lo2 / RAD];
  }
  // Height (m above sea level) of the sun's ray `km` from the observer, the sun at apparent altitude `alt`.
  function rayHeight(km, altDeg, eyeM) {
    var d = km * 1000;
    return eyeM + d * Math.tan(altDeg * RAD) + d * d * (1 - K) / (2 * R_KM * 1000);
  }
  // Distance (km) where the ray reaches height h (or null if it never does within MAX_KM).
  function distanceAt(h, altDeg, eyeM) {
    if (rayHeight(0, altDeg, eyeM) >= h) return 0;
    var lo = 0, hi = MAX_KM;
    if (rayHeight(hi, altDeg, eyeM) < h) return null;
    for (var i = 0; i < 40; i++) { var mid = (lo + hi) / 2; if (rayHeight(mid, altDeg, eyeM) < h) lo = mid; else hi = mid; }
    return hi;
  }
  // The stretch of the ray inside each cloud layer: [{layer, from, to}] in km (to may be MAX_KM).
  function layerStretches(altDeg, eyeM) {
    var out = [];
    LAYERS.forEach(function (L) {
      var a = distanceAt(Math.max(L.bottom, eyeM), altDeg, eyeM);
      if (a === null) return;
      var b = distanceAt(L.top, altDeg, eyeM);
      out.push({ layer: L.id, from: a, to: b === null ? MAX_KM : b });
    });
    return out;
  }

  // ---- forecast ---------------------------------------------------------------------------------
  // The sun's azimuths over a window as an unwrapped [from, to] (to may pass 360: summer sunsets swing
  // through north), padded by `pad` degrees.
  function azRange(lat, lon, from, to, pad) {
    var first = sunPos(from, lat, lon).az, lo = 0, hi = 0;
    for (var t = from; t <= to + 1; t += 10 * 60000) {
      var d = ((sunPos(Math.min(t, to), lat, lon).az - first + 540) % 360) - 180;
      lo = Math.min(lo, d); hi = Math.max(hi, d);
    }
    pad = pad == null ? 2 : pad;
    return [first + lo - pad, first + hi + pad];
  }
  function node(v) { return Math.round(v / GRID) * GRID; }
  // Every forecast grid node needed to read cloud along the rays for azimuths az0..az1.
  function nodesFor(lat, lon, az0, az1) {
    var seen = {}, out = [];
    var add = function (q) {
      var key = q[0].toFixed(2) + "," + q[1].toFixed(2);
      if (!seen[key]) { seen[key] = 1; out.push([+q[0].toFixed(2), +q[1].toFixed(2)]); }
    };
    var span = ((az1 - az0) + 360) % 360, n = Math.max(1, Math.ceil(span / 2));
    for (var i = 0; i <= n; i++) {
      var az = az0 + span * i / n;
      for (var d = 0; d <= MAX_KM; d += STEP_KM) {
        var p = dest(lat, lon, az, d);
        if (d > NEAR_KM) { add([Math.round(p[0] / GRID) * GRID, Math.round(p[1] / GRID) * GRID]); continue; }   // far: nearest node
        var la0 = Math.floor(p[0] / GRID) * GRID, lo0 = Math.floor(p[1] / GRID) * GRID;
        [[la0, lo0], [la0 + GRID, lo0], [la0, lo0 + GRID], [la0 + GRID, lo0 + GRID]].forEach(add);
      }
    }
    var back = az0 + span / 2 + 180;   // behind you, for the Section view
    for (var b = STEP_KM; b <= BEHIND_KM; b += STEP_KM) {
      var q = dest(lat, lon, back, b), qa = Math.floor(q[0] / GRID) * GRID, qo = Math.floor(q[1] / GRID) * GRID;
      [[qa, qo], [qa + GRID, qo], [qa, qo + GRID], [qa + GRID, qo + GRID]].forEach(function (c) {
        var key = c[0].toFixed(2) + "," + c[1].toFixed(2);
        if (!seen[key]) { seen[key] = 1; out.push([+c[0].toFixed(2), +c[1].toFixed(2)]); }
      });
    }
    return out;
  }

  // GET JSON from Open-Meteo, one batch after another (not all at once). The free per-minute limit is waited
  // out (a minute, in three tries); an hourly or daily one isn't. Errors carry Open-Meteo's own reason.
  // `wanted` (optional) says whether anyone still waits for the answer: if not, nothing more is asked.
  var RETRY_MS = 20000, RETRIES = 3;
  function stillWanted(wanted) { if (wanted && !wanted()) throw new Error("The pin has moved on"); }
  function getJson(url, fetchFn, wanted) {
    var attempt = function (n) {
      stillWanted(wanted);
      return fetchFn(url).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (r.ok) return j;
          var reason = String((j && (j.reason || j.error)) || "");
          if (r.status === 429 && n < RETRIES && !/hour|daily|today|tomorrow/i.test(reason)) {
            return new Promise(function (res) { setTimeout(res, RETRY_MS); }).then(function () { return attempt(n + 1); });
          }
          var e = new Error((j && j.reason) || ("HTTP " + r.status));
          e.status = r.status;
          throw e;
        });
      });
    };
    return attempt(0);
  }
  // Ask for points in batches of 100: `url(batch)` makes the address, `got(batch, json)` takes each answer.
  function inBatches(points, url, got, fetchFn, wanted) {
    var batches = [];
    for (var i = 0; i < points.length; i += 100) batches.push(points.slice(i, i + 100));
    return batches.reduce(function (chain, b) {
      return chain.then(function () { return getJson(url(b), fetchFn, wanted).then(function (j) { got(b, j); }); });
    }, Promise.resolve());
  }

  // What was already downloaded, so moving the pin a little, or going back and forth between sunrise and
  // sunset, only asks for the points still missing: every point counts toward 600 calls a minute.
  // Forecast points are kept for an hour (the models update every few hours), ground heights for good.
  var KEEP_MS = 3600000, KEEP_MAX = 5000;
  function Kept(ms) { this.ms = ms; this.map = {}; this.size = 0; }
  Kept.prototype.get = function (key) {
    var hit = this.map[key];
    return hit && Date.now() - hit.at < this.ms ? hit.value : undefined;
  };
  Kept.prototype.put = function (key, value) {
    if (!this.map[key] && ++this.size > KEEP_MAX) { this.map = {}; this.size = 1; }
    this.map[key] = { at: Date.now(), value: value };
  };
  var keptNodes = new Kept(KEEP_MS), keptHeights = new Kept(Infinity);

  // Open-Meteo, same request as the SkyFire forecast runs, in batches. Resolves to a Forecast.
  // Where requests go: Open-Meteo's free API, or (SkyFire Pro) the Pro server with the licence.
  var source = null;
  function configure(src) { source = src || null; }
  function forecastUrl() { return source ? source.forecast : API; }
  function elevationUrl() { return source ? source.elevation : ELEV_API; }
  function defaultFetch() { return source && source.fetch ? source.fetch : root.fetch.bind(root); }

  function fetchForecast(nodes, dayIso, fetchFn, wanted) {
    fetchFn = fetchFn || defaultFetch();
    var day = dayIso.slice(0, 10), next = new Date(Date.parse(day + "T00:00:00Z") + 86400000).toISOString().slice(0, 10);
    var from = forecastUrl(), f = new Forecast(), missing = [];
    var keep = function (key) { return from + "|" + day + "|" + key; };
    nodes.forEach(function (p) {
      var key = nodeKey(p[0], p[1]), had = keptNodes.get(keep(key));
      if (had) f.nodes[key] = had; else missing.push(p);
    });
    var url = function (b) {
      return from + "?latitude=" + b.map(function (p) { return p[0]; }).join(",") +
        "&longitude=" + b.map(function (p) { return p[1]; }).join(",") +
        "&hourly=cloud_cover_low,cloud_cover_mid,cloud_cover_high,precipitation&models=" + MODELS.join(",") +
        "&start_date=" + day + "&end_date=" + next + "&timezone=GMT";
    };
    return inBatches(missing, url, function (b, j) {
      var entries = Array.isArray(j) ? j : [j];
      b.forEach(function (pt, k) {
        var key = nodeKey(pt[0], pt[1]);
        f.add(pt[0], pt[1], entries[k]);
        if (f.nodes[key]) keptNodes.put(keep(key), f.nodes[key]);
      });
    }, fetchFn, wanted).then(function () { return f; });
  }

  function nodeKey(lat, lon) { return lat.toFixed(2) + "," + lon.toFixed(2); }
  function Forecast() { this.nodes = {}; }
  Forecast.prototype.add = function (lat, lon, entry) {
    var h = entry && entry.hourly;
    if (!h || !h.time) return;
    var times = h.time.map(function (t) { return Date.parse(t + "Z"); }), models = {};
    MODELS.forEach(function (m) {
      var cols = ["low", "mid", "high"].map(function (l) { return h["cloud_cover_" + l + "_" + m]; });
      if (cols.every(Array.isArray)) {
        models[m] = { low: cols[0], mid: cols[1], high: cols[2] };
        var rain = h["precipitation_" + m];
        if (Array.isArray(rain)) models[m].rain = rain;   // mm in the hour
      }
    });
    this.nodes[nodeKey(lat, lon)] = { times: times, models: models };
  };
  Forecast.prototype.models = function () {
    var seen = {};
    Object.keys(this.nodes).forEach(function (k) { Object.keys(this.nodes[k].models).forEach(function (m) { seen[m] = 1; }); }, this);
    return MODELS.filter(function (m) { return seen[m]; });
  };
  // Cover (%) of one layer at one node and time for a model ("auto" = weighted blend), or -1.
  Forecast.prototype.nodeCover = function (key, layer, ms, model) {
    var n = this.nodes[key];
    if (!n) return -1;
    var i = 0;
    while (i < n.times.length - 2 && n.times[i + 1] <= ms) i++;
    var f = Math.max(0, Math.min(1, (ms - n.times[i]) / (n.times[i + 1] - n.times[i] || 1)));
    var one = function (m) {
      var s = n.models[m] && n.models[m][layer];
      if (!s || s[i] == null || s[i + 1] == null) return -1;
      return s[i] + (s[i + 1] - s[i]) * f;
    };
    if (model !== "auto") return one(model);
    var sum = 0, w = 0;
    MODELS.forEach(function (m) { var v = one(m); if (v >= 0) { sum += v * WEIGHTS[m]; w += WEIGHTS[m]; } });
    return w ? sum / w : -1;
  };
  // Bilinear between the four surrounding nodes.
  Forecast.prototype.cover = function (lat, lon, layer, ms, model) {
    var la0 = Math.floor(lat / GRID) * GRID, lo0 = Math.floor(lon / GRID) * GRID;
    var fy = (lat - la0) / GRID, fx = (lon - lo0) / GRID, sum = 0, w = 0;
    for (var dy = 0; dy < 2; dy++) for (var dx = 0; dx < 2; dx++) {
      var key = (la0 + dy * GRID).toFixed(2) + "," + (lo0 + dx * GRID).toFixed(2);
      var v = this.nodeCover(key, layer, ms, model);
      if (v < 0) continue;
      var ww = (dy ? fy : 1 - fy) * (dx ? fx : 1 - fx);
      sum += v * ww; w += ww;
    }
    return w > 1e-9 ? sum / w : -1;
  };

  // ---- terrain ----------------------------------------------------------------------------------
  // Ground elevation along the ray for azimuths az0..az1 (PROFILES of them), plus the pin itself.
  function profilePlan(lat, lon, az0, az1) {
    var span = ((az1 - az0) + 360) % 360, n = PROFILES - 1, azs = [], dists = [], backD = [];
    for (var i = 0; i <= n; i++) azs.push(az0 + span * i / n);
    for (var d = PROFILE_STEP_KM; d <= PROFILE_MAX_KM; d += PROFILE_STEP_KM) dists.push(d);
    var pts = [[lat, lon]], backAz = az0 + span / 2 + 180;
    azs.forEach(function (az) { dists.forEach(function (dd) { pts.push(dest(lat, lon, az, dd)); }); });
    for (var bd = PROFILE_STEP_KM; bd <= BEHIND_KM; bd += PROFILE_STEP_KM) { backD.push(bd); pts.push(dest(lat, lon, backAz, bd)); }
    return { azs: azs, dists: dists, backD: backD, pts: pts };
  }
  function assemble(plan, all) {
    var azs = plan.azs, dists = plan.dists;
    var elev = azs.map(function (_, a) { return dists.map(function (_, k) { return Math.max(0, +all[1 + a * dists.length + k] || 0); }); });
    var t = new Terrain(Math.max(0, +all[0] || 0), azs, dists, elev);
    var off = 1 + azs.length * dists.length;
    t.back = plan.backD.map(function (_, k) { return Math.max(0, +all[off + k] || 0); });
    return t;
  }

  // `elevAt(lat, lon)` (optional) is the app's own 1 km terrain, null outside it: only points beyond it are
  // downloaded. (The far end of the ray nearly always is, so this must not be all or nothing.)
  function fetchProfiles(lat, lon, az0, az1, fetchFn, elevAt, wanted) {
    fetchFn = fetchFn || defaultFetch();
    var plan = profilePlan(lat, lon, az0, az1), vals = [], missing = [];
    var key = function (p) { return p[0].toFixed(4) + "," + p[1].toFixed(4); };
    plan.pts.forEach(function (p, i) {
      var h = elevAt ? elevAt(p[0], p[1]) : null;
      if (h === null || h === undefined) h = keptHeights.get(key(p));
      if (h === undefined) missing.push({ i: i, p: p }); else vals[i] = h;
    });
    var url = function (b) {
      return elevationUrl() + "?latitude=" + b.map(function (m) { return m.p[0].toFixed(4); }).join(",") +
        "&longitude=" + b.map(function (m) { return m.p[1].toFixed(4); }).join(",");
    };
    return inBatches(missing, url, function (b, j) {
      b.forEach(function (m, k) {
        var h = (j.elevation || [])[k];
        vals[m.i] = h;
        if (typeof h === "number") keptHeights.put(key(m.p), h);
      });
    }, fetchFn, wanted).then(function () { return assemble(plan, vals); });
  }
  function Terrain(ground, azs, dists, elev) { this.ground = ground; this.azs = azs; this.dists = dists; this.elev = elev; }
  // Elevation (m) at distance km along azimuth az: nearest profile, linear along it.
  Terrain.prototype.at = function (az, km) {
    if (km < 0) {   // behind you: the one profile opposite the sun
      var bk = this.back || [], bf = -km / PROFILE_STEP_KM - 1, bi = Math.floor(bf);
      if (!bk.length) return this.ground;
      if (bi < 0) return this.ground + (bk[0] - this.ground) * (-km) / PROFILE_STEP_KM;
      if (bi >= bk.length - 1) return bk[bk.length - 1];
      return bk[bi] + (bk[bi + 1] - bk[bi]) * (bf - bi);
    }
    var best = 0, bd = Infinity;
    for (var i = 0; i < this.azs.length; i++) {
      var dd = Math.abs(((az - this.azs[i]) + 540) % 360 - 180);
      if (dd < bd) { bd = dd; best = i; }
    }
    var row = this.elev[best], step = PROFILE_STEP_KM;
    if (!row || !row.length) return this.ground;
    if (km < step) return this.ground + (row[0] - this.ground) * Math.max(0, km) / step;   // pin to first sample
    var f = km / step - 1, k = Math.floor(f);
    if (k >= row.length - 1) return row[row.length - 1];
    return row[k] + (row[k + 1] - row[k]) * (f - k);
  };
  // The first place the ground rises above the ray (km), or null.
  function hillsBlock(terrain, az, alt, eyeM) {
    if (!terrain) return null;
    for (var d = 2; d <= MAX_KM; d += 1) {
      var h = terrain.at(az, d);
      if (h > rayHeight(d, alt, eyeM)) return { at: d, height: h };
    }
    return null;
  }

  // How much of the sun's light gets to a place high up, such as a mountain crest `h` metres above the sea:
  // 1 = all of it, 0.5 = through broken cloud, 0 = none. Follows the ray from there toward the sun (apparent
  // altitude `alt` at that place) through the terrain and the cloud layers. `elevAt(lat, lon)`: ground
  // height, null where unknown. Cloud is only known where the check downloaded it, a fan from the pin;
  // beside it, `beside(km)` gives the place that stands in for `km` along the ray.
  function lightAt(forecast, lat, lon, h, az, alt, ms, model, elevAt, beside) {
    var a = alt < 0 ? alt * (1 - K) : alt;   // sun down: so the ray just clears the sea where shadowHeight() is h
    var top = LAYERS[LAYERS.length - 1].top, worst = 0;
    for (var g = 2; g <= PROFILE_MAX_KM; g += g < 40 ? 1 : 3) {
      var ray = rayHeight(g, a, h);
      if (ray > HIGHEST_M) break;
      var p = dest(lat, lon, az, g), ground = elevAt(p[0], p[1]);
      if (ground !== null && ground !== undefined && ground > ray) return 0;
    }
    for (var d = STEP_KM / 2; d <= MAX_KM; d += STEP_KM) {
      var y = rayHeight(d, a, h), layer = null;
      if (y > top) break;
      LAYERS.forEach(function (Lr) { if (y >= Lr.bottom && y < Lr.top) layer = Lr.id; });
      if (!layer) continue;
      var q = dest(lat, lon, az, d), c = forecast.cover(q[0], q[1], layer, ms, model);
      if (c < 0 && beside) { var b = beside(d); c = forecast.cover(b[0], b[1], layer, ms, model); }
      if (c >= BLOCK) return 0;
      worst = Math.max(worst, c);
    }
    return worst >= PARTIAL ? 0.5 : 1;
  }

  // ---- verdicts ---------------------------------------------------------------------------------
  // One minute: follow the ray through each layer; the nearest stretch with a thick bank blocks the light.
  function minute(forecast, lat, lon, ms, model, eyeM, terrain) {
    var s = sunPos(ms, lat, lon), alt = apparent(s.alt);
    var out = { ms: ms, az: s.az, alt: alt, stretches: [], state: "clear", by: null, at: null, cover: 0, hills: null,
                rain: Math.max(0, forecast.cover(lat, lon, "rain", ms, model)) };   // mm/h at your spot
    // Below the horizon: without terrain, the sea-level horizon; with it, where the ray meets the sea.
    if (alt < (terrain ? -0.3 - dip(eyeM) : -0.3)) return twilight(out, forecast, lat, lon, ms, model, eyeM);
    out.hills = hillsBlock(terrain, s.az, alt, eyeM);
    if (out.hills && out.hills.height < 5) { out.hills = null; return twilight(out, forecast, lat, lon, ms, model, eyeM); }   // that's the sea
    var worstPartial = null;
    layerStretches(alt, eyeM).forEach(function (st) {
      var peak = -1, peakKm = null;
      for (var d = Math.max(st.from, STEP_KM / 2); d <= st.to; d += STEP_KM / 2) {
        var p = dest(lat, lon, s.az, d), c = forecast.cover(p[0], p[1], st.layer, ms, model);
        if (c > peak) { peak = c; peakKm = d; }
      }
      st.cover = peak; st.peakKm = peakKm;
      st.state = peak >= BLOCK ? "blocked" : peak >= PARTIAL ? "partial" : peak < 0 ? "unknown" : "clear";
      out.stretches.push(st);
      if (st.state === "blocked" && out.state !== "blocked") { out.state = "blocked"; out.by = st.layer; out.at = peakKm; out.cover = peak; }
      if (st.state === "partial" && !worstPartial) worstPartial = st;
    });
    if (out.state === "clear" && worstPartial) {
      out.state = "partial"; out.by = worstPartial.layer; out.at = worstPartial.peakKm; out.cover = worstPartial.cover;
    }
    if (out.state === "clear" && out.stretches.every(function (st) { return st.state === "unknown"; })) out.state = "unknown";
    // Hills nearer than the blocking cloud (or with nothing else in the way) hide the sun.
    if (out.hills && (out.state !== "blocked" || out.hills.at < out.at)) {
      out.state = "hills"; out.by = "hills"; out.at = out.hills.at; out.cover = 0;
    }
    return out;
  }
  // ---- after sunset / before sunrise --------------------------------------------------------
  // The sun is down here, but clouds high enough can still be in sunlight. The Earth's shadow is lowest
  // toward the sun: at depression δ (radians), a place x km toward the sun sees the sun at δ - x/R, so it
  // is in shadow below about R·(1/cos(δ - x/R) - 1). A cloud we can see (above our horizon) whose top
  // reaches above the shadow is lit: the afterglow.
  var DARK_ALT = -12;
  var RAIN_MIN = 0.1;      // mm/h: anything less is called dry      // nautical dusk/dawn: dark enough that cloud colour is over
  var LIT_COVER = 40;      // a layer needs at least this much cloud to make an afterglow
  function shadowHeight(xKm, depDeg) {
    var dx = depDeg * RAD - xKm / R_KM;
    if (dx <= 0) return 0;
    return R_KM * 1000 * (1 / Math.cos(dx) - 1) * (1 - K);
  }
  function twilight(out, forecast, lat, lon, ms, model, eyeM) {
    if (out.alt < DARK_ALT) { out.state = "dark"; return out; }
    var dep = -out.alt, best = null;
    LAYERS.forEach(function (Lr) {
      var from = null, to = null, sum = 0;
      for (var x = 0; x <= MAX_KM; x += STEP_KM) {
        var horizon = eyeM + x * x * 1000 * (1 - K) / (2 * R_KM);   // a cloud this far must be above this to be seen
        if (Lr.top <= horizon) break;
        if (Lr.top <= shadowHeight(x, dep)) continue;                 // still in the Earth's shadow
        var p = dest(lat, lon, out.az, x), c = forecast.cover(p[0], p[1], Lr.id, ms, model);
        if (c < LIT_COVER) continue;
        if (from === null) from = x;
        to = x; sum += c;
      }
      if (from !== null && (!best || sum > best.sum)) best = { layer: Lr.id, from: from, to: to, sum: sum };
    });
    if (best) { out.state = "afterglow"; out.by = best.layer; out.at = best.from; out.to = best.to; }
    else out.state = "twilight";
    return out;
  }

  // How far below level the sea horizon sits from eyeM up (degrees).
  function dip(eyeM) { return Math.acos(R_KM * 1000 / (R_KM * 1000 + Math.max(0, eyeM))) / RAD * 0.92; }

  // The window around sunrise/sunset, one verdict per minute.
  // From 90 min before sunset until dark (sun 12° down, at most 3 h), or from dark until 90 min after sunrise.
  function windowFor(event, rising, lat, lon) {
    var m = 60000, edge = 180;
    if (lat != null) {
      for (var k = 5; k <= 180; k++) {
        var t = event.ms + (rising ? -k : k) * m;
        if (apparent(sunPos(t, lat, lon).alt) < DARK_ALT) { edge = k; break; }
      }
    }
    return rising ? [event.ms - edge * m, event.ms + 90 * m] : [event.ms - 90 * m, event.ms + edge * m];
  }
  function timeline(forecast, lat, lon, from, to, model, eyeM, terrain) {
    var out = [];
    for (var t = Math.ceil(from / 60000) * 60000; t <= to; t += 60000) out.push(minute(forecast, lat, lon, t, model, eyeM, terrain));
    return out;
  }
  // Minutes with the light getting through, and the last (sunset) / first (sunrise) of them.
  function summary(tl, rising) {
    var lit = tl.filter(function (x) { return x.state === "clear" || x.state === "partial"; });
    var key = lit.length ? (rising ? lit[0] : lit[lit.length - 1]) : null;
    var glow = tl.filter(function (x) { return x.state === "afterglow"; });
    var dark = tl.filter(function (x) { return x.state === "dark"; });
    var wet = tl.filter(function (x) { return x.rain >= RAIN_MIN; });
    return { minutesLit: lit.length, minutesClear: tl.filter(function (x) { return x.state === "clear"; }).length,
             edge: key ? key.ms : null, minutesGlow: glow.length,
             glowEdge: glow.length ? (rising ? glow[0].ms : glow[glow.length - 1].ms) : null,
             dark: dark.length ? (rising ? dark[dark.length - 1].ms : dark[0].ms) : null,
             rainMinutes: wet.length, rainFrom: wet.length ? wet[0].ms : null, rainMax: wet.reduce(function (a, x) { return Math.max(a, x.rain); }, 0) };
  }

  var api = { LAYERS: LAYERS, MODELS: MODELS, MODEL_NAMES: MODEL_NAMES, MAX_KM: MAX_KM, BLOCK: BLOCK, PARTIAL: PARTIAL,
    sunPos: sunPos, apparent: apparent, sunEvent: sunEvent, dest: dest, rayHeight: rayHeight, distanceAt: distanceAt,
    layerStretches: layerStretches, nodesFor: nodesFor, fetchForecast: fetchForecast, Forecast: Forecast,
    configure: configure, fetchProfiles: fetchProfiles, BEHIND_KM: BEHIND_KM, Terrain: Terrain, hillsBlock: hillsBlock, lightAt: lightAt, PROFILE_STEP_KM: PROFILE_STEP_KM,
    minute: minute, windowFor: windowFor, azRange: azRange, shadowHeight: shadowHeight, DARK_ALT: DARK_ALT, RAIN_MIN: RAIN_MIN, timeline: timeline, summary: summary };
  root.SkyLight = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
