import {
  type Affine,
  apply,
  countColors,
  failsThresholds,
  fitAffine,
  fitMap,
  mercator,
  readStores,
  type Site,
} from "./_geo.ts";
import { assert, assertEquals } from "jsr:@std/assert@1.0.13";
import jpeg from "npm:@jimp/jpeg-js@2.3.1";
import {
  decodeImage,
  detectDots,
  type DotColor,
  type Rgba,
  rgbToHsv,
} from "./_image.ts";

import { asOfText, matchesStormPost } from "./_storm.ts";

// Deterministic RNG so the synthetic maps are the same every run.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const RGB: Record<DotColor, [number, number, number]> = {
  green: [46, 160, 67],
  yellow: [245, 197, 24],
  red: [214, 39, 40],
};

function makeSites(): Site[] {
  const r = rng(7);
  const sites: Site[] = [];
  let n = 1;
  // Spread across Georgia and north Florida, plus a dense metro cluster.
  for (let i = 0; i < 220; i++) {
    const lat = 29.6 + r() * 5.2, lon = -85.2 + r() * 4.4;
    sites.push({
      storeNumber: String(n++),
      state: lat > 30.7 ? "GA" : "FL",
      latitude: lat,
      longitude: lon,
    });
  }
  for (let i = 0; i < 25; i++) {
    sites.push({
      storeNumber: String(n++),
      state: "GA",
      latitude: 33.7 + r() * 0.08,
      longitude: -84.4 + r() * 0.08,
    });
  }
  // Stores elsewhere that are not on this map.
  for (let i = 0; i < 60; i++) {
    sites.push({
      storeNumber: String(n++),
      state: "TX",
      latitude: 29 + r() * 4,
      longitude: -98 + r() * 4,
    });
  }
  return sites;
}

function draw(
  img: Rgba,
  x: number,
  y: number,
  rad: number,
  c: [number, number, number],
) {
  for (let dy = -rad; dy <= rad; dy++) {
    for (let dx = -rad; dx <= rad; dx++) {
      if (dx * dx + dy * dy > rad * rad) continue;
      const px = Math.round(x + dx), py = Math.round(y + dy);
      if (px < 0 || py < 0 || px >= img.width || py >= img.height) continue;
      const i = (py * img.width + px) * 4;
      img.data[i] = c[0];
      img.data[i + 1] = c[1];
      img.data[i + 2] = c[2];
    }
  }
}

/** Render a map: gray land, colored dots, a red storm cone, a legend. */
function renderMap(
  sites: Site[],
  truth: Map<string, DotColor>,
  t: Affine,
  w = 1100,
  h = 900,
) {
  const img: Rgba = {
    width: w,
    height: h,
    data: new Uint8Array(w * h * 4).fill(228),
  };
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  // Storm cone: far larger than a dot, must be ignored.
  for (let y = 600; y < 860; y++) {
    for (let x = 40; x < 40 + (y - 600); x++) draw(img, x, y, 0, [200, 30, 30]);
  }
  for (const s of sites) {
    const c = truth.get(s.storeNumber);
    if (!c) continue;
    const [x, y] = apply(t, ...mercator(s.latitude, s.longitude));
    draw(img, x, y, 4, RGB[c]);
  }
  // Legend swatches in a corner.
  draw(img, w - 60, 30, 4, RGB.green);
  draw(img, w - 60, 50, 4, RGB.yellow);
  draw(img, w - 60, 70, 4, RGB.red);
  return img;
}

function jpegRoundTrip(img: Rgba, quality = 80): Rgba {
  const enc = jpeg.encode({
    data: img.data,
    width: img.width,
    height: img.height,
  }, quality);
  return decodeImage(new Uint8Array(enc.data));
}

function scenario() {
  const sites = makeSites();
  const r = rng(11);
  const truth = new Map<string, DotColor>();
  for (const s of sites) {
    if (s.state === "TX") continue;
    const x = r();
    truth.set(s.storeNumber, x < 0.15 ? "red" : x < 0.3 ? "yellow" : "green");
  }
  // Pixel = k * mercator, north up, with a slight horizontal stretch.
  const [x0, y0] = mercator(35.2, -85.6);
  const k = 175;
  const t: Affine = [k * 1.03, 0, -k * 1.03 * x0 + 30, 0, -k, k * y0 + 20];
  return { sites, truth, t };
}

