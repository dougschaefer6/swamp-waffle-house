/**
 * Pure parsing for the Waffle House locator (SOCi / Where2GetIt) responses.
 * No I/O here, so it is unit-testable against captured fixtures.
 */

/** Status this project publishes. `limited` never comes from the locator. */
export type StoreStatus = "open" | "closed" | "unknown";

/** One store as observed in the locator at one point in time. */
export interface StoreObservation {
  storeNumber: string;
  name: string;
  address1: string;
  address2: string | null;
  city: string;
  state: string;
  postalCode: string;
  latitude: number | null;
  longitude: number | null;
  url: string | null;
  /** The locator's raw `location.opening_status`, e.g. `temporarily_closed`. */
  sourceStatus: string | null;
  status: StoreStatus;
  /** Why `status` is `unknown`, or null. */
  unknownReason: string | null;
  /** A closure with a reopen date set, which looks planned (remodel etc.). */
  scheduled: boolean;
  reopenDate: string | null;
  notes: string | null;
  /**
   * Posted weekly hours, keyed by lowercase day name, each a list of
   * `HH:MM-HH:MM` ranges in the store's local time. `00:00-00:00` is 24 hours;
   * an empty list is closed that day. Null when the locator sent no hours.
   */
  hours: WeeklyHours | null;
}

/** Posted hours by lowercase day name (`monday` .. `sunday`). */
export type WeeklyHours = Record<string, string[]>;

export const DAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

/** The subset of a locator `collection[]` entry this parser reads. */
export interface LocatorPoi {
  clientkey?: string | number;
  name?: string;
  address1?: string;
  address2?: string;
  city?: string;
  state?: string;
  postalcode?: string;
  latitude?: string | number;
  longitude?: string | number;
  website?: string;
  unique_url_identifier?: string;
  "Coming Soon"?: string;
  location?: {
    opening_status?: string;
    reopen_date?: string;
    opening_hours_notes?: string;
    hours?: Record<string, unknown>;
  };
}

const EMPTY_DATES = new Set(["", "0000-00-00", "0001-01-01"]);

function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
}

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number.parseFloat(text(v));
  return Number.isFinite(n) ? n : null;
}

