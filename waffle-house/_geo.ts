/**
 * Fitting a map image to store coordinates, and reading each store's dot.
 * Pure: no I/O.
 */
import type { Dot, DotColor } from "./_image.ts";

/** A store location. */
export interface Site {
  storeNumber: string;
  state: string;
  latitude: number;
  longitude: number;
}

/** Web Mercator in degree units: x = longitude, y = stretched latitude. */
export function mercator(lat: number, lon: number): [number, number] {
  const phi = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  return [lon, (Math.log(Math.tan(Math.PI / 4 + phi / 2)) * 180) / Math.PI];
}

/** Affine map from projected coordinates to pixels: [a, b, c, d, e, f]. */
export type Affine = [number, number, number, number, number, number];

/** Apply an affine transform. */
export function apply(t: Affine, x: number, y: number): [number, number] {
  return [t[0] * x + t[1] * y + t[2], t[3] * x + t[4] * y + t[5]];
}

function solve3(m: number[][], v: number[]): number[] | null {
  const a = m.map((r, i) => [...r, v[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) {
      if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    }
    if (Math.abs(a[p][c]) < 1e-12) return null;
    [a[c], a[p]] = [a[p], a[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = a[r][c] / a[c][c];
      for (let k = c; k < 4; k++) a[r][k] -= f * a[c][k];
    }
  }
  return [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]];
}

/** Least-squares affine fit from at least three pairs (projected -> pixel). */
export function fitAffine(
  pairs: Array<{ p: [number, number]; q: [number, number] }>,
): Affine | null {
  if (pairs.length < 3) return null;
  const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const bx = [0, 0, 0], by = [0, 0, 0];
  for (const { p, q } of pairs) {
    const r = [p[0], p[1], 1];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) m[i][j] += r[i] * r[j];
      bx[i] += r[i] * q[0];
      by[i] += r[i] * q[1];
    }
  }
  const x = solve3(m, bx), y = solve3(m, by);
  return x && y ? [x[0], x[1], x[2], y[0], y[1], y[2]] : null;
}

function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))];
}

/**
 * Starting transform from extents: map the central 96% of the projected
 * sites onto the central 96% of the dots, north up, with one scale for both
 * axes (Mercator keeps shape) taken as the mean of the two.
 */
export function initFromExtents(
  sites: [number, number][],
  dots: Dot[],
): Affine | null {
  if (sites.length < 3 || dots.length < 3) return null;
  const sx = sites.map((s) => s[0]), sy = sites.map((s) => s[1]);
  const dx = dots.map((d) => d.x), dy = dots.map((d) => d.y);
  const sw = quantile(sx, 0.98) - quantile(sx, 0.02);
  const sh = quantile(sy, 0.98) - quantile(sy, 0.02);
  const dw = quantile(dx, 0.98) - quantile(dx, 0.02);
  const dh = quantile(dy, 0.98) - quantile(dy, 0.02);
  if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) return null;
  const k = (dw / sw + dh / sh) / 2;
  const cx = (quantile(sx, 0.98) + quantile(sx, 0.02)) / 2;
  const cy = (quantile(sy, 0.98) + quantile(sy, 0.02)) / 2;
  const px = (quantile(dx, 0.98) + quantile(dx, 0.02)) / 2;
  const py = (quantile(dy, 0.98) + quantile(dy, 0.02)) / 2;
  return [k, 0, px - k * cx, 0, -k, py + k * cy];
}

/**
 * Starting transforms by voting, which works when the map crops part of the
 * region. For each candidate scale (north up, equal scale on both axes), every
 * dot-site pair votes for the offset that would put the site on the dot; a
 * true scale makes many votes agree. Returns the best few candidates.
 */
