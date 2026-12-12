// Clear-day scan (docs/clear-day-scan.md): per-day statistics over one
// unfiltered search result, so "which day was clearest over the whole
// region" is a sort, not a re-query.
//
// The region is a coarse grid (about 200 cells on its long side, cells
// roughly square on the ground). Footprints are rasterised onto it by
// scanline, so the union of a day's clear footprints is a cell count and
// needs no polygon library.

function byCloud(a, b) {
  var ca = a.cloud === null ? 1e9 : a.cloud, cb = b.cloud === null ? 1e9 : b.cloud;
  return ca - cb;
}

// lon/lat bbox [w, s, e, n] -> the coarse grid
//   { bbox, nx, ny, x(lon), y(lat) }   x and y in cell units from the NW corner
export function scanFrame(bbox, cells) {
  cells = cells || 200;
  var w = bbox[0], s = bbox[1], e = bbox[2], n = bbox[3];
  if (e < w) e += 360;
  var cx = (w + e) / 2;
  var kx = Math.cos((s + n) / 2 * Math.PI / 180);
  var gw = (e - w) * kx, gh = n - s;              // ground-ish extent, degrees of latitude
  var d = Math.max(gw, gh) / cells;
  var nx = Math.max(1, Math.round(gw / d)), ny = Math.max(1, Math.round(gh / d));
  var dx = (e - w) / nx, dy = (n - s) / ny;
  return {
    bbox: [w, s, e, n], nx: nx, ny: ny,
    // longitudes are taken within 180 degrees of the region centre, so a
    // footprint across the antimeridian stays in one piece
    x: function (lon) {
      while (lon - cx > 180) lon -= 360;
      while (lon - cx < -180) lon += 360;
      return (lon - w) / dx;
    },
    y: function (lat) { return (n - lat) / dy; }
  };
}

function rings(g) {
  if (!g) return [];
  if (g.type === "Polygon") return g.coordinates;
  if (g.type === "MultiPolygon") return [].concat.apply([], g.coordinates);
  return [];
}

// Set mask cells whose centre lies inside the GeoJSON polygon (even-odd over
// all rings, so holes and multipolygons come out right). Returns cells newly set.
export function rasterize(geometry, frame, mask) {
  var rs = rings(geometry).map(function (r) {
    return r.map(function (p) { return [frame.x(p[0]), frame.y(p[1])]; });
  });
  if (!rs.length) return 0;
  var y0 = Infinity, y1 = -Infinity;
  rs.forEach(function (r) { r.forEach(function (p) { if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }); });
  var j0 = Math.max(0, Math.floor(y0 - 0.5)), j1 = Math.min(frame.ny - 1, Math.ceil(y1 - 0.5));
  var added = 0, xs = [];
  for (var j = j0; j <= j1; j++) {
    var yc = j + 0.5;
    xs.length = 0;
    for (var k = 0; k < rs.length; k++) {
      var r = rs[k];
      for (var i = 0, m = r.length - 1; i < r.length; m = i++) {
        var a = r[m], b = r[i];
        if ((a[1] > yc) !== (b[1] > yc)) xs.push(a[0] + (yc - a[1]) / (b[1] - a[1]) * (b[0] - a[0]));
      }
    }
    xs.sort(function (p, q) { return p - q; });
    for (var t = 0; t + 1 < xs.length; t += 2) {
      var c0 = Math.max(0, Math.ceil(xs[t] - 0.5)), c1 = Math.min(frame.nx - 1, Math.floor(xs[t + 1] - 0.5));
      for (var c = c0; c <= c1; c++) {
        var o = j * frame.nx + c;
        if (!mask[o]) { mask[o] = 1; added++; }
      }
    }
  }
  return added;
}

// --- swath-aligned regions ------------------------------------------------------
//
// A sun-synchronous imager flies its day passes descending, so a swath runs
// south-south-west and a region drawn as a lon/lat box cuts across it. A
// swath-aligned region keeps the box's north and south edges and shears its
// sides along the ground track.
//
// Ground track tilt from north at latitude lat (degrees, positive: going
// north moves east), from the inertial heading (sin A = cos i / cos lat)
// plus the Earth turning under the orbit. Defaults are Sentinel-2's orbit
// (98.56 deg, 100.6 min); Landsat 8/9 (98.2 deg, 98.9 min) is within half
// a degree. Against the edges of real 2026 Sentinel-2 footprints over
// eastern Australia this is 13.0 deg at 25S and 14.7 deg at 44S, where the
// footprints measure 12 to 16 deg.
export function swathTilt(lat, opts) {
  opts = opts || {};
  var inc = (opts.inclination || 98.5621) * Math.PI / 180;
  var T = (opts.period || 100.6) * 60, R = 6371.0, w = 7.2921159e-5;
  var v = 2 * Math.PI * R / T;
  var c = Math.cos(Math.min(80, Math.abs(lat)) * Math.PI / 180);
  var sA = Math.max(-1, Math.min(1, Math.cos(inc) / c));
  var cA = Math.sqrt(1 - sA * sA);
  return Math.atan((Math.abs(v * sA) + w * R * c) / (v * cA)) * 180 / Math.PI;
}

