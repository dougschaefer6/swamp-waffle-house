/**
 * `@dougschaefer/waffle-house-locator`: per-store operating status from Waffle
 * House's public store locator.
 *
 * The locator (locations.wafflehouse.com) is a SOCi / Where2GetIt site. Its
 * search endpoint, called with the public app key that every store page embeds,
 * returns the whole fleet in one request, and each record carries
 * `location.opening_status` (`open`, `temporarily_closed`, `not_selected`) and
 * `location.reopen_date`. `sync` makes that one request, maps each store to
 * open / closed / unknown (never `limited`: the locator has no such field), and
 * writes a fleet snapshot plus a diff against the previous snapshot.
 *
 * Unofficial; not affiliated with Waffle House, Inc.
 */

import { z } from "npm:zod@4.3.6";
import tzlookup from "npm:@photostructure/tz-lookup@11.8.0";
import {
  checkHours,
  countByStatus,
  diffSnapshots,
  extractAppKey,
  parseLocatorResponse,
  type StoreObservation,
} from "./_parse.ts";

const GlobalArgsSchema = z.object({
  searchUrl: z.string().url().default(
    "https://locations.wafflehouse.com/rest/locatorsearch",
  ).describe("Locator search endpoint"),
  appKey: z.string().optional().describe(
    "Public W2GI app key. Leave unset to read it from discoveryPage on each run, which survives key rotation",
  ),
  discoveryPage: z.string().url().default(
    "https://locations.wafflehouse.com/atlanta-ga-1996/",
  ).describe("Any store page; used to read the current app key"),
  userAgent: z.string().default(
    "swamp-waffle-house/1 (+https://github.com/dougschaefer6/swamp-waffle-house)",
  ).describe("User-Agent sent with every request"),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const StoreSchema = z.object({
  storeNumber: z.string(),
  name: z.string(),
  address1: z.string(),
  address2: z.string().nullable(),
  city: z.string(),
  state: z.string(),
  postalCode: z.string(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
  url: z.string().nullable(),
  sourceStatus: z.string().nullable(),
  status: z.enum(["open", "closed", "unknown"]),
  unknownReason: z.string().nullable(),
  scheduled: z.boolean(),
  reopenDate: z.string().nullable(),
  notes: z.string().nullable(),
  hours: z.record(z.string(), z.array(z.string())).nullable().describe(
    "Posted weekly hours by lowercase day name; 00:00-00:00 is 24 hours, an empty list is closed that day",
  ),
  timeZone: z.string().nullable().describe(
    "IANA time zone from the store's coordinates",
  ),
  hoursToday: z.string().nullable().describe(
    "Today's posted hours in local time at observedAt: '24 hours', a range, 'closed', or null if none posted",
  ),
  openNow: z.boolean().nullable().describe(
    "Inside posted hours at the fleet's observedAt. False when closed; null when status is unknown or no hours are posted",
  ),
  observedAt: z.iso.datetime().describe(
    "When this store was last seen in a locator answer; older than the fleet's observedAt after a regional sync",
  ),
});

const CountsSchema = z.object({
  open: z.number(),
  closed: z.number(),
  unknown: z.number(),
  closedScheduled: z.number(),
  openNow: z.number().describe("Open stores inside their posted hours"),
  outsideHours: z.number().describe("Open stores outside their posted hours"),
  noHours: z.number().describe("Open stores with no posted hours"),
});

const FleetSchema = z.object({
  source: z.literal("locator"),
  observedAt: z.iso.datetime(),
  center: z.string(),
  radiusMiles: z.number(),
  truncated: z.boolean().describe(
    "True when a regional answer filled the limit and may be missing stores; a full sweep that fills it fails instead",
  ),
  partial: z.boolean().describe(
    "True when this sync covered only part of the fleet; stores it did not return keep their previous observation",
  ),
  storeCount: z.number(),
  counts: CountsSchema,
  stores: z.array(StoreSchema),
});

const ChangesSchema = z.object({
  observedAt: z.iso.datetime(),
  previousObservedAt: z.iso.datetime().nullable(),
  added: z.array(z.string()),
  removed: z.array(z.string()),
  changed: z.array(z.object({
    storeNumber: z.string(),
    name: z.string(),
    state: z.string(),
    from: z.enum(["open", "closed", "unknown"]),
    to: z.enum(["open", "closed", "unknown"]),
    sourceFrom: z.string().nullable(),
    sourceTo: z.string().nullable(),
    reopenDate: z.string().nullable(),
  })),
});

type Fleet = z.infer<typeof FleetSchema>;

interface Ctx {
  globalArgs: GlobalArgs;
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (
    spec: string,
    instance: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource?: (
    instance: string,
  ) => Promise<Record<string, unknown> | null>;
}

/**
 * Fetch text, retrying 429 and 5xx twice with backoff (honouring a
 * Retry-After of up to a minute). Errors carry a short excerpt of the body.
 */
async function fetchText(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<string> {
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.text();
    if (res.ok) return body;
    last = `${init.method ?? "GET"} ${url} -> HTTP ${res.status}: ${
      body.replace(/\s+/g, " ").slice(0, 160)
    }`;
    if (res.status !== 429 && res.status < 500) break;
    const h = res.headers.get("retry-after");
    const ra = h === null || h.trim() === "" ? NaN : Number(h);
    await new Promise((r) =>
      setTimeout(
        r,
        Number.isFinite(ra) && ra >= 0
          ? Math.min(ra, 60) * 1000
          : 2000 * 2 ** attempt,
      )
    );
  }
  throw new Error(last);
}

/** Parse JSON, failing with a clear message when the body is not JSON. */
function parseJson(raw: string, what: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(
      `${what} was not JSON: ${raw.replace(/\s+/g, " ").slice(0, 160)}`,
    );
  }
}

/** IANA time zone for a coordinate, or null when it can't be placed. */
export function timeZoneFor(
  lat: number | null,
  lon: number | null,
): string | null {
  if (lat === null || lon === null) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) {
    return null;
  }
  try {
    const tz = tzlookup(lat, lon);
    return tz.startsWith("Etc/") ? null : tz;
  } catch {
    return null;
  }
}

async function resolveAppKey(g: GlobalArgs): Promise<string> {
  if (g.appKey) return g.appKey;
  const html = await fetchText(g.discoveryPage, {
    headers: { "user-agent": g.userAgent, accept: "text/html" },
    redirect: "follow",
  }, 30_000);
  const key = extractAppKey(html);
  if (!key) {
    throw new Error(
      `No app key found on ${g.discoveryPage}; the locator page layout may have changed`,
    );
  }
  return key;
}

/** The locator status behavior. */
export const model = {
  type: "@dougschaefer/waffle-house-locator",
  version: "2026.12.17.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    fleet: {
      description:
        "Every store the locator returned on one sync, with its mapped status",
      schema: FleetSchema,
      lifetime: "infinite",
      garbageCollection: 200,
    },
    changes: {
      description:
        "Stores added, removed, or changed in status since the previous sync",
      schema: ChangesSchema,
      lifetime: "infinite",
      garbageCollection: 2000,
    },
  },
  methods: {
    sync: {
      description:
        "Fetch every store within radiusMiles of center from the locator in one request, map each to open / closed / unknown, check each open store against its posted hours in its own time zone, and write the fleet snapshot and its diff against the previous one. Refuses to write if the store count collapses versus the last snapshot, so a broken key or partial answer never publishes as mass closures.",
      arguments: z.object({
        center: z.string().default("30303").describe(
          "ZIP or address to search around",
        ),
        radiusMiles: z.number().positive().max(3000).default(3000).describe(
          "Search radius; 3000 covers the whole fleet",
        ),
        limit: z.number().int().positive().max(5000).default(3000).describe(
          "Maximum stores to return",
        ),
        minRetainedFraction: z.number().min(0).max(1).default(0.9).describe(
          "Fail if the fleet shrinks below this fraction of the previous full snapshot (full-radius syncs only)",
        ),
      }),
      execute: async (
        args: {
          center: string;
          radiusMiles: number;
          limit: number;
          minRetainedFraction: number;
        },
        context: Ctx,
      ) => {
        const g = context.globalArgs;
        context.logger.info(
          "Locator sync: searching {radius} miles around {center}",
          { radius: args.radiusMiles, center: args.center },
        );
        const appKey = await resolveAppKey(g);
        const body = {
          request: {
            appkey: appKey,
            formdata: {
              geoip: false,
              dataview: "store_default",
              limit: args.limit,
              geolocs: {
                geoloc: [{
                  addressline: args.center,
                  country: "US",
                  latitude: "",
                  longitude: "",
                }],
              },
              searchradius: String(args.radiusMiles),
            },
          },
        };
        const raw = await fetchText(g.searchUrl, {
          method: "POST",
          headers: {
            "user-agent": g.userAgent,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify(body),
        }, 120_000);
        const observedAt = new Date().toISOString();
        const returned = parseLocatorResponse(
          parseJson(raw, "Locator search response"),
        ).map((s) => ({
          ...s,
          observedAt,
        }));

        const previous = context.readResource
          ? await context.readResource("fleet-current") as Fleet | null
          : null;
        const fullSweep = args.radiusMiles >= 3000;
        // An answer that fills the limit may have been cut off. A full sweep
        // must not publish a capped fleet, even on a first run with nothing
        // to compare against.
        const truncated = returned.length >= args.limit;
        if (fullSweep && truncated) {
          throw new Error(
            `Locator returned ${returned.length} stores, exactly the limit of ${args.limit}; the answer may be cut off. Raise limit and sync again`,
          );
        }
        if (
          fullSweep && previous &&
          returned.length < previous.storeCount * args.minRetainedFraction
        ) {
          throw new Error(
            `Locator returned ${returned.length} stores, below ${args.minRetainedFraction} of the previous ${previous.storeCount}; refusing to write a partial fleet`,
          );
        }
        if (!fullSweep && !previous) {
          throw new Error(
            "Run a full sync (radiusMiles 3000) before a regional one: a regional sync merges into the full snapshot",
          );
        }

        // A full sweep replaces the fleet. A regional sweep overrides only the
        // stores it returned; the rest keep their earlier observedAt.
        type Observed = StoreObservation & {
          observedAt: string;
          timeZone?: string | null;
          hoursToday?: string | null;
          openNow?: boolean | null;
        };
        let stores: Observed[];
        if (fullSweep) {
          stores = returned;
        } else {
          const merged = new Map<string, Observed>(
            (previous?.stores ?? []).map((s) => [s.storeNumber, s]),
          );
          for (const s of returned) merged.set(s.storeNumber, s);
          stores = [...merged.values()].sort((a, b) =>
            Number(a.storeNumber) - Number(b.storeNumber) ||
            a.storeNumber.localeCompare(b.storeNumber)
          );
        }

        // Hours are checked at this sync's time for every store, including
        // ones a regional sync carried over, so openNow is never stale.
        const at = new Date(observedAt);
        const checked = stores.map((s) => {
          const timeZone = s.timeZone ?? timeZoneFor(s.latitude, s.longitude);
          const check = checkHours(s.hours ?? null, timeZone, at);
          return {
            ...s,
            hours: s.hours ?? null,
            timeZone,
            hoursToday: check.hoursToday,
            openNow: s.status === "open"
              ? check.openNow
              : s.status === "closed"
              ? false
              : null,
          };
        });
        const counts = {
          ...countByStatus(checked),
          openNow: checked.filter((s) => s.openNow === true).length,
          outsideHours:
            checked.filter((s) => s.status === "open" && s.openNow === false)
              .length,
          noHours:
            checked.filter((s) => s.status === "open" && s.openNow === null)
              .length,
        };
        const fleet: Fleet = {
          source: "locator",
          observedAt,
          center: args.center,
          radiusMiles: args.radiusMiles,
          partial: !fullSweep,
          truncated,
          storeCount: checked.length,
          counts,
          stores: checked,
        };

        const diff = diffSnapshots(previous?.stores ?? [], checked);
        if (!previous) diff.added = [];
        // Changes first: if the fleet write then fails, the next run diffs
        // against the old fleet again and nothing is lost.
        const handles = [
          await context.writeResource("changes", "changes-latest", {
            observedAt,
            previousObservedAt: previous?.observedAt ?? null,
            ...diff,
          }),
          await context.writeResource("fleet", "fleet-current", fleet),
        ];

        context.logger.info(
          "Locator sync: {storeCount} stores, {open} open ({openNow} inside posted hours, {outsideHours} outside, {noHours} no hours), {closed} closed ({closedScheduled} scheduled), {unknown} unknown; {changed} changed, {added} added, {removed} removed",
          {
            storeCount: checked.length,
            ...counts,
            changed: diff.changed.length,
            added: diff.added.length,
            removed: diff.removed.length,
          },
        );
        return { dataHandles: handles };
      },
    },
  },
};
