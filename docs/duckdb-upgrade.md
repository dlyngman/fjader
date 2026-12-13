# Upgrading DuckDB: what to run again

fjader runs SQL on two DuckDB engines, and they are not the same version:

- **The browser:** `@duckdb/duckdb-wasm`, pinned in `package.json`. At 1.30.0 it is DuckDB v1.3.2
  (`SELECT version()`).
- **The integration tests:** the `duckdb` node package, 1.4.4 when this was written.

A result from one says nothing certain about the other, and a `duckdb` CLI on the machine may be a
third version. Read the versions again before relying on this page: `SELECT version()` is in every
log the test pages save.

Some of what the library does rests on how the engine behaves or on what it costs, not on the SQL
standard. This page lists those assumptions, the check that shows each still holds, and the
decision that would be worth another look if it does not.

**Add to it, in the same change, whenever one bakes in a new assumption**: what a function returns
for a type, how a literal parses, what a cast, a sort or an extra column costs, an order or a
default the engine happens to give. One row is enough: the assumption, its check, what fails
without it. Timings go in with the engine's version and the date, and with the decision they made,
so that a later reader can tell whether a different number changes anything. The list is only
worth running if it is complete: what was checked once by hand and not written here will not be
checked again.

## Procedure

1. Bump the package (one engine at a time: a failure then has one cause).
2. `npx vitest` for the node engine. The files named below are the ones that pin engine behaviour.
3. For the browser engine, the pages below, each with a button that saves a JSON log to
   `~/Downloads`. Compare with the numbers recorded here.
4. Where a number moved a lot, read the decision beside it: it may no longer be the right one.
5. Update the versions and numbers on this page.

## Exact time values (`src/lib/sql/time-micros.ts`)

A time channel's exact value is `COALESCE(epoch_us(expr), -9223372036854775807 - 1)`: the instant's
microseconds since the epoch as one BIGINT, the least BIGINT for a NULL.

| Assumption                                                                                                                  | Check                                                                                                                           | If it fails                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `epoch_us` takes a TIMESTAMP, a TIMESTAMPTZ and a DATE, and returns a BIGINT                                                | node: `src/lib/sql/time-micros.integration.test.ts`; browser: `/test/time-precision`, **SQL exact** (13 of 13 right)            | the expression needs a cast per type                                                              |
| A TIMESTAMPTZ gives its own instant whatever the session's time zone (no cast to TIMESTAMP on the way)                      | node: the same file, under three zones; browser: **SQL exact** reports `TIMESTAMPTZ right` under the session's own zone         | times shift by the zone's offset                                                                  |
| `-9223372036854775807 - 1` parses as the least BIGINT (a literal `-9223372036854775808` would be read as a HUGEINT negated) | both of the above: the NULL row                                                                                                 | the sentinel needs another spelling; the kernel tests for exactly this value (`TIME_NULL_MICROS`) |
| A result's BIGINT column reaches JS as a `BigInt64Array` a record batch, which is uploaded as it is                         | browser: **SQL exact** reports `batches BigInt64Array`; node: `exact-time-select.integration.test.ts` (the Arrow decoder alone) | `ArrowDataAccessor.timeMicros` returns null and every mark silently stays on floats               |
| A window over the row query as a subquery (a SQL stack) passes the exact column through, a row each                         | node: `exact-time-select.integration.test.ts`                                                                                   | stacked areas lose their exact values, or get another row's                                       |
| `SELECT * EXCLUDE (col) REPLACE (expr AS x)` is accepted, and `expr` may read the column EXCLUDE drops (the tooltip copy)   | node: `tooltip-copy.integration.test.ts`; browser: hover a deep scatter on `/test/time-precision`                               | a deep mark's tooltip table is not written: its hover finds nothing                               |

Two things that are true of the browser engine and are worked around, not relied on:

- Its session `TimeZone` reads back as an offset (`UTC+0100`) that neither `SET` nor `RESET`
  accepts. A check must not set a zone it means to put back.
- Rows that tie in an `ORDER BY` come back in the engine's own order. A connected mark is ordered
  by its f32 channel and then by the exact value for that reason; a page whose table happens to be
  stored in time order will look right without it.

