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

## A histogram's `stat` (binStat)

`stat: 'density' | 'rate'` on a rect mark divides each bin's total in SQL, on the grouped result:
`COALESCE(CAST(y AS DOUBLE) / NULLIF(SUM(CAST(y AS DOUBLE)) FILTER (WHERE NOT isnan(...)) OVER
(PARTITION BY facet[, series]) * width, 0), 0)` (`transforms/index.ts`, `binStat`).

- **Explicit DOUBLE casts, not the engine's division types.** `count()` is BIGINT and `SUM` over it
  HUGEINT; the cast keeps the division in DOUBLE on both engines instead of relying on how each
  promotes HUGEINT / BIGINT.
- **`SUM(...) FILTER (WHERE ...) OVER ()`** (an empty partition) is the whole result's total, and
  NULLIF / COALESCE turn an empty partition (a series a brush emptied) into 0, not NULL.
- **A time bin's width** is read from its exact DOUBLE edges (`__dplot_edge_*`, seconds from its
  origin) where the query carries them: the f32 channels far from the origin round onto each
  other, and their difference is 0.

Check: `src/lib/transforms/bin-stat.integration.test.ts` (node engine): area 1 together, per series,
per facet; rate; an emptied series 0; the exact edges' width; a stack's top over densities. If it
fails after an upgrade, the density's denominator is what to read first. The browser engine has no
separate check yet: `/test/distribution-axis` panels 13–16 draw densities, and a bar of a density
histogram whose area is not 1 shows as a y axis out of scale with the same chart's `kde()`.

## Quantiles (`quantile()`, `median()`)

`quantile(field, p)` (`sql/quantile.ts`) writes `quantile_cont`. DuckDB's own `quantile` is another
name for `quantile_disc`, which answers with a value of the column: 2 for the middle of 1, 2, 3 and
10, where `median` and `quantile_cont` say 2.5. A box's quartiles and its median must follow one rule.

Assumed: `quantile_cont(v, 0.5)` equals `median(v)`; NULLs are left out; a group with no value is
NULL, not 0. Check: `src/lib/sql/quantile.integration.test.ts` (node engine).

Neither can be answered from a preagg table (`sufficient-statistics.ts`), so a brush reads the base
table on every move. What that costs in the browser: `/test/quantile-brush`, Run session, Save log.

DuckDB-WASM v1.3.2, 2026-12-22, 200k rows into 8 groups, one statement at a time, p50 of 19:

| Statement                        | ms   |
| -------------------------------- | ---- |
| three `quantile_cont`            | 14.1 |
| one `quantile_cont`, a list of 3 | 9.9  |
| three `approx_quantile`          | 36.7 |
| `min`, `avg`, `max`              | 6.1  |

Under a brush, a mark's read of its quantiles took 7.7 ms (p50) with one box chart, 8.9 with four.

Decision: exact quantiles, with no approximate step while brushing; the approximate ones are the
slower. Look again if `approx_quantile` becomes much the faster, or a read passes 16 ms.

## A share of a band (`normalize()`, `stack({ offset: 'expand' })`)

