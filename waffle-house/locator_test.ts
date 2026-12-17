import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.13";
import {
  checkHours,
  countByStatus,
  DAYS,
  diffSnapshots,
  extractAppKey,
  parseDate,
  parseLocatorResponse,
  parsePoi,
} from "./_parse.ts";

// Shapes captured from the live locator on 2026-11-25, trimmed to read fields.
const open = {
  clientkey: "1996",
  name: "Waffle House #1996",
  address1: "135 ANDREW YOUNG",
  address2: "INT'L BLVD NW",
  city: "ATLANTA",
  state: "GA",
  postalcode: "30303",
  latitude: "33.75961",
  longitude: "-84.38916",
  website: "https://locations.wafflehouse.com/atlanta-ga-1996/",
  location: {
    opening_status: "open",
    reopen_date: "0000-00-00",
    opening_hours_notes: "",
  },
};
const remodel = {
  ...open,
  clientkey: "1700",
  name: "Waffle House #1700",
  location: { opening_status: "temporarily_closed", reopen_date: "2026-12-07" },
};
const unplanned = {
  ...open,
  clientkey: "2608",
  name: "Waffle House #2608",
  location: { opening_status: "temporarily_closed", reopen_date: "0000-00-00" },
};
const notSelected = {
  ...open,
  clientkey: "2614",
  location: { opening_status: "not_selected" },
};

Deno.test("open store maps to open", () => {
  const s = parsePoi(open)!;
  assertEquals(s.status, "open");
  assertEquals(s.scheduled, false);
  assertEquals(s.reopenDate, null);
  assertEquals(s.latitude, 33.75961);
});

Deno.test("closure with reopen date is scheduled", () => {
  const s = parsePoi(remodel)!;
  assertEquals(s.status, "closed");
  assertEquals(s.scheduled, true);
  assertEquals(s.reopenDate, "2026-12-07");
});

Deno.test("closure without reopen date is unscheduled", () => {
  const s = parsePoi(unplanned)!;
  assertEquals(s.status, "closed");
  assertEquals(s.scheduled, false);
});

Deno.test("not_selected and missing status are unknown, never open", () => {
  assertEquals(parsePoi(notSelected)!.status, "unknown");
  const missing = parsePoi({ ...open, location: {} })!;
  assertEquals(missing.status, "unknown");
  assertEquals(missing.unknownReason, "no locator status");
});

Deno.test("coming soon overrides an open status", () => {
  const s = parsePoi({ ...open, "Coming Soon": "yes" })!;
  assertEquals(s.status, "unknown");
});

Deno.test("record without a store number is skipped", () => {
  assertEquals(parsePoi({ ...open, clientkey: "" }), null);
});

Deno.test("zero-padded store numbers normalize and de-duplicate", () => {
  const stores = parseLocatorResponse({
    response: { collection: [open, { ...open, clientkey: "01996" }, remodel] },
  });
  assertEquals(stores.map((s) => s.storeNumber), ["1700", "1996"]);
});

Deno.test("response without a collection throws", () => {
  assertThrows(() => parseLocatorResponse({ code: 0, response: {} }));
});

Deno.test("parseDate rejects sentinels", () => {
  assertEquals(parseDate("0000-00-00"), null);
  assertEquals(parseDate("0001-01-01"), null);
  assertEquals(parseDate("2027-01-13"), "2027-01-13");
});

Deno.test("extractAppKey reads the page config", () => {
  const html =
    "var W2GI = { collection: {}, config: { appkey: '67D5833A-80B5-4F9E-9C2B-9E7BAA634C27', autoStart: true";
  assertEquals(extractAppKey(html), "67D5833A-80B5-4F9E-9C2B-9E7BAA634C27");
  assertEquals(extractAppKey("<html></html>"), null);
});

Deno.test("diff finds status changes, adds, and removals", () => {
  const before = parseLocatorResponse({
    response: { collection: [open, unplanned] },
  });
  const after = parseLocatorResponse({
    response: {
      collection: [
        { ...open, location: { opening_status: "temporarily_closed" } },
        remodel,
      ],
    },
  });
  const d = diffSnapshots(before, after);
  assertEquals(d.added, ["1700"]);
  assertEquals(d.removed, ["2608"]);
  assertEquals(d.changed.length, 1);
  assertEquals(d.changed[0].from, "open");
  assertEquals(d.changed[0].to, "closed");
});