export function houghInit(
  sites: [number, number][],
  dots: Dot[],
  size: { width: number; height: number },
  binPx: number,
  top = 3,
): Affine[] {
  if (sites.length < 3 || dots.length < 3) return [];
  const span = Math.max(size.width, size.height);
  const kMin = span / 40, kMax = span / 0.5;
  const steps = Math.ceil(Math.log(kMax / kMin) / Math.log(1.04));
  const found: Array<{ votes: number; t: Affine }> = [];
  for (let i = 0; i <= steps; i++) {
    const k = kMin * 1.04 ** i;
    // Each dot votes at most once per offset bin; otherwise, at small
    // scales, many sites collapse onto one offset and win on volume alone.
    const bins = new Map<number, number>();
    const lastDot = new Map<number, number>();
    let bestVotes = 0, bestKey = 0;
    for (let di = 0; di < dots.length; di++) {
      const d = dots[di];
      for (const [x, y] of sites) {
        const tx = d.x - k * x, ty = d.y + k * y;
        const bx = Math.floor(tx / binPx), by = Math.floor(ty / binPx);
        const key = bx * 1_000_003 + by;
        if (lastDot.get(key) === di) continue;
        lastDot.set(key, di);
        const v = (bins.get(key) ?? 0) + d.count;
        bins.set(key, v);
        if (v > bestVotes) {
          bestVotes = v;
          bestKey = key;
        }
      }
    }
    // Recover the bin centre from the key.
    let by = bestKey % 1_000_003;
    if (by > 500_000) by -= 1_000_003;
    if (by < -500_000) by += 1_000_003;
    const bx = Math.round((bestKey - by) / 1_000_003);
    found.push({
      votes: bestVotes,
      t: [k, 0, (bx + 0.5) * binPx, 0, -k, (by + 0.5) * binPx],
    });
  }
  return found.sort((a, b) => b.votes - a.votes).slice(0, top).map((f) => f.t);
}

/** How well a transform explains the dots. */
export interface FitQuality {
  /** Share of dots (weighted by blob count) with a projected site nearby. */
  dotInliers: number;
  /** Share of sites projected inside the image that have a dot nearby. */
  siteCoverage: number;
  /** Median distance, in pixels, from an inlier dot to its nearest site. */
  medianResidualPx: number;
}

function nearest(
  px: number,
  py: number,
  pts: [number, number][],
): [number, number] {
  let best = -1, bd = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const dx = pts[i][0] - px, dy = pts[i][1] - py;
    const d = dx * dx + dy * dy;
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return [best, Math.sqrt(bd)];
}

/** Score a transform against the dots. */
export function quality(
  t: Affine,
  sites: [number, number][],
  dots: Dot[],
  gatePx: number,
  size: { width: number; height: number },
): FitQuality {
  const proj = sites.map((s) => apply(t, s[0], s[1]));
  let inW = 0, totW = 0;
  const res: number[] = [];
  for (const d of dots) {
    const [, dist] = nearest(d.x, d.y, proj);
    totW += d.count;
    if (dist <= gatePx) {
      inW += d.count;
      res.push(dist);
    }
  }
  const inside = proj.filter((p) =>
    p[0] >= 0 && p[1] >= 0 && p[0] < size.width && p[1] < size.height
  );
  const dotPts: [number, number][] = dots.map((d) => [d.x, d.y]);
  const covered =
    inside.filter((p) => nearest(p[0], p[1], dotPts)[1] <= gatePx).length;
  return {
    dotInliers: totW ? inW / totW : 0,
    siteCoverage: inside.length ? covered / inside.length : 0,
    medianResidualPx: res.length ? quantile(res, 0.5) : Infinity,
  };
}

/**
 * Refine a transform by trimmed iterative closest point: pair each dot with
 * its nearest projected site, keep the closer 80% of pairs inside a gate that
 * tightens as the fit improves, and refit.
 */
