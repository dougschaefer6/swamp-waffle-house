import { z } from "npm:zod@4.3.6";
import {
  decodeImage,
  DEFAULT_BANDS,
  detectDots,
  type DotColor,
} from "./_image.ts";
import {
  type Affine,
  countColors,
  failsThresholds,
  fitMap,
  readStores,
  type Site,
} from "./_geo.ts";
import { asOfText, matchesStormPost } from "./_storm.ts";

const ColorBandSchema = z.object({
  hueMin: z.number().min(0).max(360),
  hueMax: z.number().min(0).max(360),
  satMin: z.number().min(0).max(1),
  valMin: z.number().min(0).max(1),
});

/** Global arguments: where the stores come from and how strict a fit must be. */
const GlobalArgsSchema = z.object({
  storesModel: z.string().default("waffle-house-locator").describe(
    "Name of the @dougschaefer/waffle-house-locator instance whose fleet-current snapshot supplies store locations",
  ),
  userAgent: z.string().default(
    "swamp-waffle-house/1 (+https://github.com/dougschaefer6/swamp-waffle-house)",
  ).describe(
    "User-Agent sent when downloading images",
  ),
  minDotInliers: z.number().min(0).max(1).default(0.85).describe(
    "Reject a map unless at least this share of its dots sit on a store",
  ),
  minSiteCoverage: z.number().min(0).max(1).default(0.7).describe(
    "Reject a map unless at least this share of the stores inside it have a dot. Maps that draw only closed stores fail this, by design: an unfitted map never publishes",
  ),
  maxResidualPx: z.number().positive().default(3).describe(
    "Reject a map whose median dot-to-store distance exceeds this many pixels",
  ),
  minDots: z.number().int().min(3).default(10).describe(
    "Reject a map with fewer dots than this; too few can't pin down the fit",
  ),
  maxImageBytes: z.number().int().positive().default(15_000_000),
  colors: z.object({
    green: ColorBandSchema,
    yellow: ColorBandSchema,
    red: ColorBandSchema,
  }).default(DEFAULT_BANDS).describe(
    "Hue bands for the dot colors; red wraps, so hueMin > hueMax",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const PostInputSchema = z.object({
  id: z.string(),
  createdAt: z.string().nullable().optional(),
  text: z.string().default(""),
  url: z.string().nullable().optional(),
  media: z.array(z.object({
    mediaKey: z.string().optional(),
    type: z.string().default("photo"),
    url: z.string().nullable(),
  })).default([]),
});
type PostInput = z.infer<typeof PostInputSchema>;

const ReadingSchema = z.object({
  storeNumber: z.string(),
  color: z.enum(["green", "yellow", "red"]),
  distancePx: z.number(),
  ambiguous: z.boolean(),
});

const MapSchema = z.object({
  postId: z.string(),
  postUrl: z.string().nullable(),
  postedAt: z.string().nullable(),
  asOf: z.string().nullable().describe(
    "The caption's 'as of ...' phrase, verbatim",
  ),
  imageUrl: z.string(),
  imageSha256: z.string().nullable().describe("Null when the download failed"),
  width: z.number().nullable(),
  height: z.number().nullable(),
  dotCounts: z.object({
    green: z.number(),
    yellow: z.number(),
    red: z.number(),
  }),
  accepted: z.boolean().describe(
    "Whether the fit met every threshold; only accepted maps feed storm-status",
  ),
  rejectedBecause: z.string().nullable(),
  failed: z.boolean().describe(
    "True when the image could not be downloaded or decoded; retried on later runs up to maxAttempts",
  ),
  attempts: z.number().int().describe("Download/decode attempts so far"),
  fit: z.object({
    transform: z.array(z.number()).length(6),
    regionStates: z.array(z.string()),
    dotInliers: z.number(),
    siteCoverage: z.number(),
    medianResidualPx: z.number().nullable(),
  }).nullable(),
  readings: z.array(ReadingSchema),
  processedAt: z.iso.datetime(),
});
type MapRecord = z.infer<typeof MapSchema>;

const StatusSchema = z.object({
  updatedAt: z.iso.datetime(),
  maxAgeHours: z.number(),
  mapsUsed: z.array(z.string()),
  counts: z.object({
    green: z.number(),
    yellow: z.number(),
    red: z.number(),
    ambiguous: z.number(),
  }).describe("green, yellow and red count clear readings only"),
  stores: z.array(z.object({
    storeNumber: z.string(),
    color: z.enum(["green", "yellow", "red"]),
    ambiguous: z.boolean(),
    postId: z.string(),
    postUrl: z.string().nullable(),
    postedAt: z.string().nullable(),
    asOf: z.string().nullable(),
  })),
});

interface DataRecord {
  name: string;
  attributes: Record<string, unknown>;
}

interface Ctx {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: { info: (msg: string, props?: Record<string, unknown>) => void };
  writeResource: (
    spec: string,
    instance: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readModelData?: (model: string, spec?: string) => Promise<DataRecord[]>;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Download an image, stopping as soon as it passes `maxBytes`. */
async function download(url: string, g: GlobalArgs): Promise<Uint8Array> {
  const res = await fetch(url, {
    headers: { "user-agent": g.userAgent },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`GET ${url} -> HTTP ${res.status} ${text.slice(0, 120)}`);
  }
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > g.maxImageBytes) {
    await res.body?.cancel();
    throw new Error(`${url} is ${declared} bytes, over maxImageBytes`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.body ?? new ReadableStream<Uint8Array>()) {
    total += chunk.byteLength;
    if (total > g.maxImageBytes) {
      throw new Error(`${url} passed maxImageBytes while downloading`);
    }
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Data name for one image of one post. */
export function mapName(postId: string, index: number): string {
  const safe = postId.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 60);
  // Keep names distinct when unsafe characters collapse to the same text.
  const tag = safe === postId
    ? ""
    : `-${
      [...postId].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)
        .toString(36)
    }`;
  return `${safe}${tag}-${index}`;
}

function byStoreNumber(a: { storeNumber: string }, b: { storeNumber: string }) {
  const na = Number(a.storeNumber), nb = Number(b.storeNumber);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a.storeNumber.localeCompare(b.storeNumber);
}

/**
 * `@dougschaefer/waffle-house-storm-maps` model — reads Waffle House's
 * color-coded storm status maps (green full menu, yellow limited menu, red
 * closed) into per-store readings.
 *
 * It takes posts in the shape `@dougschaefer/x-posts` keeps them, keeps the
 * ones whose text matches the storm keywords, and processes each attached
 * image once (by post and image position; an identical image already fitted
 * under another post is reused by its hash). For an image it finds the
 * colored dots by hue, aligns the map to the real store locations from the
 * locator model (a voting search over scale and offset, then trimmed
 * closest-point refinement, so cropped maps still fit), and gives each store
 * inside the map the color of the dot on its location. Stores that share a
 * dot, sit in a blob of overlapping dots, or whose dot is further off than the
 * fit's typical error are marked ambiguous. A map is accepted only if its fit
 * is plausible and clears the dot, coverage and residual thresholds; a
 * rejected map is stored with the reason and contributes nothing, so a bad
 * fit can never turn into false closures. An image that can't be downloaded
 * or decoded is recorded and retried a few times, never blocking the rest.
 * `storm-status` then holds each store's latest reading from accepted maps
 * within a time window.
 *
 * Unofficial; not affiliated with Waffle House, Inc.
 */
export const model = {
  type: "@dougschaefer/waffle-house-storm-maps",
  version: "2026.12.17.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    map: {
      description:
        "One processed storm map image: fit, quality and per-store readings",
      schema: MapSchema,
      lifetime: "180d",
      garbageCollection: 5,
    },
    stormStatus: {
      description:
        "Each store's latest reading from accepted maps within the time window",
      schema: StatusSchema,
      lifetime: "infinite",
      garbageCollection: 200,
    },
  },
  methods: {
    extract: {
      description:
        "Process new storm-map images from the given posts (only posts matching the keywords, each image once), fit each to the store locations, store per-store readings, and rebuild storm-status from accepted maps in the time window",
      arguments: z.object({
        posts: z.array(PostInputSchema).describe(
          "Posts as @dougschaefer/x-posts stores them; a hand-built list with file:// or https image URLs works for backfills",
        ),
        keywords: z.array(z.string()).default([
          "whindex",
          "status map",
          "storm map",
        ]).describe(
          "A post is processed only if its text contains one of these",
        ),
        states: z.array(z.string()).default([]).describe(
          "States the maps are expected to cover; narrows and speeds up the fit. Empty means every state",
        ),
        maxAgeHours: z.number().positive().default(36).describe(
          "Readings older than this (by post time) drop out of storm-status",
        ),
        maxAttempts: z.number().int().min(1).max(10).default(3).describe(
          "Tries for an image that fails to download or decode",
        ),
        reprocess: z.boolean().default(false).describe(
          "Process images again even if seen before",
        ),
      }),
      execute: async (
        args: {
          posts: PostInput[];
          keywords: string[];
          states: string[];
          maxAgeHours: number;
          maxAttempts: number;
          reprocess: boolean;
        },
        context: Ctx,
      ) => {
        const g = context.globalArgs;
        if (!context.readModelData) {
          throw new Error("This swamp version does not provide readModelData");
        }
        context.logger.info(
          "Storm maps: {posts} posts offered, keywords {keywords}",
          { posts: args.posts.length, keywords: args.keywords.join(", ") },
        );
        const fleet = (await context.readModelData(g.storesModel, "fleet"))
          .find((r) => r.name === "fleet-current");
        if (!fleet) {
          throw new Error(
            `No fleet-current data on ${g.storesModel}; run its sync first`,
          );
        }
        const sites: Site[] =
          (fleet.attributes.stores as Array<Record<string, unknown>>)
            .filter((s) =>
              typeof s.latitude === "number" &&
              typeof s.longitude === "number" &&
              Math.abs(s.latitude) <= 85 && Math.abs(s.longitude) <= 180 &&
              !(s.latitude === 0 && s.longitude === 0)
            )
            .map((s) => ({
              storeNumber: String(s.storeNumber),
              state: String(s.state),
              latitude: s.latitude as number,
              longitude: s.longitude as number,
            }));

        // Every map this model has stored, latest version of each.
        const priorMaps = new Map<string, MapRecord>();
        for (
          const r of await context.readModelData(context.definition.name, "map")
        ) {
          priorMaps.set(r.name, r.attributes as unknown as MapRecord);
        }
        const bySha = new Map<string, MapRecord>();
        for (const m of priorMaps.values()) {
          if (m.imageSha256 && !m.failed) bySha.set(m.imageSha256, m);
        }
        const th = {
          minDotInliers: g.minDotInliers,
          minSiteCoverage: g.minSiteCoverage,
          maxResidualPx: g.maxResidualPx,
          minDots: g.minDots,
        };
        // Transforms of recently accepted maps, newest last, without repeats.
        const known: Affine[] = [];
        const seenT = new Set<string>();
        for (
          const m of [...priorMaps.values()]
            .filter((m) => m.accepted && m.fit)
            .sort((a, b) => a.processedAt.localeCompare(b.processedAt))
        ) {
          const key = m.fit!.transform.map((v) => v.toFixed(3)).join(",");
          if (!seenT.has(key)) {
            seenT.add(key);
            known.push(m.fit!.transform as Affine);
          }
        }

        const handles: Array<{ name: string }> = [];
        let processed = 0, skippedPosts = 0;
        for (const post of args.posts) {
          if (!matchesStormPost(post.text, args.keywords)) {
            skippedPosts++;
            continue;
          }
          for (let i = 0; i < post.media.length; i++) {
            const media = post.media[i];
            if (media.type !== "photo" || !media.url) continue;
            const name = mapName(post.id, i);
            const prior = priorMaps.get(name);
            if (prior && !args.reprocess) {
              if (!prior.failed || prior.attempts >= args.maxAttempts) continue;
            }
            const base = {
              postId: post.id,
              postUrl: post.url ?? null,
              postedAt: post.createdAt ?? null,
              asOf: asOfText(post.text),
              imageUrl: media.url,
              processedAt: new Date().toISOString(),
            };
            let record: MapRecord;
            try {
              const bytes = await download(media.url, g);
              const sha = await sha256(bytes);
              const same = !args.reprocess ? bySha.get(sha) : undefined;
              if (same) {
                record = {
                  ...same,
                  ...base,
                  imageSha256: sha,
                  attempts: 1,
                  failed: false,
                };
              } else {
                const img = decodeImage(bytes);
                const { dots, dotArea } = detectDots(img, g.colors);
                const gate = Math.max(6, Math.sqrt(dotArea / Math.PI) * 2.5);
                const fit = dots.length >= 3
                  ? fitMap(sites, dots, args.states, gate, img, known, th)
                  : null;
                const rejectedBecause = fit
                  ? failsThresholds(fit, dots, th)
                  : `only ${dots.length} dots found`;
                const accepted = rejectedBecause === null;
                const med = fit?.quality.medianResidualPx ?? Infinity;
                // Real dots land within about a pixel of their store; read
                // only dots within a few times the fit's typical error.
                const readGate = Math.min(gate, Math.max(2.5, 3 * med));
                const ambiguousPx = Math.max(1.5, 2 * med);
                record = {
                  ...base,
                  imageSha256: sha,
                  width: img.width,
                  height: img.height,
                  dotCounts: countColors(dots),
                  accepted,
                  rejectedBecause,
                  failed: false,
                  attempts: (prior?.attempts ?? 0) + 1,
                  fit: fit
                    ? {
                      transform: fit.transform,
                      regionStates: fit.regionStates,
                      dotInliers: fit.quality.dotInliers,
                      siteCoverage: fit.quality.siteCoverage,
                      medianResidualPx: Number.isFinite(med) ? med : null,
                    }
                    : null,
                  readings: accepted && fit
                    ? readStores(
                      fit.transform,
                      sites,
                      dots,
                      readGate,
                      img,
                      ambiguousPx,
                    )
                    : [],
                };
                if (accepted && fit) known.push(fit.transform);
                bySha.set(sha, record);
              }
            } catch (e) {
              const attempts = (prior?.attempts ?? 0) + 1;
              record = {
                ...base,
                imageSha256: null,
                width: null,
                height: null,
                dotCounts: { green: 0, yellow: 0, red: 0 },
                accepted: false,
                rejectedBecause:
                  `image failed (attempt ${attempts} of ${args.maxAttempts}): ${
                    e instanceof Error ? e.message : String(e)
                  }`,
                failed: true,
                attempts,
                fit: null,
                readings: [],
              };
            }
            handles.push(await context.writeResource("map", name, record));
            priorMaps.set(name, record);
            processed++;
            context.logger.info(
              "Storm map {name}: {verdict}; {green} green, {yellow} yellow, {red} red dots; {readings} stores read",
              {
                name,
                verdict: record.accepted
                  ? "accepted"
                  : `rejected (${record.rejectedBecause})`,
                ...record.dotCounts,
                readings: record.readings.length,
              },
            );
          }
        }

        // storm-status: latest accepted reading per store within the window.
        const cutoff = Date.now() - args.maxAgeHours * 3_600_000;
        const accepted = [...priorMaps.values()].filter((m) => m.accepted);
        const undated =
          accepted.filter((m) =>
            !m.postedAt || Number.isNaN(Date.parse(m.postedAt))
          ).length;
        const fresh = accepted
          .filter((m) => m.postedAt && Date.parse(m.postedAt) >= cutoff)
          .sort((a, b) => Date.parse(a.postedAt!) - Date.parse(b.postedAt!));
        const byStore = new Map<
          string,
          z.infer<typeof StatusSchema>["stores"][number]
        >();
        const used = new Set<string>();
        for (const m of fresh) {
          for (const r of m.readings) {
            byStore.set(r.storeNumber, {
              storeNumber: r.storeNumber,
              color: r.color as DotColor,
              ambiguous: r.ambiguous,
              postId: m.postId,
              postUrl: m.postUrl,
              postedAt: m.postedAt,
              asOf: m.asOf,
            });
            used.add(m.postId);
          }
        }
        const stores = [...byStore.values()].sort(byStoreNumber);
        const counts = { green: 0, yellow: 0, red: 0, ambiguous: 0 };
        for (const s of stores) {
          if (s.ambiguous) counts.ambiguous++;
          else counts[s.color]++;
        }
        handles.push(
          await context.writeResource("stormStatus", "storm-status", {
            updatedAt: new Date().toISOString(),
            maxAgeHours: args.maxAgeHours,
            mapsUsed: [...used],
            counts,
            stores,
          }),
        );
        context.logger.info(
          "Storm status: {processed} images processed, {skipped} posts without keywords; {stores} stores from {maps} posts{undated}",
          {
            processed,
            skipped: skippedPosts,
            stores: stores.length,
            maps: used.size,
            undated: undated
              ? `; ${undated} accepted maps have no post time and are left out`
              : "",
          },
        );
        return { dataHandles: handles };
      },
    },
  },
};