Both divide a row by its band's total, in SQL, as `CASE WHEN <the row has a value> THEN CASE WHEN
COALESCE(total, 0) = 0 THEN <empty> ELSE value / total END ELSE 'NaN'::REAL END`, where `total` is
`SUM(value) FILTER (WHERE <has a value>) OVER (PARTITION BY band[, facet])` and `<empty>` is `0`, or
`'NaN'::REAL` on a line or an area (`emptyBandSql` in `transforms/index.ts`).

| Assumption                                                                                                         | Check                                                                                                                                  | If it fails                                                              |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| A `SUM` whose `FILTER` passes no row of its partition is NULL, not 0: the `COALESCE` is what makes that band empty | node: `normalize-parity.integration.test.ts`, "a band with no value at all"; `stack-parity.integration.test.ts`, "a row with no value" | a band with no value comes back as NULLs, which no shader reads as a gap |
| A `CASE` whose branches are an INTEGER `0`, a DOUBLE quotient and `'NaN'::REAL` is accepted, and keeps the NaN     | node: the same tests, on bars (`0`) and on a path (`'NaN'::REAL`)                                                                      | a binder error on every normalized or expanded mark                      |
| A NaN value never passes `= 0`, so a row with no value is told from a band that totals 0 by the outer test alone   | node: the same tests, "a group with no value is a gap"                                                                                 | a missing row is drawn as a 0 share                                      |

The browser engine has no separate check: `/test/stacked-area`, "Normalize, with a value missing"
and "Expand, with a value missing", draw both.

## Reading a result's columns (`ArrowDataAccessor.getColumn`, flechette's `Column.toArray`)

A column is read by the Arrow reader's own `toArray()`, with the options `tableFromIPC` is called
with (none). What reaches the GPU must be a Float32Array, which a mark's read gets by casting in SQL;
anything else is refused, not converted: the mark draws nothing, and it is said (`gpu/f32-fallback`).

| Assumption                                                                                                                               | Check                                                                                                          | If it fails                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| A REAL column of one record batch with no NULL is returned as the batch's own buffer: no copy                                            | node: `data/DataAccessor.test.ts`, "is the buffer that arrived"                                                | every channel is copied once per read; nothing draws wrong                                                                          |
| A column reads the same from one batch and from several: an ENUM as its strings, a DATE as milliseconds, a BIGINT as numbers             | node: the same file, "reads the same in one batch and in several"                                              | a label, a tip or a CPU reader sees other values past about 2,048 rows than under them                                              |
| A column holding NULLs is a plain array with `null` in those slots, never a typed array with a value there                               | node: the same file, "with a NULL"                                                                             | a NULL is read as 0                                                                                                                 |
| DuckDB sends a REAL as Float32, a DOUBLE as Float64, a BIGINT as Int64 (read as numbers), an ENUM as a dictionary, a DATE as days        | node: `transforms/real-outputs.integration.test.ts` for the types a mark's read returns (`DESCRIBE`)           | a channel arrives as another array type: refused at the GPU boundary (the mark draws nothing, and says so) until its query casts it |
| `CAST(boolean AS REAL)` is 1 and 0, and NULL for a NULL: a BOOLEAN column on a position or a radius is cast in the query, as a number is | node: `transforms/real-outputs.integration.test.ts`, "a BOOLEAN column on a channel the GPU reads as a number" | a binder error on such a mark's query, said on its chart; nothing is drawn wrong                                                    |

## Measures back to REAL at the end of a mark's read (`assembleQuery`, `realOutputs`)

A stack, a normalize and a binStat compute in DOUBLE. A mark's own read casts what they computed
back to REAL in one last projection over the transformed query, `COALESCE(CAST(y0 AS REAL),
'NaN'::REAL)`, so the column arrives as a Float32Array with no conversion in JS. A read something
else takes (a tooltip, a fit) is left in DOUBLE.

| Assumption                                                                                                                                       | Check                                                                                                         | If it fails                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `SUM` of a REAL, and a REAL divided by a DOUBLE, are DOUBLE: the transforms' intermediate values are not rounded to f32                          | node: `real-outputs.integration.test.ts`, "the values are the DOUBLE ones, rounded once"                      | a stack's edges drift by an f32's step from the values they sum                       |
| A REAL times an INTEGER is a REAL: `normalize()` casts the value to DOUBLE before `* 100`, or the share is rounded before the division           | node: the same file, "a normalized stack still tops out at exactly 100 in every band" (about 1 in 100 missed) | nothing, if the engine widens on its own; the cast is then redundant                  |
| A `CAST(double AS REAL)` rounds to nearest, as `Math.fround` does: the cast gives the f32 a conversion in JS gave                                | node: the same file, each value against `Math.fround` of the DOUBLE one                                       | a mark's edges differ by a bit from what it drew before; nothing breaks               |
| A subquery's column types pass through `SELECT "a", …` unchanged: what the projection does not cast (a rank, a fit's extent, a key) is as it was | node: the same file, "what is not a measure stays as it is"                                                   | a BIGINT rank or a DOUBLE extent changes type, and the reader of it sees other values |

## A weighted `kde()`'s squared weights (`kdeSquaresOf`, `src/lib/components/marks/lifecycle/kde-spill.ts`)

Over a `sum(w)`, a `kde()` with no fixed bandwidth reads `sum(CAST(w AS DOUBLE) * CAST(w AS DOUBLE))` beside
it, to work out how many rows the weights are worth. The column stays a DOUBLE (`castDouble`), where
every other measure of a mark is cast to REAL.

| Assumption                                                                                                                       | Check                                                                                                                                    | If it fails                                                             |
| -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| A product of two BIGINTs past the type is an error, not a DOUBLE: hence the cast before the square                               | node: `violin.integration.test.ts`, "all of 4000000000::BIGINT"                                                                          | nothing: the cast is then redundant                                     |
| A DOUBLE past what a REAL holds (3.4e38) fails the whole query when it is cast, and does not become infinity: hence no REAL cast | node: `preagg-value.integration.test.ts`, "a sum's squared weights, past what a REAL holds"                                              | nothing: the column could then be a REAL like the rest                  |
| One more sum in the same scan is cheap                                                                                           | by hand, 2026-12-24, 200,000 rows into 150 bins under a filter, median of 60: 15.9 → 16.2 ms on WASM 1.3.2, 9.03 → 9.06 ms on node 1.4.4 | the squares could be read once, unfiltered, or not at all under a brush |

## A measure kept exactly beside the drawn one (`exactMeasures`, `src/lib/components/marks/lifecycle/exact-measures.ts`)

A mark whose hovered row is picked on the GPU (grouped bars, rules and ticks, violins) reads its tooltip from
the result in memory, where a measure is a REAL: about 7 digits. So its query selects each aggregate
twice, `COALESCE(CAST(sum(v) AS REAL), 'NaN'::REAL)` to draw and `COALESCE(CAST(sum(v) AS DOUBLE),
'NaN'::DOUBLE)` to show.

| Assumption                                              | Check                                                                                                                                               | If it fails                                                                                            |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| An aggregate written twice in a select is computed once | by hand: `EXPLAIN` shows one `sum`, `count_star`, `avg`, `median` or `quantile_cont`, on both engines; timings below                                | each such mark's query costs twice its aggregates: select the DOUBLE in a subquery and cast it outside |
| A preagg table answers both from the same stored parts  | node: `preagg-value.integration.test.ts`, "is answered by the preagg table, which holds no more columns for it" (ours, `addStat`, not the engine's) | the table grows by a column a measure                                                                  |

2026-12-25, 24 groups under a filter, medians of 40, alternating, one column against both:

| Engine, rows        | `sum`       | `avg`       | `median`      | `quantile_cont` |
| ------------------- | ----------- | ----------- | ------------- | --------------- |
| WASM 1.3.2, 200,000 | 2.30 → 2.38 | 2.21 → 2.20 | 6.83 → 6.83   | 5.73 → 5.80     |
| WASM 1.3.2, 1M      | 9.49 → 9.58 | 9.52 → 9.53 | 32.62 → 32.72 | 27.12 → 27.19   |
| node 1.4.4, 1M      | 2.59 → 2.59 | 2.41 → 2.42 | 18.73 → 18.67 | 15.45 → 15.57   |

Decision: the exact value travels with every result of such a mark, rather than being fetched on a hover.

## A picked row, by its `rowid` (`tableRowSql`, `src/lib/components/marks/lifecycle/tooltip-source.ts`)

A dot of a table's own rows is picked on the GPU by its number in the resident columns, and its row
is then read with `WHERE rowid = n`, its categories joined to their dims for the ids a result holds.

| Assumption                                                                                          | Check                                                                                                                                                                                             | If it fails                                                                |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| A table with no row deleted numbers its rows 0 to n − 1, and `ORDER BY rowid` is the columns' order | node: `tooltip-source.integration.test.ts`, "is what the GPU has at that place" (the fetched row against the column reads); a table with gaps is refused by `tableRowsSql`, before it is resident | a tooltip and a click name another row than the dot under the pointer      |
| `rowid = n` is found without a scan of the table: the time does not grow with it                    | the timing below                                                                                                                                                                                  | a hover on a large scatter waits for a scan, as the lookup it replaced did |
| The dims joined to the one row do not make it one                                                   | the same                                                                                                                                                                                          | read the ids from the resident columns' GPU copy, or in a second statement |

2026-12-26, ms, medians of 50 (the largest p95 at 1M rows and more: 1.16). DuckDB-WASM run in Node, not in a browser:

| Engine, rows     | numbers only | one category of 6 | and one of 2,000 |
| ---------------- | ------------ | ----------------- | ---------------- |
| WASM 1.3.2, 200k | 0.43         | 0.73              | 1.07             |
| WASM 1.3.2, 1M   | 0.24         | 0.52              | 0.80             |
| WASM 1.3.2, 4M   | 0.24         | 0.47              | 0.75             |
| node 1.4.4, 4M   | 0.34         | 0.58              | 0.88             |

One row at a time: an `IN` list of 8 rowids is a scan (6 ms at 4M rows, 2026-12-25). In the browser, a
whole hover against the search it replaced: `/test/pick-hover`, Run session.

## A query's time origin (`QueryParts.timeOrigins`)

A row mark counts a time channel from an origin near the view: the channel is
`CAST((epoch(col) - (t0 + origin)) AS REAL)`, small and exact near the view. Wherever SQL reads it
back as the scale's own seconds, the origin is added in DOUBLE.

What this replaced, and why: each row's exact microseconds as a BIGINT beside the f32, derived on
the GPU. Browser, DuckDB v1.3.2, 2026-12-11, 2M rows, medians of seven runs:

| Query                                                  | ms    |
| ------------------------------------------------------ | ----- |
| the row query, one f32 (what a mark sends now)         | 25.7  |
| with the exact microseconds beside it                  | 37.4  |
| a line's query, ordered by the f32 (what it sends now) | 166.2 |
| ordered by the f32, then the exact microseconds        | 232.7 |

A query origin costs nothing a query: the select is the one it was, with another constant. It costs
a re-query of a row mark when the view moves 64 of its widths, which the BIGINT avoided. If that
re-query ever shows, a mark could carry the BIGINT again for itself alone; the numbers above say
what it would cost.

A connected mark is ordered by its f32 alone. Rows that tie in an `ORDER BY` come back in the
engine's own order, and rows tie only far from the origin, off screen, where the mark re-queries
before they come into view.

Of the browser engine, worked around and not relied on: its session `TimeZone` reads back as an
offset (`UTC+0100`) that neither `SET` nor `RESET` accepts. A check must not set a zone it means to
put back.

| Assumption                                                                                                                                                          | Check                                                                                                                                                          | If it fails                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| A REAL plus a numeric constant stays a REAL: the fit's `MIN`/`MAX` and the tooltip copy cast the channel to DOUBLE before the origin is added                       | node: `fit-domain.integration.test.ts`, "a fit over channels counted from a query's time origin" (without the cast the extent comes back as the origin itself) | nothing, if the engine widens on its own; the cast is then redundant |
| `CAST(x AS DOUBLE) + origin` gives the same double for the same REAL wherever it is computed: the tip extras join the tooltip copy to their sidecar on it           | node: `tip-extras.integration.test.ts`, "on a time channel counted from a query's origin"                                                                      | a deep mark's tip extras show NULL                                   |
| `SELECT * REPLACE (CAST(x AS DOUBLE) + origin AS x)` is accepted over the mark's query (the tooltip copy)                                                           | node: `tooltip-copy.integration.test.ts`                                                                                                                       | a deep mark's tooltip table is not written: its hover finds nothing  |
| A REAL column compared `BETWEEN` two DOUBLE constants (the count in view, the fit's window less the origin) is right near the origin, where the constants are small | node: `time-origin-select.integration.test.ts`, "counts the rows in a view in the scale's own seconds"; `fit-domain.integration.test.ts` as above              | a density mark counts none of its rows at depth; a fit sees no rows  |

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

## Unbinned time channels in a grouped query (`exactTimeKey`, `exactOrder` in `query-builder.ts`)

An aggregated or windowed line on an unbinned time axis is grouped by the time's exact value
beside the f32 it is drawn as (`epoch(ts) - origin` as REAL, which ten years from the origin
steps 32 seconds): on the one-level form and in `groupedBase` by the column itself, unselected;
in a window's inner level and in a preagg table as `__dplot_wt_<channel>`. A window ordered by a
time channel orders by that column, except a RANGE of plain numbers.

| Assumption                                                                                                                                                           | Check                                                                                                                    | If it fails                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| A select of `CAST((epoch(ts) - o) AS REAL)` is accepted with `GROUP BY` that expression and `ts` (the select is a function of a key), and a key need not be selected | node: `time-group-key.integration.test.ts`, "an aggregated line: a group a second"                                       | a binder error on every aggregated line on a time axis                      |
| A window `ORDER BY` a TIMESTAMP with a numeric `RANGE` offset is refused: those windows keep ordering by the f32 channel                                             | node: `time-range-window.integration.test.ts`, "a RANGE of plain numbers" (the same window by hand over `ts` is refused) | a numeric RANGE could order by the exact value too; nothing breaks as it is |
| A brushed preagg read grouped by the timestamp column (not selected) gives the base read's rows                                                                      | node: `time-group-key.integration.test.ts`, "read from its preagg table"; `preagg-time-range.integration.test.ts`        | brushed reads merge one-second rows far from the origin again               |

What it costs: every timestamp is its own group, wherever the view is (on `/test/deep-time`'s
`dt_dense`, about 216k a query), where the f32 merged the rows far from the query origin.
Measured on `/test/deep-time` (production builds, v1.3.2, 2026-12-15, medians of three; the
lines' own queries, worker time): brush 441 → 270 ms (`line-avg`) and 415 → 234 (`line-rolling`);
zoom level; sweep 332 → 699 and 295 → 450; jump 165 → 430 (`line-avg`); the home view's
`line-rolling` 146 → 229. The LOD count queries, which wrap the mark's query, 1.3 to 1.9 times
slower. Frames: main-thread work 3 to 10 % higher a phase, GPU within noise. Decided: correctness
first (the rolling window spanned ±32 minutes at the home view for ±60 s); the counts are to be
made cheaper apart, and the reads limited to the view. The counts since read the source rows in
the view's x-range (`view-count.ts`): on the same page (2026-12-15, medians of three) the lines'
counts went from 2.3 s a sweep to 0.16 s, 1.1 s a zoom to 0.18 s, and the lines' own queries,
no longer queued behind them in the one worker, from 0.69 s to 0.34 s in the sweep.

## A brush on a time axis (`src/lib/sql/predicates.ts`)

A brush's range is asked of the time COLUMN against timestamp bounds
(`col BETWEEN make_timestamp(lo) AND make_timestamp(hi)`, whole microseconds rounded inwards), and
of a column `WITH TIME ZONE` by its microseconds (`epoch_us(col) BETWEEN lo AND hi`), chosen by a
`CASE WHEN typeof(col) = …`. What bins a brush (a preagg table's brush dimension) bins the offset
as a DOUBLE from the instant's integer microseconds.

A hover over a scatter drawn from its table (`tableLookupSql`, `components/marks/lifecycle/tooltip-source.ts`)
reads its time channels and asks its box the same way: the channel as that DOUBLE offset, the box
of the column against `make_timestamp` bounds. The rows below hold for it too, and
`tooltip-source.integration.test.ts`, "a lookup on a time axis", checks a DATE and a TIMESTAMP
column; if they fail, a hover on a time axis finds other rows than those under the pointer, or none.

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

## An entity's slot, and one row an entity (`tableColumnSql`, `entityCountSql`, `entityUniqueSql` in `src/lib/query-engine/table-columns.ts`)

A slot column numbers a table's entities (the distinct values of one column) 0 to K − 1 by the
first rowid of each, and joins the numbers back to the rows.

| Assumption                                                                                                                                          | Check                                                                                                       | If it fails                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `GROUP BY` makes one group of the NULLs, and `IS NOT DISTINCT FROM` joins them to it                                                                | node: `table-columns.integration.test.ts`, "numbers the entities of … by their first row, a NULL being one" | the rows of a NULL entity are missing from the column, and every row after them shifts |
| `count(DISTINCT (a, b))` counts a pair with a NULL in it as a pair, and `count(DISTINCT a)` leaves a NULL out                                       | node: the same file, "a NULL on either side is a value of its own", "not with …"                            | a table with duplicates passes as one row an entity, or one without them does not      |
| `IS NOT DISTINCT FROM` is planned as a hash join                                                                                                    | the timing below                                                                                            | the join is quadratic: a slot column of a large table never arrives                    |
| Numbering by first row costs less than a sort of the values                                                                                         | the timing below                                                                                            | `dense_rank() OVER (ORDER BY …)` is simpler SQL, but orders the dots by value          |
| `ORDER BY min(rowid) LIMIT n` over the groups gives the first n entities in the slot column's order, a NULL entity's value NULL (`entityLabelsSql`) | node: `entity-slots.integration.test.ts`, "its first values, read without a table, are the slots in order"  | labels drawn one an entity name other entities than the dots they sit on               |

5M rows, 500k entities in 10 periods, ms, medians of three. DuckDB-WASM v1.3.2 run in Node, not in
a browser, 2026-12-16; each column written to a temp table, so no transfer is in it:

| Statement                                         | INTEGER | short text | md5 text |
| ------------------------------------------------- | ------- | ---------- | -------- |
| a plain f32 column, for scale                     | 347     | 339        | 327      |
| a slot column, by first row (what is sent)        | 542     | 753        | 728      |
| by `dense_rank()` over the values                 | 830     | 2763       | 3848     |
| one row an entity at a period (`entityUniqueSql`) | 413     | 491        | 518      |
| the count of entities (`entityCountSql`)          | 92      | 158        | 164      |

Decided: one statement for every type. `value - min(value)` for an integer column took 348 ms, but
would draw in another order. Each is read once a table version.

### Grouped by the entity (`slotTableSql`, `entityAttributesSql`)

A mark that aggregates by its entity groups by the value and joins the slot to the groups, from a
table of a row an entity (`QueryParts.idJoins`, as a category's id).

| Assumption                                                                                                                                                                          | Check                                                                                                                      | If it fails                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `count(DISTINCT row(e))` counts a NULL entity, as `count(DISTINCT (e, o))` counts a pair with a NULL in it                                                                          | node: `entity-slots.integration.test.ts`, "are of the entity where it has one value of each"                               | an entity with two values of a channel passes, and one of its rows is lost |
| A view refuses `rowid`, which `tableRows` finds out; its entities are numbered by value, the same each time                                                                         | node: the same file, "of a view, which has no rowid"                                                                       | no slot table for a view, or other slots after a reload                    |
| An inner join on `IS NOT DISTINCT FROM` with `id < n` beside it keeps the NULL entity's row and drops every row past the cap, in a base read and in a preagg table (`IdJoin.below`) | node: the same file, "capped (labels)", "of a query that does not aggregate", "capped, reads the same from a preagg table" | labels past the atlas are read, or a NULL entity's label is lost           |
| The join after grouping costs less than one before it                                                                                                                               | the timing below                                                                                                           | nothing breaks; the query is slower than it need be                        |

About 40 % of the periods selected, two means and a sum, ms, medians of five. DuckDB-WASM v1.3.2 in
Node, 2026-12-16, without transfer:

| Entities × periods                                   | 200 × 60 | 10,000 × 60 | 50,000 × 60 | 500,000 × 10 |
| ---------------------------------------------------- | -------- | ----------- | ----------- | ------------ |
| by the entity and a category, the slot joined after  | 1.2      | 18.3        | 91.9        | 297.5        |
| by the entity alone, the slot joined after           | 2.5      | 13.0        | 63.0        | 213.9        |
| by the entity alone, the slot joined before          | 2.5      | 17.8        | 107.1       | 276.5        |
| by both, from a table by entity, category and period | 2.7      | 18.6        | 92.0        | 287.7        |
| making the slot table, once                          | 18.1     | 22.9        | 110.0       | 280.8        |
| whether the category is of the entity, once          | 1.2      | 23.8        | 189.4       | 396.0        |

Decided: the slot is joined after grouping, and no preagg table is made for such a mark beyond what
the size guard lets through. With a row an entity and a period one is as large as the source.

## The f32 channel beside it

`CAST((epoch(col) - t0) AS REAL)`: `epoch()` is a DOUBLE of seconds, so a microsecond after the
origin comes out as 0.95 µs. `time-origin-select.integration.test.ts` asserts the channel only to
that precision, on purpose: a version that made `epoch()` exact would still pass.

## A brush's pixel bins (`buildBinExpr`, `src/lib/query-engine/sufficient-statistics.ts`)

A preagg table bins a brush's axis at pixel width across a window around the view, with one edge
bin below it and one above. The bins are uniform in the scale's space (`src/lib/scales/scale-space.ts`):
of the value, of its `LN` on a log axis, of `SIGN(v) * LN(1 + ABS(v / c))` on a symlog one. The value
itself is compared with the window's ends, in data values, and only a row inside is converted and cast
to INTEGER: far from a deep view a row is billions of bins away.

`node scripts/measure/bin_expr.mjs native`, then `wasm`: the costs below, and every fact in the table
but the first.

| Assumption                                                                                                                                                                                              | Check                                                                                                                                                                                         | If it fails                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| A `CASE` branch is evaluated only for the rows that reach it: the `ELSE`'s cast never sees a row the `WHEN`s caught                                                                                     | node: `preagg-validity.integration.test.ts`, "bins rows far outside a deep view"; browser: `/test/time-precision`, a brush at the last minute, no `preagg failed` in the console              | at a deep view every preagg build fails with an INT32 conversion error, and brushes read the base table                   |
| `LN` of 0 or less raises an error, for the whole query, and the `CASE` above keeps such rows from it                                                                                                    | node: `preagg-scale-space.integration.test.ts` (zeros, negatives, NULL, NaN and infinities on log and symlog axes); browser: chart 9 of `/test/log-scales`, no `preagg failed` in the console | an engine that gives NULL or -inf instead is no harm; one that evaluates the branch early fails every build on a log axis |
| NaN sorts above every number: `NaN >= x` is true                                                                                                                                                        | node: the same file                                                                                                                                                                           | a NaN reaches the cast to INTEGER, and the build fails                                                                    |
| A number written bare is a DECIMAL, and cast to DOUBLE it is off in the last bits for about 1 in 20 (1,073 of 20,000 native, 1,098 WASM); a quoted one, `CAST('0.1' AS DOUBLE)`, is exact (`doubleSql`) | the script                                                                                                                                                                                    | bare literals could be written again; quoted ones stay right                                                              |
| `LN` and JavaScript's `Math.log` agree but for the last bits (about 1 value in 130): the rows' bins come from one, the brush's from the other                                                           | the script: of about 27,000 values on bin edges, 3 fell one bin over on native, none on WASM                                                                                                  | rows on the very edge of a brush are counted a pixel off. Many more than that: work out the brush's bins in SQL too       |

Measured 2026-12-22, a table grouped by the bin, one thread, median of 7. Every form gave the same bins.

| Form                                                      | Axis   | Native 1.4.4, 5M rows | WASM 1.3.2 (in node), 1M rows |
| --------------------------------------------------------- | ------ | --------------------- | ----------------------------- |
| the bin compared (`FLOOR(…)` written three times), before | linear | 102 ms                | 35 ms                         |
|                                                           | log    | 189 ms                | 74 ms                         |
|                                                           | symlog | 121 ms                | 50 ms                         |
| `FLOOR(…)` once, in `GREATEST(-1, LEAST(bins, …))`        | linear | 136 ms                | 110 ms                        |
|                                                           | log    | 154 ms                | 118 ms                        |
|                                                           | symlog | 150 ms                | 120 ms                        |
| **the value compared with the window's ends**             | linear | 80 ms                 | 26 ms                         |
|                                                           | log    | 110 ms                | 40 ms                         |
|                                                           | symlog | 97 ms                 | 41 ms                         |

Decided: the value is compared. It is the fastest on both engines and needs no case of its own for NULL
or for what `LN` refuses. Worth another look if `GREATEST`/`LEAST` comes out ahead in the browser's
engine, where it is the slowest today though it is not on native for a log axis: a timing from one
engine does not transfer.

## A category's value back in SQL (`categoryLiteral`, `src/lib/query-engine/toggle-predicate.ts`)

A click on a category filters by its value, which has been to JS and back. In the browser a DATE or a
TIMESTAMP is there as milliseconds since 1970 (fractions to the microsecond) and a TIME as microseconds
since midnight, and goes back as `make_timestamp(<microseconds>::BIGINT)::<type>`, by the type the
field's dim has. The node engine gives a `Date` instead, so `toggle-types.integration.test.ts` runs the
browser's engine in node (`wasm-connection.test.helper.ts`). Checked 2026-12-22 on WASM 1.3.2.

| Assumption                                                                                                                              | Check                                       | If it fails                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------- |
| DuckDB compares a DATE, TIMESTAMP or TIME with no number: "Unimplemented type for cast (BIGINT -> DATE)"                                | that test, without the conversion           | nothing: the conversion is still right                                |
| A date or time read as Arrow is a number in those units                                                                                 | that test, for each type                    | a click selects no rows, or the wrong ones                            |
| `typeof(value)` is the column's type by its name (`TIMESTAMP WITH TIME ZONE`), on a NULL row too                                        | that test, which has a NULL in every column | a renamed type is not recognised, and a click on it is an error again |
| `make_timestamp` takes microseconds, and its cast to the other types is exact                                                           | that test, categories a microsecond apart   | a click selects a neighbour's rows, or none                           |
| `to_timestamp(<seconds>)` is a microsecond off for about 1 value in 200 (20 of 4,000), so a TIMESTAMPTZ goes by text with `+00` instead | by hand                                     | nothing: the text is exact                                            |

Not covered: a `TIME WITH TIME ZONE` loses its offset on the way to JS, so a click on one is still an
error; categories of a `TIMESTAMP_NS` less than a microsecond apart are one number in JS.

## A column's distinct count from its statistics (`#checkCardinality`, `src/lib/query-engine/categorical-identity.ts`)

A field of more than 10,000 categories is refused before its dim is built. `stats(column)` says how
many without a scan ("Approx Unique"), and an answer above a tenth of the limit is confirmed by
`approx_count_distinct`.

| Assumption                                                                                                                                       | Check                                                                 | If it fails                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Statistics are of a sample and can be too low by about three times: 6,819 for 20,000 values, five rows each (WASM 1.3.2, 2026-12-27). Not by ten | `cardinality-statistics.integration.test.ts`, on the browser's engine | a table over the limit is folded into the dim, which then refuses the field for every table until a reload |
| `approx_count_distinct` is within about 20 % (8,571 to 12,921 for 10,001 to 12,000 values)                                                       | by hand, the same day                                                 | the same, for a table just over the limit                                                                  |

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