export function refine(
  init: Affine,
  sites: [number, number][],
  dots: Dot[],
  minGatePx: number,
  iterations = 40,
): Affine {
  let t = init;
  let gate = Infinity;
  for (let it = 0; it < iterations; it++) {
    const proj = sites.map((s) => apply(t, s[0], s[1]));
    const pairs: Array<
      { p: [number, number]; q: [number, number]; d: number }
    > = [];
    for (const d of dots) {
      const [i, dist] = nearest(d.x, d.y, proj);
      if (i >= 0 && dist <= gate) {
        pairs.push({ p: sites[i], q: [d.x, d.y], d: dist });
      }
    }
    if (pairs.length < 3) break;
    pairs.sort((a, b) => a.d - b.d);
    const kept = pairs.slice(0, Math.max(3, Math.floor(pairs.length * 0.8)));
    const next = fitAffine(kept);
    if (!next) break;
    const med = kept[Math.floor(kept.length / 2)].d;
    gate = Math.max(minGatePx, med * 4);
    const moved = Math.abs(next[2] - t[2]) + Math.abs(next[5] - t[5]);
    t = next;
    if (moved < 0.01 && it > 5) break;
  }
  return t;
}

/** What one store looks like on one map. */
export interface StoreReading {
  storeNumber: string;
  color: DotColor;
  /** Pixel distance from the store's projected point to its dot. */
  distancePx: number;
  /**
   * True when the store's own color is not certain: it shares a dot or blob
   * with other stores, or its dot is further off than the fit's typical error.
   */
  ambiguous: boolean;
}

/**
 * Read each store's color. Every site projected inside the image takes the
 * nearest dot within `readGatePx`, which should be a few times the fit's
 * median residual (real dots land within about a pixel of their store), so a
 * stray swatch or colored label a little further off is not read as a store.
 * Sites with no dot nearby get no reading, never a default. A dot claimed by
 * more stores than it holds, or one further off than `ambiguousPx`, makes the
 * reading ambiguous.
 */
export function readStores(
  t: Affine,
  sites: Site[],
  dots: Dot[],
  readGatePx: number,
  size: { width: number; height: number },
  ambiguousPx = readGatePx,
): StoreReading[] {
  const dotPts: [number, number][] = dots.map((d) => [d.x, d.y]);
  const claims = new Map<number, number>();
  const hits: Array<{ s: Site; i: number; dist: number }> = [];
  for (const s of sites) {
    const [x, y] = apply(t, ...mercator(s.latitude, s.longitude));
    if (x < 0 || y < 0 || x >= size.width || y >= size.height) continue;
    const [i, dist] = nearest(x, y, dotPts);
    if (i < 0 || dist > readGatePx) continue;
    hits.push({ s, i, dist });
    claims.set(i, (claims.get(i) ?? 0) + 1);
  }
  return hits.map(({ s, i, dist }) => ({
    storeNumber: s.storeNumber,
    color: dots[i].color,
    distancePx: Math.round(dist * 10) / 10,
    ambiguous: (claims.get(i) ?? 0) > dots[i].count || dots[i].count > 1 ||
      dist > ambiguousPx,
  }));
}

/** Thresholds a fit must meet to be used. */
export interface FitThresholds {
  minDotInliers: number;
  minSiteCoverage: number;
  maxResidualPx: number;
  /** Fewer dots than this can't constrain a six-parameter fit. */
  minDots: number;
}

/**
 * Why a transform is implausible for a north-up map, or null if it is fine:
 * x must grow east and y south, with little shear or rotation, and nearly the
 * same scale on both axes (Mercator keeps shape).
 */
export function implausible(t: Affine): string | null {
  const [a, b, , d, e] = t;
  if (!(a > 0) || !(e < 0)) return "map is mirrored or flipped";
  if (Math.abs(b) > 0.1 * a || Math.abs(d) > 0.1 * a) {
    return "map is rotated or sheared";
  }
  const aspect = a / -e;
  if (aspect < 0.85 || aspect > 1.15) {
    return `axes scaled differently (${aspect.toFixed(2)})`;
  }
  return null;
}