// lon/lat box [w, s, e, n] -> the swath-aligned parallelogram (GeoJSON
// Polygon, sides densified) with the same north and south edges and the
// same width, centred on the box at its middle latitude.
export function swathPolygon(bbox, opts) {
  var w = bbox[0], s = bbox[1], e = bbox[2], n = bbox[3];
  var mid = (s + n) / 2, steps = 24, rad = Math.PI / 180;
  // east offset (degrees of longitude) of the track at lat, relative to mid
  function offset(lat) {
    var k = 16, sum = 0, d = (lat - mid) / k;
    for (var j = 0; j < k; j++) {
      var t = mid + (j + 0.5) * d;
      sum += Math.tan(swathTilt(t, opts) * rad) * d / Math.cos(Math.min(80, Math.abs(t)) * rad);
    }
    return sum;
  }
  var right = [], left = [];
  for (var i = 0; i <= steps; i++) {
    var lat = s + (n - s) * i / steps, o = offset(lat);
    right.push([e + o, lat]);
    left.push([w + o, lat]);
  }
  var ring = right.concat(left.reverse());
  ring.push(ring[0]);
  return { type: "Polygon", coordinates: [ring] };
}

export function polygonBbox(g) {
  var b = [Infinity, Infinity, -Infinity, -Infinity];
  rings(g).forEach(function (r) {
    r.forEach(function (p) {
      b[0] = Math.min(b[0], p[0]); b[1] = Math.min(b[1], p[1]);
      b[2] = Math.max(b[2], p[0]); b[3] = Math.max(b[3], p[1]);
    });
  });
  return b;
}

function mean(v) { return v.length ? v.reduce(function (a, b) { return a + b; }, 0) / v.length : null; }

// Scenes -> one entry per solar day, oldest first:
//   { day, all, scenes, nAll, nClear, completeness, extent,
//     cloudMin, cloudMax, cloudMean }
// all: every scene acquired that day, least cloudy first
// scenes: those at or under cloudMax (null cloud counts as clear); this is
//   what gets composited, so a day with none is left out
// completeness: nClear / nAll, judged against what was flown that day
// extent: fraction of the region covered by the union of clear footprints
//   (the region is bbox, or opts.region, a GeoJSON polygon inside it such as
//   a swathPolygon)
// cloudMax / cloudMean: over the clear scenes, for display
export function scanDays(scenes, bbox, opts) {
  opts = opts || {};
  var lim = opts.cloudMax === undefined || opts.cloudMax === null ? 100 : +opts.cloudMax;
  var frame = bbox ? scanFrame(bbox, opts.cells) : null;
  var inside = null, nInside = frame ? frame.nx * frame.ny : 0;
  if (frame && opts.region) {
    inside = new Uint8Array(frame.nx * frame.ny);
    nInside = rasterize(opts.region, frame, inside) || 1;
  }
  var by = new Map();
  scenes.forEach(function (s) {
    if (!by.has(s.day)) by.set(s.day, []);
    by.get(s.day).push(s);
  });
  var out = [];
  Array.from(by.keys()).sort().forEach(function (day) {
    var all = by.get(day).slice().sort(byCloud);
    var clear = all.filter(function (s) { return s.cloud === null || s.cloud <= lim; });
    if (!clear.length) return;
    var clouds = clear.map(function (s) { return s.cloud; }).filter(function (c) { return c !== null; });
    var extent = null;
    if (frame) {
      var mask = new Uint8Array(frame.nx * frame.ny), n = 0;
      clear.forEach(function (s) { n += rasterize(s.geometry || bboxPolygon(s.bbox), frame, mask); });
      if (inside) {
        n = 0;
        for (var c = 0; c < mask.length; c++) if (mask[c] && inside[c]) n++;
      }
      extent = n / nInside;
    }
    out.push({ day: day, all: all, scenes: clear, nAll: all.length, nClear: clear.length,
               completeness: clear.length / all.length, extent: extent,
               cloudMin: clouds.length ? Math.min.apply(null, clouds) : null,
               cloudMax: clouds.length ? Math.max.apply(null, clouds) : null,
               cloudMean: mean(clouds) });
  });
  return out;
}

function bboxPolygon(b) {
  if (!b) return null;
  return { type: "Polygon", coordinates: [[[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]]] };
}