/** A real calendar date from the locator, or null for its empty sentinels. */
export function parseDate(v: unknown): string | null {
  const s = text(v);
  if (EMPTY_DATES.has(s) || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  return s;
}

/** Map one locator record to an observation. */
export function parsePoi(poi: LocatorPoi): StoreObservation | null {
  const storeNumber = text(poi.clientkey).replace(/^0+(?=\d)/, "");
  if (!storeNumber) return null;

  const sourceStatus = text(poi.location?.opening_status) || null;
  const reopenDate = parseDate(poi.location?.reopen_date);
  const notes = text(poi.location?.opening_hours_notes) || null;
  const comingSoon = text(poi["Coming Soon"]);

  let status: StoreStatus;
  let unknownReason: string | null = null;
  if (comingSoon) {
    status = "unknown";
    unknownReason = "coming soon";
  } else if (sourceStatus === "open") {
    status = "open";
  } else if (sourceStatus === "temporarily_closed") {
    status = "closed";
  } else {
    // `not_selected` (seen on new stores), missing, or a value not yet seen.
    // Never default to open.
    status = "unknown";
    unknownReason = sourceStatus
      ? `locator status "${sourceStatus}"`
      : "no locator status";
  }

  const slug = text(poi.unique_url_identifier);
  const url = text(poi.website) ||
    (slug ? `https://locations.wafflehouse.com/${slug}/` : "") || null;

  return {
    storeNumber,
    name: text(poi.name) || `Waffle House #${storeNumber}`,
    address1: text(poi.address1),
    address2: text(poi.address2) || null,
    city: text(poi.city),
    state: text(poi.state),
    postalCode: text(poi.postalcode),
    latitude: num(poi.latitude),
    longitude: num(poi.longitude),
    url,
    sourceStatus,
    status,
    unknownReason,
    scheduled: status === "closed" && reopenDate !== null,
    reopenDate,
    notes,
    hours: parseHours(poi.location?.hours),
  };
}

const RANGE = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/;

const LOOSE = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;

/** A range as `HH:MM-HH:MM`, tolerating `7:00-14:00` and spaces; null if not a range. */
export function normalizeRange(r: string): string | null {
  const m = r.match(LOOSE);
  if (!m) return null;
  const [, oh, om, ch, cm] = m;
  if (
    Number(oh) > 24 || Number(ch) > 24 || Number(om) > 59 || Number(cm) > 59 ||
    (Number(oh) === 24 && om !== "00") || (Number(ch) === 24 && cm !== "00")
  ) {
    return null;
  }
  return `${oh.padStart(2, "0")}:${om}-${ch.padStart(2, "0")}:${cm}`;
}

/**
 * Weekly hours from `location.hours`, or null if no day is present. If any
 * entry can't be read as a time range, the hours are treated as unknown
 * (null) rather than dropping the entry and reading that day as closed.
 */
export function parseHours(raw: unknown): WeeklyHours | null {
  if (!raw || typeof raw !== "object") return null;
  const out: WeeklyHours = {};
  let any = false;
  for (const day of DAYS) {
    const v = (raw as Record<string, unknown>)[day];
    if (!Array.isArray(v)) continue;
    any = true;
    const ranges = v.map(text).filter((r) => r !== "").map(normalizeRange);
    if (ranges.some((r) => r === null)) return null;
    out[day] = ranges as string[];
  }
  return any ? out : null;
}

/** Whether a store is inside its posted hours at one moment. */
export interface HoursCheck {
  /** Today's posted hours: `24 hours`, `07:00-14:00`, `closed`, or null if none are posted. */
  hoursToday: string | null;
  /** True inside posted hours, false outside them, null when hours or time zone are missing. */
  openNow: boolean | null;
}

function minutes(h: string, m: string): number {
  return Number(h) * 60 + Number(m);
}

/**
 * Check posted hours against a moment, in the store's IANA time zone.
 * Handles 24-hour days, ranges that close at midnight, and overnight ranges
 * that spill past midnight into the next day.
 */
export function checkHours(
  hours: WeeklyHours | null,
  timeZone: string | null,
  at: Date,
): HoursCheck {
  if (!hours || !timeZone || DAYS.every((d) => !(hours[d]?.length))) {
    return { hoursToday: null, openNow: null };
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const dayIdx = DAYS.indexOf(
    get("weekday").toLowerCase() as typeof DAYS[number],
  );
  if (dayIdx < 0) return { hoursToday: null, openNow: null };
  const now = Number(get("hour")) * 60 + Number(get("minute"));

  const today = hours[DAYS[dayIdx]] ?? [];
  const yesterday = hours[DAYS[(dayIdx + 6) % 7]] ?? [];
  let openNow = false;
  for (const r of today) {
    const [, oh, om, ch, cm] = r.match(RANGE)!;
    const open = minutes(oh, om);
    let close = minutes(ch, cm);
    if (open === close) {
      openNow = true;
      continue;
    }
    if (close === 0) close = 1440;
    if (close > open ? now >= open && now < close : now >= open) openNow = true;
  }
  for (const r of yesterday) {
    const [, oh, om, ch, cm] = r.match(RANGE)!;
    const open = minutes(oh, om);
    const close = minutes(ch, cm);
    if (close !== 0 && close < open && now < close) openNow = true;
  }
  const hoursToday = today.length === 0
    ? "closed"
    : today.length === 1 && today[0] === "00:00-00:00"
    ? "24 hours"
    : today.join(", ");
  return { hoursToday, openNow };
}

/** Parse a locatorsearch response body into observations, de-duplicated. */
export function parseLocatorResponse(body: unknown): StoreObservation[] {
  const collection = (body as { response?: { collection?: unknown } })
    ?.response?.collection;
  if (!Array.isArray(collection)) {
    const code = (body as { code?: unknown })?.code;
    throw new Error(
      `Locator response has no collection (code ${String(code ?? "none")})`,
    );
  }
  const byNumber = new Map<string, StoreObservation>();
  for (const poi of collection) {
    const obs = parsePoi(poi as LocatorPoi);
    if (obs && !byNumber.has(obs.storeNumber)) {
      byNumber.set(obs.storeNumber, obs);
    }
  }
  return [...byNumber.values()].sort((a, b) =>
    Number(a.storeNumber) - Number(b.storeNumber) ||
    a.storeNumber.localeCompare(b.storeNumber)
  );
}

/** Pull the public W2GI app key out of a store page's inline config. */
export function extractAppKey(html: string): string | null {
  const m = html.match(/appkey\s*:\s*['"]([0-9A-Fa-f-]{36})['"]/);
  return m ? m[1] : null;
}

/** One store whose status or schedule changed between two snapshots. */
export interface StatusChange {
  storeNumber: string;
  name: string;
  state: string;
  from: StoreStatus;
  to: StoreStatus;
  sourceFrom: string | null;
  sourceTo: string | null;
  reopenDate: string | null;
}

/** Diff two snapshots. */
export function diffSnapshots(
  previous: StoreObservation[],
  current: StoreObservation[],
): { added: string[]; removed: string[]; changed: StatusChange[] } {
  const prev = new Map(previous.map((s) => [s.storeNumber, s]));
  const curr = new Map(current.map((s) => [s.storeNumber, s]));
  const added = [...curr.keys()].filter((k) => !prev.has(k));
  const removed = [...prev.keys()].filter((k) => !curr.has(k));
  const changed: StatusChange[] = [];
  for (const [k, c] of curr) {
    const p = prev.get(k);
    if (!p) continue;
    if (
      p.status !== c.status || p.sourceStatus !== c.sourceStatus ||
      p.reopenDate !== c.reopenDate
    ) {
      changed.push({
        storeNumber: k,
        name: c.name,
        state: c.state,
        from: p.status,
        to: c.status,
        sourceFrom: p.sourceStatus,
        sourceTo: c.sourceStatus,
        reopenDate: c.reopenDate,
      });
    }
  }
  return { added, removed, changed };
}

/** Count stores by status. */
export function countByStatus(
  stores: StoreObservation[],
): Record<StoreStatus, number> & { closedScheduled: number } {
  const counts = { open: 0, closed: 0, unknown: 0, closedScheduled: 0 };
  for (const s of stores) {
    counts[s.status]++;
    if (s.scheduled) counts.closedScheduled++;
  }
  return counts;
}