/** Why a fit misses the thresholds, or null if it meets all of them. */
export function failsThresholds(
  fit: MapFit,
  dots: Dot[],
  th: FitThresholds,
): string | null {
  const q = fit.quality;
  if (dots.length < th.minDots) {
    return `only ${dots.length} dots found (need ${th.minDots})`;
  }
  const shape = implausible(fit.transform);
  if (shape) return shape;
  if (q.dotInliers < th.minDotInliers) {
    return `dot inliers ${q.dotInliers.toFixed(2)} < ${th.minDotInliers}`;
  }
  if (q.siteCoverage < th.minSiteCoverage) {
    return `store coverage ${
      q.siteCoverage.toFixed(2)
    } < ${th.minSiteCoverage}`;
  }
  if (!(q.medianResidualPx <= th.maxResidualPx)) {
    return `median residual ${
      q.medianResidualPx.toFixed(1)
    }px > ${th.maxResidualPx}`;
  }
  return null;
}

/** Result of fitting one image. */
export interface MapFit {
  transform: Affine;
  quality: FitQuality;
  regionStates: string[];
  sitesConsidered: number;
}

/**
 * Pick up to `max` dots for the voting search, preferring single dots spread
 * across the image, so the search cost stays bounded on busy maps.
 */
export function sampleDots(dots: Dot[], max = 150): Dot[] {
  const singles = dots.filter((d) => d.count === 1);
  const pool = singles.length >= 10 ? singles : dots;
  if (pool.length <= max) return pool;
  const step = pool.length / max;
  const sorted = [...pool].sort((a, b) => a.x - b.x || a.y - b.y);
  return Array.from({ length: max }, (_, i) => sorted[Math.floor(i * step)]);
}

/**
 * Fit the image, trying each candidate region (all hinted states together,
 * then each state alone) as the starting extent, plus up to the last few
 * transforms that fitted earlier maps. Candidates that meet the thresholds
 * win over ones that don't; among each group the best score wins.
 */
export function fitMap(
  sites: Site[],
  dots: Dot[],
  states: string[],
  gatePx: number,
  size: { width: number; height: number },
  known: Affine[] = [],
  th: FitThresholds = {
    minDotInliers: 0.85,
    minSiteCoverage: 0.7,
    maxResidualPx: 3,
    minDots: 10,
  },
): MapFit | null {
  const projectedAll = sites.map((s) => mercator(s.latitude, s.longitude));
  const regions: string[][] = [
    states,
    ...(states.length > 1 ? states.map((s) => [s]) : []),
  ];
  const voteDots = sampleDots(dots);
  let best: MapFit | null = null;
  let bestPasses = false;
  const score = (q: FitQuality) => q.dotInliers * 0.6 + q.siteCoverage * 0.4;
  const consider = (t: Affine, region: string[], n: number) => {
    const refined = refine(t, projectedAll, dots, gatePx);
    const q = quality(refined, projectedAll, dots, gatePx, size);
    const fit = {
      transform: refined,
      quality: q,
      regionStates: region,
      sitesConsidered: n,
    };
    const passes = failsThresholds(fit, dots, th) === null;
    if (
      !best || (passes && !bestPasses) ||
      (passes === bestPasses && score(q) > score(best.quality))
    ) {
      best = fit;
      bestPasses = passes;
    }
  };
  for (const t of known.slice(-10)) consider(t, ["known"], sites.length);
  for (const region of regions) {
    const pick = sites
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => region.length === 0 || region.includes(s.state))
      .map(({ i }) => projectedAll[i]);
    const init = initFromExtents(pick, dots);
    if (init) consider(init, region, pick.length);
    for (const t of houghInit(pick, voteDots, size, gatePx)) {
      consider(t, region, pick.length);
    }
  }
  return best;
}

/** Colors counted on a map, by blob count. */
export function countColors(dots: Dot[]): Record<DotColor, number> {
  const c: Record<DotColor, number> = { green: 0, yellow: 0, red: 0 };
  for (const d of dots) c[d.color] += d.count;
  return c;
}