// Sort keys for the day list; every one puts the best first.
var SORTS = {
  date: function (a, b) { return a.day < b.day ? 1 : a.day > b.day ? -1 : 0; },
  scenes: function (a, b) { return b.nClear - a.nClear || SORTS.extent(a, b); },
  extent: function (a, b) { return (b.extent || 0) - (a.extent || 0) || b.completeness - a.completeness || SORTS.date(a, b); },
  completeness: function (a, b) { return b.completeness - a.completeness || (b.extent || 0) - (a.extent || 0) || SORTS.date(a, b); },
  // sharpness from thumbnails (haze proxy); unscored days last
  crisp: function (a, b) {
    var ca = a.crisp === undefined || a.crisp === null ? -1 : a.crisp;
    var cb = b.crisp === undefined || b.crisp === null ? -1 : b.crisp;
    return cb - ca || SORTS.extent(a, b);
  }
};
export var DAY_SORTS = Object.keys(SORTS);

// The day list as shown: filtered, then sorted. Returns entries of `days`
// (same objects), so callers can map back with indexOf.
//   opts = { sort, minScenes, minExtent (0-1) }
export function viewDays(days, opts) {
  opts = opts || {};
  var minN = +opts.minScenes || 0, minE = +opts.minExtent || 0;
  return days.filter(function (d) {
    return d.nClear >= minN && (d.extent === null || d.extent >= minE);
  }).sort(SORTS[opts.sort] || SORTS.date);
}