Deno.test("hsv classes the map palette", () => {
  assert(rgbToHsv(...RGB.red)[0] < 15 || rgbToHsv(...RGB.red)[0] > 340);
  const y = rgbToHsv(...RGB.yellow)[0];
  assert(y >= 40 && y <= 70);
  const g = rgbToHsv(...RGB.green)[0];
  assert(g >= 85 && g <= 165);
});

Deno.test("affine fit recovers a known transform", () => {
  const t: Affine = [2, 0.1, 5, -0.2, -3, 7];
  const pairs = [[0, 0], [1, 0], [0, 1], [3, 4]].map(([x, y]) => ({
    p: [x, y] as [number, number],
    q: apply(t, x, y),
  }));
  const f = fitAffine(pairs)!;
  f.forEach((v, i) => assert(Math.abs(v - t[i]) < 1e-9));
});

Deno.test("synthetic storm map: fit, then read every store's color", () => {
  const { sites, truth, t } = scenario();
  const img = jpegRoundTrip(renderMap(sites, truth, t));
  const { dots, dotArea } = detectDots(img);
  assert(dotArea > 20 && dotArea < 90, `dot area ${dotArea}`);
  const gate = Math.max(6, Math.sqrt(dotArea / Math.PI) * 2.5);
  const fit = fitMap(sites, dots, ["GA", "FL"], gate, img)!;
  assert(fit.quality.dotInliers > 0.9, JSON.stringify(fit.quality));
  assert(fit.quality.siteCoverage > 0.9, JSON.stringify(fit.quality));
  assert(fit.quality.medianResidualPx < 2, JSON.stringify(fit.quality));

  const readings = readStores(fit.transform, sites, dots, gate, img);
  const clear = readings.filter((x) => !x.ambiguous);
  const wrong = clear.filter((x) => truth.get(x.storeNumber) !== x.color);
  assertEquals(wrong, []);
  // Spread-out stores are nearly all read; the metro cluster is flagged.
  const onImage = (n: string) => {
    const s = sites.find((x) => x.storeNumber === n)!;
    const [x, y] = apply(t, ...mercator(s.latitude, s.longitude));
    return x >= 0 && y >= 0 && x < img.width && y < img.height;
  };
  const spread = [...truth.keys()].filter((n) =>
    Number(n) <= 220 && onImage(n)
  );
  const readSpread = clear.filter((x) => Number(x.storeNumber) <= 220).length;
  assert(readSpread / spread.length > 0.85, `${readSpread}/${spread.length}`);
  const metro = readings.filter((x) =>
    Number(x.storeNumber) > 220 && Number(x.storeNumber) <= 245
  );
  assert(metro.filter((x) => x.ambiguous).length >= metro.length * 0.5);
  // Stores off the map get no reading at all.
  assertEquals(readings.filter((x) => Number(x.storeNumber) > 245), []);
  const c = countColors(dots);
  assert(c.red > 0 && c.yellow > 0 && c.green > 0);
});

Deno.test("a fit from the wrong region is rejected by its quality score", () => {
  const { sites, truth, t } = scenario();
  const img = jpegRoundTrip(renderMap(sites, truth, t));
  const { dots, dotArea } = detectDots(img);
  const gate = Math.max(6, Math.sqrt(dotArea / Math.PI) * 2.5);
  const texasOnly = sites.filter((s) => s.state === "TX");
  const fit = fitMap(texasOnly, dots, ["TX"], gate, img)!;
  assert(
    fit.quality.dotInliers < 0.7 || fit.quality.siteCoverage < 0.7,
    JSON.stringify(fit.quality),
  );
});

Deno.test("PNG decodes to the same pixels", async () => {
  const { encode } = await import("npm:fast-png@8.0.0");
  const img: Rgba = {
    width: 3,
    height: 2,
    data: new Uint8Array([
      255,
      0,
      0,
      255,
      0,
      255,
      0,
      255,
      0,
      0,
      255,
      255,
      1,
      2,
      3,
      255,
      4,
      5,
      6,
      255,
      7,
      8,
      9,
      255,
    ]),
  };
  const png = encode({ width: 3, height: 2, data: img.data, channels: 4 });
  assertEquals(decodeImage(png).data, img.data);
});

