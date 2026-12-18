# @dougschaefer/waffle-house

[swamp](https://github.com/swamp-club/swamp) models for tracking whether Waffle
House restaurants are open: the informal "Waffle House Index" that emergency
managers have used as a quick read on how hard an area has been hit. Green means
the full menu, yellow a limited menu (usually on generator power), red closed.

This is unofficial. It isn't affiliated with or endorsed by Waffle House, Inc.,
FEMA or the National Weather Service, and it reads only what Waffle House
already publishes: its store locator and its storm status maps.

The package has two models. `waffle-house-locator` is the everyday heartbeat,
answering whether each store is open, closed or unknown according to the locator
and whether it is inside its posted hours, and `waffle-house-storm-maps` reads
the colored maps Waffle House posts during big storms, which are the only public
source for yellow.

## Installation

The extension installs from the swamp registry like any other package.

```bash
swamp extension pull @dougschaefer/waffle-house
```

## waffle-house-locator

The locator model needs no credentials or global arguments to get started, and a
single `sync` reads the whole fleet.

```bash
swamp model create @dougschaefer/waffle-house-locator waffle-house-locator
swamp model method run waffle-house-locator sync
```

`sync` makes one request to the locator's search endpoint, which returns every
store within a radius (3,000 miles covers the whole fleet), and it reads the
public app key from a store page on each run, so a rotated key doesn't break it.
Each store is recorded with the fields below.

| Field                                        | Meaning                                                                                                                                                                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                                     | `open`, `closed` or `unknown`. `unknown` covers coming-soon stores and any locator value it doesn't recognise; it is never read as open.                                                                                        |
| `scheduled`                                  | A closure with a reopen date, which usually means a remodel, not a storm.                                                                                                                                                       |
| `hours`, `timeZone`, `hoursToday`, `openNow` | Posted weekly hours, the store's time zone (from its coordinates, since the locator doesn't give one), and whether it is inside those hours at sync time. Closed for the day is normal operation, so it never changes `status`. |
| `sourceStatus`                               | The locator's raw value, kept for audit.                                                                                                                                                                                        |

Each sync also writes `changes-latest`, the stores added, removed or changed
since the previous sync. A set of guards keeps a bad answer out of your data. A
full sync that returns under 90% of the previous store count fails instead of
writing, as does one that returns exactly `limit` stores (it may have been cut
off); a regional sync (smaller radius, for polling an affected area every few
minutes) merges into the last full snapshot rather than replacing it. Hours in
an unexpected format make that store's hours unknown rather than reading a day
as closed, and a store with impossible coordinates gets no time zone instead of
failing the sync. 429 and 5xx answers are retried twice.

The defaults point at the public locator, so the global arguments exist mainly
for pinning the app key or identifying your deployment.

| Global argument | Default                       | Purpose                               |
| --------------- | ----------------------------- | ------------------------------------- |
| `searchUrl`     | the locator's search endpoint |                                       |
| `appKey`        | read from `discoveryPage`     | Pin the key instead of discovering it |
| `discoveryPage` | a store page                  | Where the key is read from            |
| `userAgent`     | this repo                     | Sent with every request               |

## waffle-house-storm-maps

During a big storm Waffle House posts maps with one colored dot per store. The
`extract` method turns those images into per-store colors.

```bash
swamp model create @dougschaefer/waffle-house-storm-maps waffle-house-storm-maps
swamp model method run waffle-house-storm-maps extract \
  --input-file posts.yaml
```

`posts` takes the shape
[`@dougschaefer/x-posts`](https://github.com/dougschaefer6/swamp-x-posts) keeps
posts in, so a workflow can pass
`${{ data.latest("x-posts", "wafflehouse").attributes.posts }}` straight
through. A hand-built list works too, and image URLs can be `file://` paths for
backfilling old maps. Only posts whose text contains one of `keywords`
(`whindex`, `status map`, `storm map`) are read, and each image only once (by
post and image position; an identical image under another post reuses the
earlier result by its hash). An image that can't be downloaded or decoded is
recorded as failed and tried again on later runs, up to `maxAttempts`, without
holding up the others.

For each image it:

1. finds the green, yellow and red dots by hue, ignoring specks and large shapes
   such as a forecast cone, and counts blobs of overlapping dots;
2. aligns the image to the real store locations from the locator model's latest
   snapshot. Each candidate scale lets every dot-store pair vote for an offset,
   and the best few are refined by trimmed closest-point fitting, so a map that
   crops part of a region still lines up. Passing the expected `states` makes
   this faster and steadier;
3. gives each store inside the map the color of the dot on its location. Only a
   dot within a few times the fit's typical error counts (real dots land within
   about a pixel), so a legend swatch or colored label nearby isn't read as a
   store. A store is marked ambiguous when it shares a dot, sits in an
   overlapping blob where its own dot may be hidden, or its dot is further off
   than usual.

A map is **accepted** only if it has enough dots (`minDots`), its alignment is
plausible for a north-up map (no mirroring, rotation or uneven scaling), most
dots land on a store (`minDotInliers`), most stores inside the map have a dot
(`minSiteCoverage`), and the median error is a few pixels at most
(`maxResidualPx`). A rejected map is stored with the reason and contributes
nothing. A map that draws only closed stores can't be aligned this way and is
rejected by design: a bad fit must never become false closures.

`storm-status` then holds each store's latest reading from accepted maps posted
within `maxAgeHours` (36 by default); its color counts cover clear readings
only. A backfilled map needs a post time (`createdAt`) to count. Each processed
image keeps its own record for 180 days. An image already read is not read
again, even if the fleet or your thresholds have changed since; pass `reprocess`
to re-read.

## How I'd combine them

Treat the locator as the heartbeat and the storm maps as the authority for red
and yellow: a clear red or yellow reading overrides the locator, while a green
reading shouldn't override a locator closure that may be newer. Never use an
ambiguous reading to change a status.

## Testing

Unit tests cover the locator parsing, the hours check across time zones, and the
map reader end to end on generated maps saved as JPEG: a cropped region, a dense
metro cluster, a forecast cone and a legend, plus a map aligned against the
wrong region and images of random colored specks, which must be rejected.
Method-level tests run `sync` against a fake locator (shrink guard, the limit
check, a regional merge) and `extract` across several runs with a dead image
link. Palette PNGs at 4 bits per pixel and oversized PNGs are covered too. I
haven't been able to test against an original Waffle House map image yet, so the
color bands and thresholds are global arguments you can tune.

To run the tests: `deno test --allow-read --allow-write --allow-net` (the
storm-map test writes a temporary image file and the locator tests run a local
fake server).

## Dependencies

JPEG maps are decoded with
[`@jimp/jpeg-js`](https://www.npmjs.com/package/@jimp/jpeg-js), the maintained
fork of `jpeg-js` that the [Jimp project](https://github.com/jimp-dev/jimp)
publishes. The registry's dependency check flags it because its license is a
combination (BSD-3-Clause AND Apache-2.0 AND IJG) that isn't on its allowlist;
all three are permissive. For anything about that dependency, including its
licensing and any warnings it raises, check the Jimp project's own documentation
and releases. PNG maps use [`fast-png`](https://www.npmjs.com/package/fast-png)
(MIT), and store time zones come from
[`@photostructure/tz-lookup`](https://www.npmjs.com/package/@photostructure/tz-lookup)
(MIT).

## License

Released under the MIT License.