And one of the Arrow reader (flechette), not of DuckDB: it refuses to turn an i64 past 2^53 into a
JS number. The NULL sentinel is such a value, so nothing may read the exact column row by row: the
tooltip copy leaves it out, since a hover reads its rows as objects (`tooltip-copy.integration.test.ts`,
"the Arrow reader").

### What it costs, and the decisions that rest on it

`/test/time-precision`, **Exact cost**: the same row query in several forms, seven runs each at
200K and 2M rows, medians saved as `time-exact-cost.json`. Browser, DuckDB v1.3.2, 2026-12-11, 2M
rows:

| Query                                                             | ms    |
| ----------------------------------------------------------------- | ----- |
| `float`: the mark's query without exact values                    | 25.7  |
| `exact`: with the exact value                                     | 37.4  |
| `raw`: the same without the `COALESCE`                            | 37.6  |
| `carry`: two trivial INTEGER columns in its place                 | 39.5  |
| `split`: whole seconds and nanoseconds computed in SQL            | 66.1  |
| `floatOrdered`: ordered by the f32 (a line's query)               | 166.2 |
| `exactByFloat`: the exact value carried, ordered by the f32 alone | 187.7 |
| `exactOrdered`: ordered by the f32, then the exact value          | 232.7 |
| `exactAlone`: ordered by the exact value alone                    | 231.7 |

Decisions these numbers made:

- **The exact value is raw microseconds, split on the GPU.** Splitting in SQL is a 64-bit
  division a row (`split`); the first form of it, with a `CASE`, measured 90 ms. If `split` comes
  down to `exact`, the choice is only about simplicity.
- **Exact values are selected only once a scale's view has gone deep**
  (`TimeScaleState.exactWanted`), because `exact` is 1.5 times `float`. If carrying 8 more bytes a
  row became free, the gate and its one re-query at the crossing could go.
- **The order is (f32, exact value), not the exact value alone**, because a single 64-bit key is no
  cheaper than the two (`exactAlone` against `exactOrdered`). If that changed, ordering by the exact
  value alone needs the NULL sentinel to be the greatest BIGINT, so that NULLs still sort last.

## A query's time origin (`QueryParts.timeOrigins`)

A row mark counts a time channel from an origin near the view: the channel is
`CAST((epoch(col) - (t0 + origin)) AS REAL)`, small and exact near the view. Wherever SQL reads it
back as the scale's own seconds, the origin is added in DOUBLE.

| Assumption                                                                                                                                                          | Check                                                                                                                                                          | If it fails                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| A REAL plus a numeric constant stays a REAL: the fit's `MIN`/`MAX` and the tooltip copy cast the channel to DOUBLE before the origin is added                       | node: `fit-domain.integration.test.ts`, "a fit over channels counted from a query's time origin" (without the cast the extent comes back as the origin itself) | nothing, if the engine widens on its own; the cast is then redundant |
| `CAST(x AS DOUBLE) + origin` gives the same double for the same REAL wherever it is computed: the tip extras join the tooltip copy to their sidecar on it           | node: `tip-extras.integration.test.ts`, "on a time channel counted from a query's origin"                                                                      | a deep mark's tip extras show NULL                                   |
| A REAL column compared `BETWEEN` two DOUBLE constants (the count in view, the fit's window less the origin) is right near the origin, where the constants are small | node: `exact-time-select.integration.test.ts`, "counts the rows in a view in the scale's own seconds"; `fit-domain.integration.test.ts` as above               | a density mark counts none of its rows at depth; a fit sees no rows  |

## Time bins (`src/lib/sql/bin.ts`, `dense()` in `src/lib/transforms/index.ts`)

A time bin is grouped by its bucket (`time_bucket(interval, col)`), and its padding is joined on
the band's exact edge (`binEdgeExactSQL`, below: the row's and the slot's by the same SQL), not on
its edge's f32. Until 2026-12-11 it joined on the bucket's instant, `epoch_us(a.bucket) =
epoch_us(d.k)`, from a bucket column the grouped query carried for the join alone. Timed against
each other (`/test/time-bin-key`, **Run join**, 2M rows, 2026-12-11, v1.3.2, medians of seven): a
year by day 56.8 ms on the bucket, 56.9 on the edge; by hour (8,761 slots) 80.6 and 82.5, within
the runs' spread (75.7–82.1 and 78.4–86.9). The edge was taken: one join for every grouped form,
a padding after another transform included, and no column for the join alone.

| Assumption                                                                                                                                   | Check                                                                                                                                                                               | If it fails                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `epoch_us` of a bucket of a column `WITH TIME ZONE` and of a plain TIMESTAMP slot of the same instant are equal, whatever the session's zone | node: `preagg-value.integration.test.ts`, "a time bin WITH TIME ZONE keeps its padding at read time"                                                                                | a zoned column's padded rows come back as zeros                                                                  |
| `range(first_bucket, last_bucket + interval, interval)` gives exactly the buckets `time_bucket` makes of the rows, months and years included | node: `bin-far.integration.test.ts`, `bin-key.integration.test.ts`                                                                                                                  | padded slots and rows do not meet: empty bins, or rows dropped                                                   |
| Grouping by `time_bucket(…)` is no slower than grouping by a REAL computed from it                                                           | browser: `/test/time-bin-key` (2M rows, 2026-12-11, v1.3.2: one edge by day 67.6 ms by the edge, 53.7 by the bucket; by hour 87.5 and 73.8; a padded histogram the same either way) | nothing breaks: correctness needs the bucket whatever it costs, but a one-edge bin's query is slower than it was |

A time bin's edges are also selected exactly, as a DOUBLE of seconds from the origin
(`binEdgeExactSQL`): `CAST(epoch_us(<edge>) - <origin µs> AS DOUBLE) / 1000000`, NaN for a NULL
bucket. What reads edges on the CPU reads these.

| Assumption                                                                                                                                                                                                                         | Check                                                                                                                                                                                                             | If it fails                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `epoch_us` takes a bucket's edge whatever the binned column's type: a TIMESTAMP, a DATE (`time_bucket` of a DATE is a DATE), one `WITH TIME ZONE` under any session zone                                                           | node: `bin-far.integration.test.ts`, "for a DATE column and for one WITH TIME ZONE"; browser: not yet checked on v1.3.2                                                                                           | every time-binned query of that column type fails                                                                                                |
| The integer difference converted and divided by a million gives the SAME double for the same instant in the grouped rows, in the padding's slots and in a preagg read (a bin's upper edge equals the next bin's lower, to the bit) | node: the same file, "carry their edges exactly", "for every slot when padded" and "padded after another transform"; `preagg-deep-time.integration.test.ts`; `/test/time-bin-key/join-shapes.integration.test.ts` | bins stop lining up: the layout reader refuses the rows, a rebin's map misses, and the padding's join (on this double) leaves every slot at zero |
| In the one-level form (a `having()`), an expression over `time_bucket(…)` is accepted beside `GROUP BY time_bucket(…)`                                                                                                             | node: the same file, "under having()"                                                                                                                                                                             | a binder error on every such query                                                                                                               |

The exact edges are selected, ordered by and padded by at ANY zoom, not only far from the origin:
every time-binned query pays for them. What that costs, against main's query without them
(`/test/time-bin-key`, **Run edges**, 2M rows, 2026-12-11, v1.3.2, medians of seven; each form
printed on its own build by `edge-shapes.integration.test.ts`):

| Shape                                | Bins   | main, ms | with exact edges, ms |
| ------------------------------------ | ------ | -------- | -------------------- |
| one edge, by day                     | 3,650  | 53.2     | 53.9 (+1 %)          |
| one edge, by hour                    | 87,600 | 74.1     | 76.0 (+3 %)          |
| two edges padded over a year, by day | 366    | 53.9     | 54.5 (+1 %)          |
| the same by hour                     | 8,761  | 74.7     | 77.8 (+4 %)          |

The cost is per bin (two DOUBLEs from `epoch_us`, one more sort key), not per source row. Decided:
kept at every zoom. Selecting them only once a scale has gone deep, as row queries select their
exact value, would save these few milliseconds but put the deep-view latch, and a re-query at
its crossing, into every binned mark. If a version makes this cost a large share of the query,
that is the decision to look at again.

The f32 uploaded for a time bin's edge is made in JS from the exact double (`gpu/bin-edges.ts`),
so it no longer depends on the engine's `CAST(… AS REAL)`: a version that rounds that cast
differently changes the f32 edge CHANNEL (which transforms and tooltips still read) and not what
is drawn.

`/test/time-bin-key` times two SQL texts saved with that change (`shapes.json`), not what the
library assembles today: to time today's queries, print them again.

## A brush on a time axis (`src/lib/interactors/brush-utils.ts`)

A brush's range is asked of the time COLUMN against timestamp bounds
(`col BETWEEN make_timestamp(lo) AND make_timestamp(hi)`, whole microseconds rounded inwards), and
of a column `WITH TIME ZONE` by its microseconds (`epoch_us(col) BETWEEN lo AND hi`), chosen by a
`CASE WHEN typeof(col) = …`. What bins a brush (a preagg table's brush dimension) bins the offset
as a DOUBLE from the instant's integer microseconds.

| Assumption                                                                                                                          | Check                                                                                                                                                           | If it fails                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `typeof(col)` is known when the query is planned, so the CASE folds to one branch and the comparison is the plain one on the column | node: `mask-agreement.integration.test.ts`, "is planned as the plain comparison" (for the numeric CASE of the same shape); browser: `/test/query-load?bounds=1` | every brush frame pays a CASE a row, and loses the column's statistics |
| `make_timestamp(µs)` is the plain TIMESTAMP of that instant, and a DATE column compares with it as its midnight                     | node: `mask-agreement.integration.test.ts`, "a time axis: exactly the rows"; "ten years from its origin"                                                        | a brush selects other rows than those drawn inside it                  |
| A TIMESTAMPTZ's `epoch_us` does not depend on the session's zone                                                                    | node: the same test, under two zones                                                                                                                            | a brush on a zoned column is off by the zone's offset                  |

`/test/time-precision`, **Brush cost**: a count of the rows in a brush, written four ways, 2M
rows, saved as `time-brush-cost.json`. Browser, DuckDB v1.3.2, 2026-12-11 (the same for a brush a
tenth and a thousandth of the extent wide):

| Predicate                                                              | ms   |
| ---------------------------------------------------------------------- | ---- |
| `float`: the column as an f32 of seconds from the origin (what it was) | 19.0 |
| `double`: the same as a DOUBLE from integer microseconds               | 16.0 |
| `micros`: `epoch_us(col)` against integer bounds                       | 11.9 |
| `column`: the column against timestamp bounds                          | 2.4  |

The decision it made: the range is asked of the column. If `column` stopped being the cheapest, the
DOUBLE offset already built for the brush dimension is exact too and needs no type's special case.

## The f32 channel beside it

`CAST((epoch(col) - t0) AS REAL)`: `epoch()` is a DOUBLE of seconds, so a microsecond after the
origin comes out as 0.95 µs. `exact-time-select.integration.test.ts` asserts the channel only to
that precision, on purpose: a version that made `epoch()` exact would still pass.

## A brush's pixel bins (`buildBinExpr`, `src/lib/query-engine/sufficient-statistics.ts`)

A preagg table bins a brush's axis at pixel width across a window around the view, with one edge
bin below it and one above. The bin is compared as a DOUBLE and cast to INTEGER only in the
`ELSE` branch: far from a deep view a row is billions of bins away.

| Assumption                                                                                                          | Check                                                                                                                                                                            | If it fails                                                                                             |
| ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| A `CASE` branch is evaluated only for the rows that reach it: the `ELSE`'s cast never sees a row the `WHEN`s caught | node: `preagg-validity.integration.test.ts`, "bins rows far outside a deep view"; browser: `/test/time-precision`, a brush at the last minute, no `preagg failed` in the console | at a deep view every preagg build fails with an INT32 conversion error, and brushes read the base table |

## Recorded earlier, not checked again when this page was written

- DuckDB 1.3 and 1.4 convert a many-digit DECIMAL literal to REAL inexactly (about one in twelve
  lands a step off); a 2.0 CLI did not.
- A cast-to-DOUBLE comparison on an integer column was faster than a DECIMAL one in the browser
  engine and slower natively: a timing taken on one engine does not transfer.
- `/test/query-slicing` holds the browser engine's facts the query engine was built on (lanes,
  types, DDL overlap, a cancelled `CREATE`, statistics): see `docs/measuring.md`.

## Not DuckDB, but run at the same time

`/test/time-precision`, **Derive at 2M**: the kernel that turns exact values into the f32 the
shaders read, against its JS reference on the device. It depends on the GPU and its shader
compiler, not on the database; it is listed here because the page is already open. Expect
`0 of 4000000 differ`.