Deno.test("storm post text: filter and as-of caption", () => {
  assert(
    matchesStormPost(
      "Our #whindex status maps reflect our closures as of 2pm today",
      ["whindex"],
    ),
  );
  assert(!matchesStormPost("Try our new pecan waffle", ["whindex"]));
  assertEquals(
    asOfText(
      "Our #whindex status maps reflect our closures as of 2pm today in advance of #HurricaneMilton.",
    ),
    "2pm today in advance of #HurricaneMilton",
  );
  assertEquals(asOfText("no time here"), null);
});

import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261217.93";
import { mapName, model } from "./storm_maps.ts";
import { pngSize } from "./_image.ts";
import { encode as encodePng } from "npm:fast-png@8.0.0";

Deno.test("4-bit palette PNGs decode to the right colors", () => {
  // 3x1 image, palette [green, yellow, red], indices 0,1,2 packed 4 bits each.
  const png = encodePng({
    width: 3,
    height: 1,
    depth: 4,
    channels: 1,
    data: new Uint8Array([0x01, 0x20]),
    palette: [[46, 160, 67], [245, 197, 24], [214, 39, 40]],
  });
  const img = decodeImage(png);
  assertEquals([...img.data.slice(0, 12)], [
    46,
    160,
    67,
    255,
    245,
    197,
    24,
    255,
    214,
    39,
    40,
    255,
  ]);
});

Deno.test("an oversized PNG is refused from its header, before inflating", () => {
  const png = encodePng({
    width: 4,
    height: 4,
    data: new Uint8Array(64),
    channels: 4,
  });
  assertEquals(pngSize(png), { width: 4, height: 4 });
  let threw = false;
  try {
    decodeImage(png, 10);
  } catch (e) {
    threw = (e as Error).message.includes("over the 10-pixel limit");
  }
  assert(threw);
});

Deno.test("mapName keeps distinct post ids distinct", () => {
  assertEquals(mapName("1844033324483764556", 0), "1844033324483764556-0");
  assert(mapName("a/b", 0) !== mapName("a?b", 0));
});