// --- haze proxy ---------------------------------------------------------------
//
// From a scene thumbnail (TCI JPEG): the variance of the Laplacian of
// luminance over valid (non-black) pixels. Crisp scenes are sharper; haze,
// smoke and thin cloud lower it. Only meaningful between scenes of the same
// place, so a day's score is the mean over its scenes and it is a sort key,
// never a filter. -> number or null (nothing valid)
export function sharpness(rgba, w, h) {
  var L = new Float32Array(w * h), ok = new Uint8Array(w * h);
  for (var i = 0; i < w * h; i++) {
    var r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    L[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    ok[i] = r + g + b > 6 ? 1 : 0;
  }
  var s = 0, s2 = 0, n = 0;
  for (var y = 1; y < h - 1; y++) {
    for (var x = 1; x < w - 1; x++) {
      var o = y * w + x;
      if (!(ok[o] && ok[o - 1] && ok[o + 1] && ok[o - w] && ok[o + w])) continue;
      var v = 4 * L[o] - L[o - 1] - L[o + 1] - L[o - w] - L[o + w];
      s += v; s2 += v * v; n++;
    }
  }
  if (n < 100) return null;
  var m = s / n;
  return s2 / n - m * m;
}

// --- next cover -----------------------------------------------------------------
//
// "When will the region next be imaged?" from the search result itself: a
// sun-synchronous imager comes back to the same ground track after a fixed
// number of days, so each (platform, relative orbit) seen over the region
// recurs at that period. Nothing is assumed about the constellation: the
// platforms are the ones in the result and each track's period is measured
// from the gaps between its passes (Sentinel-2B/2C 10 days; in late 2026
// Sentinel-2A, on its extension campaign, images each of its tracks only
// every 20 days; Landsat 16, Sentinel-1 12).
//
// The relative orbit comes from sat:relative_orbit, the R### in a
// Sentinel-2 product name, or a Landsat WRS path (scene.meta.relOrbit).
// Scenes without one are not predicted from.

var DAY_MS = 864e5;
function dayNum(day) { return Math.round(Date.parse(day + "T00:00:00Z") / DAY_MS); }
function dayStr(n) { return new Date(n * DAY_MS).toISOString().slice(0, 10); }

function gcd(a, b) { while (b) { var t = a % b; a = b; b = t; } return a; }

function pointIn(geometry, lon, lat) {
  var inside = false;
  rings(geometry).forEach(function (r) {
    for (var i = 0, m = r.length - 1; i < r.length; m = i++) {
      var a = r[m], b = r[i];
      if ((a[1] > lat) !== (b[1] > lat) &&
          lon < a[0] + (lat - a[1]) / (b[1] - a[1]) * (b[0] - a[0])) inside = !inside;
    }
  });
  return inside;
}

// scenes -> {
//   tracks: [{ key, platform, orbit, period, passes, last, cover, regular,
//              stale, geometries }],
//   passes: [{ day, tracks, cover, coversPoint, cycles }]   soonest first
//   skipped: scenes without an orbit id, latest: last day in the result }
//   opts = { region (GeoJSON in bbox), from: "YYYY-MM-DD" (default the day
//            after the latest scene, or today if later: pass opts.today),
//            days: horizon (default 30), point: [lon, lat], cells }
// cover: share of the region under the track's footprints on the pass where
// it covered most (cloud ignored: this is where the swath falls, not what
// it will see). stale: not seen in the last two of its periods before the
// latest day in the result, so probably no longer imaging there; such
// tracks are reported but not predicted from.
export function nextPasses(scenes, bbox, opts) {
  opts = opts || {};
  var frame = bbox ? scanFrame(bbox, opts.cells || 100) : null;
  var inside = null, nInside = frame ? frame.nx * frame.ny : 0;
  if (frame && opts.region) {
    inside = new Uint8Array(frame.nx * frame.ny);
    nInside = rasterize(opts.region, frame, inside) || 1;
  }
  function coverOf(geoms) {
    if (!frame) return null;
    var mask = new Uint8Array(frame.nx * frame.ny), n = 0;
    geoms.forEach(function (g) { n += rasterize(g, frame, mask); });
    if (inside) { n = 0; for (var c = 0; c < mask.length; c++) if (mask[c] && inside[c]) n++; }
    return n / nInside;
  }
  var byKey = new Map(), skipped = 0, latest = null;
  scenes.forEach(function (s) {
    if (!/^\d{4}-\d\d-\d\d$/.test(s.day || "")) return;
    if (latest === null || s.day > latest) latest = s.day;
    var o = s.meta && s.meta.relOrbit;
    if (o === null || o === undefined || o === "") { skipped++; return; }
    var p = (s.meta.platform || "?").toLowerCase();
    var key = p + " R" + o;
    if (!byKey.has(key)) byKey.set(key, { key: key, platform: p, orbit: o, days: new Map() });
    var t = byKey.get(key);
    if (!t.days.has(s.day)) t.days.set(s.day, []);
    t.days.get(s.day).push(s.geometry || bboxPolygon(s.bbox));
  });
  var tracks = [];
  var latestN = latest === null ? null : dayNum(latest);
  byKey.forEach(function (t) {
    var ds = Array.from(t.days.keys()).sort(), ns = ds.map(dayNum);
    var gaps = [];
    for (var i = 1; i < ns.length; i++) gaps.push(ns[i] - ns[i - 1]);
    // the period is the smallest gap that all gaps are multiples of; with a
    // single pass it is unknown
    var period = gaps.length ? gaps.reduce(gcd) : null;
    if (period !== null && period < 3) period = null;   // two tracks merged: not a repeat
    var best = { cover: -1, day: null };
    ds.forEach(function (d) {
      var c = coverOf(t.days.get(d));
      if (c > best.cover) best = { cover: c, day: d };
    });
    var minGap = gaps.length ? Math.min.apply(null, gaps) : null;
    tracks.push({
      key: t.key, platform: t.platform, orbit: t.orbit, period: period,
      passes: ds.length, first: ds[0], last: ds[ds.length - 1],
      cover: best.cover < 0 ? null : best.cover,
      // every gap one period: no missed passes in the result
      regular: period !== null && minGap === period && gaps.every(function (g) { return g === period; }),
      stale: period !== null && latestN - ns[ns.length - 1] > 2 * period,
      geometries: t.days.get(best.day || ds[ds.length - 1])
    });
  });
  tracks.sort(function (a, b) { return a.platform < b.platform ? -1 : a.platform > b.platform ? 1 :
                                       String(a.orbit) < String(b.orbit) ? -1 : 1; });
  var out = { tracks: tracks, passes: [], skipped: skipped, latest: latest };
  if (latest === null) return out;
  var from = opts.from ? dayNum(opts.from) : latestN + 1;
  if (opts.today && dayNum(opts.today) > from) from = dayNum(opts.today);
  var to = from + (opts.days || 30);
  var byDay = new Map();
  tracks.forEach(function (t) {
    if (!t.period || t.stale) return;
    var n0 = dayNum(t.last);
    var k = Math.max(1, Math.ceil((from - n0) / t.period));
    for (var n = n0 + k * t.period; n < to; n += t.period, k++) {
      if (!byDay.has(n)) byDay.set(n, []);
      byDay.get(n).push({ track: t, cycles: k });
    }
  });
  Array.from(byDay.keys()).sort(function (a, b) { return a - b; }).forEach(function (n) {
    var ts = byDay.get(n), geoms = [].concat.apply([], ts.map(function (x) { return x.track.geometries; }));
    var cover = coverOf(geoms);
    if (cover === 0) return;      // the track only grazes the search box, not the region
    out.passes.push({
      day: dayStr(n),
      tracks: ts.map(function (x) { return x.track; }),
      cycles: Math.max.apply(null, ts.map(function (x) { return x.cycles; })),
      cover: cover,
      coversPoint: opts.point ? geoms.some(function (g) { return pointIn(g, opts.point[0], opts.point[1]); }) : null
    });
  });
  return out;
}