Deno.test("counts include scheduled closures", () => {
  const stores = parseLocatorResponse({
    response: { collection: [open, remodel, unplanned, notSelected] },
  });
  assertEquals(countByStatus(stores), {
    open: 1,
    closed: 2,
    unknown: 1,
    closedScheduled: 1,
  });
});

const ny = "America/New_York";
const day = (r: string[]) => Object.fromEntries(DAYS.map((d) => [d, r]));
// Wednesday 2026-12-16 in New York (UTC-5).
const at = (hhmm: string) => new Date(`2026-12-16T${hhmm}:00-05:00`);

Deno.test("hours parse from location.hours", () => {
  const s = parsePoi({
    ...open,
    location: {
      opening_status: "open",
      hours: { ...day(["07:00-14:00"]), monday_open: "07:00" },
    },
  })!;
  assertEquals(s.hours!.wednesday, ["07:00-14:00"]);
  assertEquals(Object.keys(s.hours!).length, 7);
  assertEquals(parsePoi(open)!.hours, null);
});

Deno.test("24-hour store is always inside hours", () => {
  const c = checkHours(day(["00:00-00:00"]), ny, at("03:10"));
  assertEquals(c, { hoursToday: "24 hours", openNow: true });
});

Deno.test("breakfast-and-lunch store is outside hours in the afternoon", () => {
  const h = day(["07:00-14:00"]);
  assertEquals(checkHours(h, ny, at("10:00")).openNow, true);
  assertEquals(checkHours(h, ny, at("14:00")).openNow, false);
  assertEquals(checkHours(h, ny, at("06:59")).openNow, false);
  assertEquals(checkHours(h, ny, at("16:20")).hoursToday, "07:00-14:00");
});

Deno.test("time zone decides the local hour", () => {
  // 13:30 in New York is 12:30 in Chicago and 11:30 in Phoenix.
  const h = day(["07:00-13:00"]);
  assertEquals(checkHours(h, ny, at("13:30")).openNow, false);
  assertEquals(checkHours(h, "America/Chicago", at("13:30")).openNow, true);
});

Deno.test("closing at midnight and overnight ranges", () => {
  assertEquals(checkHours(day(["07:00-00:00"]), ny, at("23:30")).openNow, true);
  const overnight = day(["22:00-06:00"]);
  assertEquals(checkHours(overnight, ny, at("23:00")).openNow, true);
  assertEquals(checkHours(overnight, ny, at("05:00")).openNow, true);
  assertEquals(checkHours(overnight, ny, at("12:00")).openNow, false);
});

Deno.test("a day off is closed; no posted hours is unknown", () => {
  const h = { ...day(["07:00-14:00"]), wednesday: [] };
  assertEquals(checkHours(h, ny, at("10:00")), {
    hoursToday: "closed",
    openNow: false,
  });
  assertEquals(checkHours(day([]), ny, at("10:00")), {
    hoursToday: null,
    openNow: null,
  });
  assertEquals(
    checkHours(day(["07:00-14:00"]), null, at("10:00")).openNow,
    null,
  );
});

import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261217.93";
import { model, timeZoneFor } from "./locator.ts";
import { normalizeRange, parseHours } from "./_parse.ts";

Deno.test("loose hour formats are normalized; unreadable hours become unknown", () => {
  assertEquals(normalizeRange("7:00-14:00"), "07:00-14:00");
  assertEquals(normalizeRange("07:00 - 14:00"), "07:00-14:00");
  assertEquals(normalizeRange("closed"), null);
  assertEquals(parseHours({ monday: ["7:00-14:00"] }), {
    monday: ["07:00-14:00"],
  });
  assertEquals(parseHours({ monday: ["by appointment"] }), null);
});

Deno.test("open equal to close is 24 hours", () => {
  const h = Object.fromEntries(DAYS.map((d) => [d, ["07:00-07:00"]]));
  assertEquals(
    checkHours(h, "America/New_York", new Date("2026-12-16T03:00:00-05:00"))
      .openNow,
    true,
  );
});