Deno.test("extract: a dead image is recorded and retried, a good map is read once", async () => {
  const { sites, truth, t } = scenario();
  const dir = await Deno.makeTempDir();
  const good = `${dir}/map.jpg`;
  const img = renderMap(sites, truth, t);
  await Deno.writeFile(
    good,
    jpeg.encode({ data: img.data, width: img.width, height: img.height }, 85)
      .data,
  );
  const now = new Date().toISOString();
  const posts = [
    {
      id: "1",
      createdAt: now,
      text: "#whindex status map as of 2pm",
      media: [{ type: "photo", url: `file://${good}` }],
    },
    {
      id: "2",
      createdAt: now,
      text: "#whindex update",
      media: [{ type: "photo", url: `file://${dir}/missing.jpg` }],
    },
    {
      id: "3",
      createdAt: now,
      text: "new pecan waffle",
      media: [{ type: "photo", url: `file://${good}` }],
    },
  ];
  const stored: Array<{ name: string; attributes: Record<string, unknown> }> =
    [];
  const run = async () => {
    const tc = createModelTestContext({
      globalArgs: {
        storesModel: "waffle-house-locator",
        userAgent: "test",
        minDotInliers: 0.85,
        minSiteCoverage: 0.7,
        maxResidualPx: 3,
        minDots: 10,
        maxImageBytes: 15_000_000,
        colors: {
          green: { hueMin: 85, hueMax: 165, satMin: 0.35, valMin: 0.3 },
          yellow: { hueMin: 40, hueMax: 70, satMin: 0.45, valMin: 0.55 },
          red: { hueMin: 340, hueMax: 15, satMin: 0.45, valMin: 0.35 },
        },
      },
      definition: { name: "storm-maps" },
    });
    const ctx = tc.context as unknown as Record<string, unknown>;
    ctx.readModelData = (m: string, spec?: string) =>
      Promise.resolve(
        m === "waffle-house-locator" && spec === "fleet"
          ? [{ name: "fleet-current", attributes: { stores: sites } }]
          : m === "storm-maps" && spec === "map"
          ? [...stored]
          : [],
      );
    await model.methods.extract.execute(
      {
        posts,
        keywords: ["whindex"],
        states: ["GA", "FL"],
        maxAgeHours: 36,
        maxAttempts: 2,
        reprocess: false,
      },
      ctx as never,
    );
    for (const w of tc.getWrittenResources()) {
      if (w.specName !== "map") continue;
      const i = stored.findIndex((s) => s.name === w.name);
      const rec = {
        name: w.name,
        attributes: w.data as Record<string, unknown>,
      };
      if (i >= 0) stored[i] = rec;
      else stored.push(rec);
    }
    return tc.getWrittenResources();
  };

  const first = await run();
  const maps = first.filter((w) => w.specName === "map");
  assertEquals(maps.map((w) => w.name).sort(), ["1-0", "2-0"]);
  const okMap = maps.find((w) => w.name === "1-0")!.data as {
    accepted: boolean;
    readings: unknown[];
  };
  const dead = maps.find((w) => w.name === "2-0")!.data as {
    failed: boolean;
    attempts: number;
  };
  assert(okMap.accepted);
  assert(okMap.readings.length > 100);
  assertEquals([dead.failed, dead.attempts], [true, 1]);
  const status = first.find((w) => w.specName === "stormStatus")!.data as {
    counts: { red: number; ambiguous: number };
    stores: Array<{ storeNumber: string; color: string; ambiguous: boolean }>;
  };
  assert(status.counts.red > 0);
  for (const s of status.stores) {
    if (!s.ambiguous) assertEquals(s.color, truth.get(s.storeNumber));
  }

  // Second run: the good map is not refit; the dead one gets its last try.
  const second = await run();
  assertEquals(second.filter((w) => w.specName === "map").map((w) => w.name), [
    "2-0",
  ]);
  // Third run: attempts exhausted, nothing is reprocessed, status still built.
  const third = await run();
  assertEquals(third.filter((w) => w.specName === "map"), []);
  assertEquals(third.filter((w) => w.specName === "stormStatus").length, 1);
});

Deno.test("random colored specks never yield an accepted fit", () => {
  const { sites } = scenario();
  const r = rng(99);
  for (let k = 0; k < 6; k++) {
    const img: Rgba = {
      width: 800,
      height: 600,
      data: new Uint8Array(800 * 600 * 4).fill(230),
    };
    for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
    const n = 10 + Math.floor(r() * 30);
    for (let i = 0; i < n; i++) {
      draw(
        img,
        r() * 800,
        r() * 600,
        4,
        [RGB.red, RGB.green, RGB.yellow][i % 3],
      );
    }
    const { dots, dotArea } = detectDots(img);
    const gate = Math.max(6, Math.sqrt(dotArea / Math.PI) * 2.5);
    const th = {
      minDotInliers: 0.85,
      minSiteCoverage: 0.7,
      maxResidualPx: 3,
      minDots: 10,
    };
    const fit = fitMap(sites, dots, [], gate, img, [], th);
    assert(!fit || failsThresholds(fit, dots, th) !== null);
  }
});

Deno.test("glyph fragments don't shrink the dot-size estimate", () => {
  const img: Rgba = {
    width: 400,
    height: 300,
    data: new Uint8Array(400 * 300 * 4).fill(230),
  };
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  // 20 real dots (radius 4) and 60 small red fragments (radius 1).
  for (let i = 0; i < 20; i++) draw(img, 20 + i * 18, 40, 4, RGB.green);
  for (let i = 0; i < 60; i++) {
    draw(img, 10 + (i % 30) * 13, 150 + Math.floor(i / 30) * 30, 1, RGB.red);
  }
  const { dots, dotArea } = detectDots(img);
  assert(dotArea > 30, `dot area ${dotArea}`);
  assertEquals(
    dots.filter((d) => d.color === "green" && d.count === 1).length,
    20,
  );
  assertEquals(dots.filter((d) => d.color === "red").length, 0);
});