Deno.test("timeZoneFor refuses impossible and null-island coordinates", () => {
  assertEquals(timeZoneFor(33.75, -84.39), "America/New_York");
  assertEquals(timeZoneFor(999, -84), null);
  assertEquals(timeZoneFor(0, 0), null);
  assertEquals(timeZoneFor(null, -84), null);
});

const KEY = "67D5833A-80B5-4F9E-9C2B-9E7BAA634C27";

/** A fake locator: a store page with the key, and a search endpoint. */
async function withLocator(
  collection: unknown[],
  fn: (base: string) => Promise<void>,
) {
  const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/store/") {
      return new Response(`var W2GI = { config: { appkey: '${KEY}' } }`);
    }
    return Response.json({ code: 1, response: { collection } });
  });
  try {
    await fn(`http://localhost:${server.addr.port}`);
  } finally {
    await server.shutdown();
  }
}

const globals = (base: string) => ({
  searchUrl: `${base}/rest/locatorsearch`,
  discoveryPage: `${base}/store/`,
  userAgent: "test",
});

const syncArgs = (over: Record<string, unknown> = {}) => ({
  center: "30303",
  radiusMiles: 3000,
  limit: 3000,
  minRetainedFraction: 0.9,
  ...over,
});

const many = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ ...open, clientkey: String(i + 1) }));

Deno.test("sync writes changes then fleet, with hours checked", async () => {
  await withLocator([open, remodel], async (base) => {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: globals(base),
    });
    await model.methods.sync.execute(syncArgs(), context as never);
    const w = getWrittenResources();
    assertEquals(w.map((x) => x.name), ["changes-latest", "fleet-current"]);
    const fleet = w[1].data as {
      storeCount: number;
      truncated: boolean;
      stores: Array<{ timeZone: string }>;
    };
    assertEquals(fleet.storeCount, 2);
    assertEquals(fleet.truncated, false);
    assertEquals(fleet.stores[0].timeZone, "America/New_York");
  });
});

Deno.test("sync refuses a full sweep that fills the limit", async () => {
  await withLocator(many(5), async (base) => {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: globals(base),
    });
    await assertRejects(
      () =>
        model.methods.sync.execute(syncArgs({ limit: 5 }), context as never),
      Error,
      "exactly the limit",
    );
    assertEquals(getWrittenResources(), []);
  });
});

Deno.test("sync refuses a collapsed fleet", async () => {
  await withLocator(many(5), async (base) => {
    const prev = {
      storeCount: 100,
      observedAt: "2026-12-01T00:00:00.000Z",
      stores: [],
    };
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: globals(base),
      storedResources: { "fleet-current": prev },
    });
    await assertRejects(
      () => model.methods.sync.execute(syncArgs(), context as never),
      Error,
      "refusing to write a partial fleet",
    );
    assertEquals(getWrittenResources(), []);
  });
});

Deno.test("a regional sync merges into the full snapshot", async () => {
  const closedNow = {
    ...open,
    location: { opening_status: "temporarily_closed" },
  };
  await withLocator([closedNow], async (base) => {
    const full = createModelTestContext({ globalArgs: globals(base) });
    // Seed a previous full fleet of two stores.
    await withLocator([open, remodel], async (b2) => {
      const seed = createModelTestContext({ globalArgs: globals(b2) });
      await model.methods.sync.execute(syncArgs(), seed.context as never);
      const prev = seed.getWrittenResources()[1].data;
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: globals(base),
        storedResources: { "fleet-current": prev },
      });
      await model.methods.sync.execute(
        syncArgs({ radiusMiles: 50 }),
        context as never,
      );
      const w = getWrittenResources();
      const fleet = w[1].data as {
        partial: boolean;
        stores: Array<{ storeNumber: string; status: string }>;
      };
      assertEquals(fleet.partial, true);
      assertEquals(fleet.stores.map((s) => [s.storeNumber, s.status]), [[
        "1700",
        "closed",
      ], ["1996", "closed"]]);
      assertEquals((w[0].data as { changed: unknown[] }).changed.length, 1);
    });
    void full;
  });
});

Deno.test("hour 24 is allowed only on the hour", () => {
  assertEquals(normalizeRange("07:00-24:00"), "07:00-24:00");
  assertEquals(normalizeRange("07:00-24:30"), null);
});
