# Measuring performance

How fjader's performance is measured: on test pages with built-in instruments, driven by
scripted interactions, with logs and traces saved as files and analysed offline. The same
method serves a person at the keyboard and a coding agent that can only read files.

What rests on DuckDB's own behaviour and timings, and is to be run again when it is upgraded, is
in `docs/duckdb-upgrade.md`: a measurement that decides something about the engine goes there too.

## Principles

- **Measure, don't reason.** A performance fix starts from a measurement, not from reading the
  code. When a first guess about a cause turns out wrong, instrument before guessing again.
- **Pick the metric the change can move.** A change to query order shows in when charts enter
  (their spread), not in total time; a change to per-frame work shows in main-thread time per
  frame while data animates, not at rest.
- **Same workload, every run.** Interactions are scripted (below), never drawn by hand: two hand
  drags differ more than most changes do.
- **Medians of three runs** per variant. Say when a difference is within run-to-run variation; a
  104 vs 93 ms "regression" once turned out to be drag-to-drag noise.
- **Build the instrument first.** If the page can't show the number the change is about, add the
  log field or the scripted step before changing the code.

## Setup

- **Production builds**, not the dev server. The dev server's HMR, unminified code and Svelte's
  dev-mode checks change timings.
- **Chrome 157 or later**, which every page needs since 0.3.0 (all chart text is drawn through
  HTML-in-Canvas). Note the machine and the display's refresh rate with the results: frame
  budgets depend on it (8.33 ms at 120 Hz).
- **One run per page load.** Reload between runs; the pages with **Run session** allow one run
  per load.
- **Hands off the mouse while a session runs.** Scripted pointer events go through the charts'
  own handlers, and so would the real mouse.
- **Same window between runs you compare:** size, display (the frame cadence is the display's)
  and zoom level.
- **DevTools closed** for timing runs, except when recording a trace (below): an open DevTools
  costs main-thread time of its own.

### A/B: two builds side by side

Compare a branch against `main` with two production previews on different ports, one served from
a scratch worktree:

```bash
# main, in a worktree outside the repo
git worktree add ../fjader-main main
cd ../fjader-main && ln -s ../fjader/node_modules node_modules
# the data is gitignored, so a worktree has none: link it in before building (the build copies
# static/ into its output; linked later, rebuild and restart the preview)
for f in ../fjader/static/data/*; do [ -e "static/data/$(basename "$f")" ] || ln -s "../../$f" static/data/; done
npm run build && npx vite preview --port 4180 --strictPort

# the branch, in the repo
npm run build && npx vite preview --port 4173 --strictPort
```

Before handing the pages over, check that both previews serve the data
(`curl -s -o /dev/null -w '%{http_code}' http://localhost:4180/data/flights-200k.parquet` gives
200): a missing file fails the page with "No files found that match the pattern".

Run the same page and session on each, alternating (A, B, A, B, A, B) rather than all of one
first, so drift (thermal, background work) spreads over both. Remove the worktree afterwards
(`git worktree remove ../fjader-main`).

**A port is a site, and a site has a cost of its own.** The browser keeps state per origin
(storage, caches, what a page left behind), and `localhost:4173` and `localhost:4180` are two
origins. One build served on each port, six and six, measured 0.1 to 0.15 ms more main-thread
work per frame on 4173, in every phase, in frames that drew nothing too; with the builds swapped
between the ports the difference went with the port, not the build. So for a difference of a few
tenths of a millisecond:

- **swap the ports half way** (A on 4180 and B on 4173, then A on 4173 and B on 4180), and compare
  by build over both halves; or serve both from ports nothing has used;
- **suspect the origin first when frames that do no work of yours differ** between the builds.
  `m4-session-*.json` and `dash30-*.json` carry each submit's time, so a frame can be split into the
  part before its submit, the part after, and frames with no submit at all.

A count (statements, objects made, passes) does not have this problem: one run per build is enough.

## Instruments

| Page                   | What it measures                                                                                                                                                                                                                                                                                              | Options                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Scripted                                                                                          | Log file                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `/test/dashboard-30`   | 30 charts on one selection: per-frame main-thread and GPU time, dropped frames, text atlas uploads, WebGPU objects made, Long Animation Frames, per phase                                                                                                                                                     | `?labels=attached\|text\|0`, `?axes=0`, `?charts=N`, `?scale=N`, `?dots=0`, `?mutations=1` (costs time; off for timing runs), `?gputime=0` (no GPU timing: for GC runs), `?stack=js` (counts JS transform runs), `?reruns=1` (counts Svelte re-reads of scale state per frame; `dash30.py --reruns`), `?cull=0` (raw scatters draw every row), `?tooltip=copy` (raw scatters look a hover up in a copy of their rows), `?opacity=1` (an `opacity` phase: Shift+wheel over chart 26's dots) | **Run session**: idle, toggle, clear, brush, unbrush, sort, pan, zoom, hover, [opacity,] idle-end | `dash30-<variant>.json`                  |
| `/test/m4-decimation`  | Decimated lines (100K points by default, three series): per-frame main-thread and GPU time and WebGPU objects made, per phase; the session's statements (count queries by caller) and density decisions                                                                                                       | `?chart=auto` (the default chart alone, whose density decides decimation and dots), `?rows=N` (2e6 read too), `?m4split=1` (each M4 dispatch its own pass, timed apart: `m4passes.py`)                                                                                                                                                                                                                                                                                                     | **Run session**: idle, hover, pan, zoom, pan-y, idle-end                                          | `m4-session-<chart>-<rows>[-split].json` |
| `/test/query-load`     | Every statement sent to DuckDB at load and during a brush: queue wait, work, connection                                                                                                                                                                                                                       | `?mount=all\|visible\|top`, `?scale=10`, `?dots=0`, `?slow=1`, `?cat=1`, `?joins=N` (the identity view's joins: 1 against N categorical columns, probed and saved by the page), `?bounds=1` (a brush's predicate on a REAL column: plan, row count and time against the plain BETWEEN and the comparison in DOUBLE, probed and saved by the page), `?share=N`, `?tooltipSort=on\|off`                                                                                                      | **Scripted drag**: one brush sweep                                                                | `qlog-<options>.json`                    |
| `/test/entrance`       | When each chart enters, and what held it                                                                                                                                                                                                                                                                      | `?slow=1`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | **Replay**                                                                                        | `qlog-entrance[-slow].json`              |
| `/test/click-session`  | Selection clicks: which reach the base table, and their cost                                                                                                                                                                                                                                                  | `?rows=N`, `?variant=eager\|patient`                                                                                                                                                                                                                                                                                                                                                                                                                                                       | **Run session**: hovers, clicks, brush moves                                                      | `clog-<tag>-<variant>.json`              |
| `/test/time-stack-fit` | A binned time histogram through zoom-driven rebins: y axis fits, label lag                                                                                                                                                                                                                                    | `?fit=0`, `?overlay=1\|line\|labels`, `?sparse=1`                                                                                                                                                                                                                                                                                                                                                                                                                                          | **Run session**: zooms, pans, shift+scroll, zoom-outs                                             | `rebin-<variant>.json`                   |
| `/test/deep-time`      | Two brushes in a cascade to minutes on a ten-year axis: per-frame main-thread and GPU time, dropped frames, statements by mark, time scales' query- and GPU-origin moves, marks landing at a new origin and how long each drew at the old one, the heatmap's colour domain on each change, per phase          | `?rows=N` (200000), `?only=dots` (the 2M-scatter run: overview, range, dots alone), `?gputime=0`, `?hide=a,b` (leave marks out by id: a mark's GPU share)                                                                                                                                                                                                                                                                                                                                  | **Run session**: brush, sweep, zoom, far jump, clear                                              | `deeptime-<rows>[-dots].json`            |
| `/test/pick-hover`     | A hover on a scatter of 1M and of 4M rows, picked on the GPU against the table search it replaced: pointer to tooltip, each answer checked; how often the ring follows a moving pointer; how soon the tooltip is back after a zoom and a reset; GPU and main-thread time of picks beside a pan image's slices | `?rows=N` (one tier)                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | **Run session**                                                                                   | `pick-hover.json`                        |
| `/test/query-slicing`  | DuckDB-WASM facts (sections 9–14): lanes, types, DDL overlap, cancelled CREATE, statistics                                                                                                                                                                                                                    |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | per section                                                                                       | console                                  |

Each page's header comment lists its options and session in full.

A dashboard-30 log names each phase's span (`windows`), so `qlog.py --window hover --by caller`
gives the hover phase's tooltip lookups, one group a mark. The hover phase comes after every
other, so the earlier phases compare with logs from before it existed.

### Pixels: did a change alter what is drawn?

`/test/path-grid?capture=1` adds **Save captures**: a scripted sequence of states (load, a low and
a high brush, cleared, a toggle, cleared, fine bins, zoomed in) and, in each, a readback of every
case's canvases once they are at rest, saved as `captures-pathgrid.json`. There is no GPU or
browser test in CI; this is the net under a change that should not alter what any case draws.

```bash
uv run scripts/measure/captures.py main=captures-a.json branch=captures-b.json --out /tmp/diffs
```

`/test/dots-grid?capture=1` is the same net for dots (raw rows and aggregates, colour by category
and by measure, a radius by a column, a band axis, facets; load, a brush, a toggle), saved as
`captures-dotsgrid.json`. A page adds one with `src/routes/test/capture-net.js`: it drives its own
states and calls `captureCases` in each.
`?cull=1` culls every scatter (its 20 000 rows are below the threshold) and saves
`captures-dotsgrid-cull.json`: compare it with an unculled run WITH A TOLERANCE, by how many
pixels differ by more than 2 and by more than 16 levels; culled pixels are not identical by
design.

`/test/marks-grid?capture=1` is the net for the other marks: bars on a band axis (sorted, topN with
Other and labels, stacked, normalized, binned and zoomed until it rebins, faceted), a 2D rect
heatmap, text, rules on both axes and parallel coordinates. Its states: load, a brush, cleared, a
toggle, cleared, the sort flipped, and the histogram zoomed until it rebins. Saved as
`captures-marksgrid.json`. A rebin's hold or cut mid-transition is not captured (only cases at
rest): check one by eye. Its JSON also holds `domains`: every continuous scale's drawn domain,
target and extent per state, at full precision (`scaleDomains` in `capture-net.js`), for when
pixels show a domain moved by a hair (text shifted by a subpixel, a round end's tick gone).

`/test/m4-decimation?rows=N&capture=1` is the net under the M4 decimator (it implies `?chart=auto`):
the line at rest in five states (load at its whole extent, zoomed about 9×, panned, zoomed about
80×, zoomed about 780×), saved as `captures-m4-auto-<rows>.json` with whether the line should
pass through in each, by the GPU's rule estimated from the drawn x domain (`states`: a series'
rows in view and the bins), and each state's drawn domains (`domains`, as marks-grid). At 80×,
100K rows pass through undecimated while 2M stay decimated; at 780× both pass through. A run at
each size covers both paths: check `states` says so. A kernel change that should draw the same
line compares a run per build, expecting identical pixels. `?curve=monotone` (or another curve)
draws the line curved, so a curve's tangents at the view's edges are in the net too; saved with
`-monotone` in the name.

`?deep=1` on the session (Run session; it implies `?chart=auto`) runs its phases zoomed in past the decimation threshold, in
passthrough: the log's `deep` says whether it got there. Saved with `-deep` in its name.

Every capture net is run in the system's **light appearance**: the axes, labels and frame take the
theme's colours, so a run in dark appearance differs from a light one everywhere.

`/test/splom-200k` is a scatter plot matrix over 231 083 rows with no selection, for what a
table's resident columns save: **Save log** writes `qlog-splom200k.json` with every statement
sent, the `writeBuffer` calls and bytes since load, and the column store's count and bytes.
`?resident=0` draws every mark from a query result (the same page to compare with), `?fill=1`
colours by a measure. Counts: one run a variant.
Its scatters are culled (231 083 rows): `?cull=0` draws every row, `?k=N`, `?cell=N` (CSS px) and
`?sat=N` fix rows a cell keeps, the cell and rows a cell counts in place of the rules, to measure
them. `?capture=1` adds **Save captures**: every chart once at rest, saved as
`captures-splom-<variant>.json`. A culled run against `?cull=0`, in the SAME window size (the
charts stretch with it): how far culling is from every row drawn.

`/test/mask-count` checks a selection mask against the database: for each case it computes the
mask with the library's kernel, reads it back, and compares its set bits with `SELECT count(*)`
under the same interval. Then it compacts each mask (`BitsetCompactor`) and checks the lists
(`compacted`), and runs a hover's lookup over the table under the case's clauses, which must find
exactly the mask's rows (`lookup`). It runs at load and saves `mask-count.json`. Expected: no
difference for REAL and integer columns, against SQL's own `BETWEEN`; a DOUBLE row within one f32
step of a bound may differ there (the file says by how many); `tailBits` 0, `compacted` and
`lookup` `ok` in every case.

`/test/entity-step` checks the kernels that find each entity's row in a long table (`EntityColumns`)
against their JS twins and the database, over some 4.5 million rows, and the morph's resolves past
the 4,194,240 rows one dispatch covers. It runs at load and saves `entity-step.json`. Expected:
`failed` 0.

`/test/keyed-morph` draws one dot an entity (`by`) and changes its period: 200 over 60 years to
look at, 500,000 over 10 to time. **Run** does every kind of change once and checks the chart's
strip and the device for errors, then times changes of period, a pan and a zoom with `by` and
without. Saved as `keyed-morph.json`; `scripts/measure/keyed_morph.py` reads it.

`/test/raw-rows-gpu` is the spike behind dot culling: a million or ten million generated rows
on the GPU, drawn every row, as a density grid, one row a cell, or culled (`?mode=`), with a
scripted session per mode (`rawrows-<variant>.json`). `?compare=1` puts a culled frame against
every row drawn and counts the pixels that differ, for choosing `?k=` and `?cell=`. Its header
lists every option.

`/test/scatter-pass` measures ONE scatter's render pass on the GPU (timestamp queries, the
dashboard's frame probe) with nothing else drawing, swept in one page load over rows (25k to
1.6M), placement (uniform or clustered), radius (1, 2, 4 px) and a tenth of the rows shown through
a mask. `?msaa=1` draws without multisampling, `?w=&h=` set the plot's size. It runs at load and
saves `scatter-pass-msaa<N>.json`: a pass's p50 and p95 a configuration.

`/test/column-morph?capture=1` adds **Image vs live**, the net under a culled scatter's PAN IMAGE:
the chart at rest, panned by whole and by half pixels, and zoomed, read back as the live draw
(twice: what two reads of one draw differ by) and as its image, saved as
`captures-panimage-live.json`, `-live-again.json` and `-image.json`. Compare by how many pixels
differ by more than 2 and by more than 16 levels, against live vs live-again: an image shown at
the view it was drawn for should match the live draw as closely as the live draw matches itself;
one shown half a pixel from it is sampled between texels and differs by a few percent. `?x=`,
`?y=`, `?xtype=`, `?ytype=` put it on log, symlog or time axes (`ts` is a timestamp column).
**Record by hand** saves 10 s of your own pans and zooms with what the image decided each frame
(`hand-pan-column-morph.json`). A dashboard-30 log holds the same counts per phase (`panImage`):
its pan and zoom move two all-rows scatters through a shared scale, at 2M rows with `?scale=10`.

`/test/column-morph` is the testbed for a resident scatter's column switch. **Time switches**
sweeps 500k, 1M and 2M rows in one load (a table and a chart per tier) and times six switches a
tier with the frame probe: each pass's GPU time (`morph`, `placement`, the chart's render pass),
frame intervals and main-thread work, and when the new columns reached the GPU. It saves
`switch-timing-column-morph.json` (`-nocull`, `-k<N>`, `-cell<C>`, `-color` when set); `column_morph.py` separates the submits that morph from the
rest. After each tier's switches it pans the plot (a 2 s drag) and zooms it (8 wheel steps in, 8 out), phases `<tier>/pan` and `<tier>/zoom`, which the script reports with each frame's `writeBuffer` calls. `?ladder=F` places the culled cells at F to 2F times the rule's (`GPUCoordinator.cullLadder`). **Cull** remounts the chart drawing every row instead of culling, to judge by eye whether
re-culling moving dots shimmers (and to time the switch unculled). `?trace=0` leaves out the
destroyed-buffer trace that the page's other sessions use; Time switches takes it off anyway.

`/test/layer-order?capture=1` is the net for LAYERING: nine charts that put an area, dots, a line
and bars over each other in different orders (dots opaque, so what covers what shows), saved as
`captures-layerorder.json`. Dots are drawn without multisampling and lines, areas and bars with
it, in passes of their own where they alternate: the layers must still be in the order declared.

- **Two runs of one build first.** A capture that differs between them is not stable and says
  nothing about a change; `captures.py` lists captures that never came to rest.
- **Same window size and display** for runs you compare: a different width is a different chart.
- **At rest only.** A frame in the middle of a transition is not captured: the animation clock
  follows real time, so two runs would not land on the same frame.
- Readback is opt-in because a canvas that can be read back is configured with another usage.

`?dots=0` leaves out the raw-row scatters. They read every row on every update, so at
`?scale=N` they swamp what the aggregated marks' queries cost: use it when the change under test
is in aggregated queries, and say so with the numbers (the log's name carries `-nodots`).

### The building blocks

- **Statement log** (`src/lib/query-engine/debug/query-log.ts`): `attachQueryLog(queryEngine)`
  records every statement the engine sends, with its class, connection, source, caller, and the
  main-thread times it was requested, sent and settled. `download(name, extra)` saves it.
- **Frame probe** (`src/routes/test/dashboard-30/frame-probe.ts`): per rendered frame, the
  interval (`dt`), the main-thread time to the end of rendering (`work`), text atlas uploads, the
  phase; per `queue.submit`, the time until the GPU reports it done; Long Animation Frame entries.
  `summarize()` gives the per-phase table the page shows.
  - **`work` is wall time, not busy time:** it ends when the probe's posted message runs, and
    tasks queued ahead of that message lengthen it without the thread being busier. A DuckDB
    worker's results are such tasks: in #310's A/B, the probe's pan total rose 408 → 612 ms while
    a trace's main-thread busy time fell 287 → 247 ms (twice the count results, each cheap). When
    `work` rises and the change sends or receives more messages, check a trace's busy time before
    calling it a regression.
  - **`dropped` counts rAF intervals, not presented frames:** a GPU-bound page keeps its rAF
    cadence while its submits take longer than a frame. On `/test/deep-time?rows=2000000&only=dots`
    every sweep submit took ~9 ms of GPU pass at 120 Hz and the probe said 0.6 % dropped. When GPU
    time per submit is near the frame's budget, read it, not `dropped`.
  - **`created`**: per frame, the WebGPU objects the page made, by kind (command encoders, compute
    and render passes, canvas textures, texture views, bind groups, buffers, textures,
    `onSubmittedWorkDone` promises) and its `writeBuffer` uploads. Counted on the interfaces'
    prototypes, so whoever made them; counting allocates nothing. `dash30.py --created` tabulates
    them.
  - **Timing the GPU allocates per submit** (a promise; with pass timestamps, closures and a
    readback). For a run that measures garbage collection, `?gputime=0` leaves it out; the counts
    stay.
  - **Pass times are per chart, and they overlap.** Timestamps exist only at render pass
    boundaries and a chart draws its layers in one pass, so the probe times charts, not marks.
    Splitting a chart into a pass per layer does not fix that on Apple GPUs (tried 2026-12-14,
    M-series, Chrome): consecutive passes of one submit run overlapped, and each reports roughly
    the span of its neighbours too (every pass of a chart ~5.5 ms in one frame, axes and grid lines
    included). Per-pass times are not additive there: a long pass says which chart stands out, not
    by how much, and a mark's share needs a run without it (`/test/deep-time?hide=line-avg`).
  - **`?churn=N`** is an experiment, not a setting for timing runs: N texture views of one small
    unused texture, made and dropped on every frame of the session (they show in `created` as
    `textureViews`). Wrapper garbage and nothing else, so a trace with and without it is a dose
    test of whether that garbage is what the collector's sweeps cost. **`?churnKind=`** picks
    the kind: `view` (the default), `pass` (N empty render passes in one encoder, submitted),
    `canvas` (N small WebGPU canvases on the page, each taking its current texture and a clear
    pass, as the charts' canvases do), `message` (N round trips to an echo worker with a copied
    4 KB buffer, as query traffic to DuckDB's worker).
  - **`?present=0`** is the opposite test: every chart renders into a texture of its own
    (`GPUCoordinator.offscreenFrames`) instead of its canvas's current texture, so nothing shows
    and no canvas texture is taken; the frame's other work stays.
  - How these found the cause of Blink's long sweeps (2026-12): the `canvas` dose multiplied the
    sweep time sevenfold, `?present=0` removed 97 % of it, and the other kinds moved nothing.
    Chrome counts a canvas texture's pixels against the collector and frees it expensively when
    its wrapper is finalized; `GPUCoordinator` now destroys each chart's previous canvas texture
    once the canvas hands out a new one. `scripts/measure/canvas-texture-gc.html` reproduces it
    with no fjader code (its header lists its options).
- **Entrance observer**: `gpuCoordinator.observeEntrances` for when charts enter.

## Scripted interactions

A session is an async script on the page that dispatches real DOM events on the chart's own
elements, so they go through the same handlers as a user's:

- **Pointer events** are `PointerEvent`s with `pointerId: 1`, `pointerType: 'mouse'`,
  dispatched on the chart's `svg.svg-foreground`. Moves are sent as `pointerrawupdate` where
  `ChartCell` listens for it (Chrome, top-level window), else `pointermove`.
- **Pointer capture** throws for a synthetic pointer id, so sessions stub
  `Element.prototype.setPointerCapture` / `releasePointerCapture` while they run and restore them
  after.
- **Hover is scripted too:** `pointerenter` before acting on a chart and `pointerleave` after,
  or the chart left behind still counts as hovered.
- **Positions come from layout, not from DOM text:** a click on an axis label is placed by the
  band slot's position in the plot rectangle, so scripts keep working when labels draw on the
  GPU.
- **Where an event lands matters:** a wheel or drag in the x axis margin moves x only, as a user
  zooming the time axis; inside the plot it moves both axes.
- **Pacing by frames:** moves are sent once per `requestAnimationFrame`, sweeps by elapsed time,
  so a slower frame doesn't change the path.
- **Waits are explicit:** a phase that needs a steady state (preagg builds after a hover) waits
  for it, capped, and the log says how long it waited.

Every step is recorded with its time (`events` in the log), and since 2026-11 also as a User
Timing mark named `fjader:<kind>:<label>` (`fjader:phase:brush`, `fjader:drag:start`), so a
performance trace shows the session's phases.

A scripted brush measured the wrong thing before #159 (2026-11-25): on a 2x display Chrome
reports a synthetic event's `offsetX` wrong, the brush selected a range outside the plot, and
the queries fell back to the base table. On `/test/dashboard-30` no brush-phase statement read
a preagg table. Brush numbers from a scripted session before that change are not comparable
with later ones. When a brush phase looks cheap or odd, check the selected range and the tables
read in the log's `statements` first.

To add a session to a page: copy the pointer helpers from `/test/dashboard-30` (`pointer`,
`frame`, `sleep`, `mark`, `phase`), keep one run per page load, and save the events with the
log.

## Getting the data out

Measurements leave the browser as files, not console output: console tables don't copy as text,
and pasting through the clipboard into a terminal is fragile.

- **Save log** downloads JSON to `~/Downloads`. Repeated downloads of the same name get ` (1)`,
  ` (2)` suffixes; `ls -lt ~/Downloads/qlog-* ~/Downloads/dash30-*` shows the newest.
- **What's in a log:**
  - Statement logs: `statements` (SQL, kind, class, connection, source, caller, `requested`,
    `start`, `end`), `identityRequests`, preagg `builds`, plus the page's extras (mount time,
    entrances, `drag`, `events`).
  - `dash30-*`: `variant`, `params`, `viewport` (size, DPR), `userAgent`, `events`, the per-phase
    `summary`, and `probe` (per-frame arrays: `ts`, `work`, `elementDraws`, `created`, `phase`; per-submit
    GPU times; Long Animation Frames with their scripts).
- Give the file names to whoever analyses them; an agent reads them from `~/Downloads`.

### Chrome performance traces

A trace shows what the counters can't: which functions, style and layout work, garbage
collection and GPU process work fill a frame. Use it to explain a number the logs found, not
instead of them (recording costs time, so traces are not for comparing totals).

To record one:

1. Open DevTools → **Performance**. In its settings, turn screenshots off unless you need them
   (they make the file much larger).
2. Load the page, press **Record**, start the session, and stop when the session's summary
   appears.
3. **Save trace** (the download icon). It lands in `~/Downloads` as `Trace-<timestamp>.json` or
   `.json.gz`. Record one per variant, under the same conditions, and say which is which.

`scripts/measure/trace.py` reads it (below). It splits the trace into the session's phases by
the `fjader:*` User Timing marks (a trace without them is one window), and reports per phase the
page's main-thread busy time (`CrRendererMain`, top-level tasks), the garbage collection within
it, and the GPU process's main-thread busy time (`CrGpuMain`); then the events with the most self
time in one phase, so nested events (`RunTask` > `FunctionCall` > `MinorGC`) aren't counted
twice. Event names vary across Chrome versions; check what a trace contains before relying on
one.

**For Blink's garbage collector in detail** (what its sweeps spend their time on), a DevTools
trace is not enough: record with Perfetto instead. Open https://ui.perfetto.dev, **Record new
trace**, target **Chrome** (it asks for its extension the first time), and in the Chrome
categories tick `cppgc`, `disabled-by-default-cppgc`, `v8.gc`, `disabled-by-default-v8.gc`,
`blink.user_timing` (the phase marks), `devtools.timeline`,
`disabled-by-default-devtools.timeline` and `toplevel`. Start, run the session, stop, and
**Download** the `.pftrace`. `chrome://tracing` no longer records in Chrome 157 and later. Read
it with Perfetto's trace processor (`uv run --with perfetto python …`, its `TraceProcessor`
class runs SQL over the trace's slices). The page thread's sweep is in `CppGC.SweepFinalize*`,
`CppGC.SweepOnAllocation` and `CppGC.SweepFinish`. With GC statistics recorded, V8's atomic
pause includes `V8.GC_OBJECT_DUMP_STATISTICS`, up to hundreds of milliseconds: an artifact of
tracing, so read V8's pauses from a DevTools trace.

## Analysis

The scripts in `scripts/measure/` read the saved files (standard library only; run them with
`uv run`). Each takes files or `label=file` arguments: runs with the same label are one variant,
and every number is the median over its runs, with the range where it helps.

```bash
# dashboard-30: per phase, total and per-frame main-thread work, dropped frames, GPU time
uv run scripts/measure/dash30.py main=a.json main=b.json main=c.json branch=d.json branch=e.json branch=f.json

# any log with statements: count, span, work and queue wait, by group
uv run scripts/measure/qlog.py ~/Downloads/qlog-all*.json --window drag

# m4-decimation: per phase, GPU time per pass (each M4 dispatch with ?m4split=1), submits a second
uv run scripts/measure/m4passes.py 2m=m4-session-auto-2000000-split.json 2m-whole=m4-session-auto-2000000.json

# column-morph Time switches: per tier, GPU time of submits that morph vs the rest; per switch,
# columns on the GPU, the morph's first and last pass, frames and work inside it
uv run scripts/measure/column_morph.py culled=switch-timing-column-morph.json

# deep-time: per phase, frames, GPU by pass (per chart), statements by mark, origin moves,
# landings; per query-origin move, how long each mark drew at the old origin
uv run scripts/measure/deeptime.py main=a.json main=b.json main=c.json branch=d.json branch=e.json branch=f.json

# Chrome traces: per phase, main-thread busy, GC, GPU process; top self-time events
uv run scripts/measure/trace.py main=Trace-a.json.gz branch=Trace-b.json.gz --window brush

# and the JavaScript functions carrying the time in that phase, by self and by total time
uv run scripts/measure/trace.py main=Trace-a.json.gz branch=Trace-b.json.gz --window pan --match 'lod/|lifecycle'

# what changed between two traces, what a function spends its time calling, and who calls a
# dependency's hot function
uv run scripts/measure/trace.py main=Trace-a.json.gz branch=Trace-b.json.gz --window brush --diff
uv run scripts/measure/trace.py main=Trace-a.json.gz --window brush --children 'preaggQuerySQL|^assembleQuery'
uv run scripts/measure/trace.py main=Trace-a.json.gz --window brush --callers '^toString'
```

`--functions` (or `--match PATTERN`, which implies it) reads the trace's CPU profile and prints
each function's milliseconds and its share of the window's sampled time that was not idle. A
production build's function names are minified, so to find WHICH function costs, record both
traces on the dev server, where names and files survive, and compare shares, not milliseconds.
The production A/B says how much; the dev trace says where.

A production build with its names kept says both: `npx vite build --minify false`, then the
preview as usual. No HMR and no dev-mode checks, so a function's share there is the share a user's
build has; its milliseconds are still a trace's, not a log's. That is the build to check a
dev-server finding on before acting on it (a brush read's SQL: 15 % on the dev server, 18 % there).

Three options read the call tree. Each names a function without its line, `name (dir/file)`, so
that one which moved within its file is the same function in both traces; the line stays where a
file has several functions of that name in a trace (anonymous ones). A function whose file moved or
was renamed still reads as one gone and one new: look for its name in both lists.

- `--diff` (two traces): the largest increases and decreases from the first trace to the second,
  by self and by total time, in place of the largest functions. Where to start when a phase got
  slower and nothing says why.
- `--children PATTERN`: for each function matching the regex, its total time by what it called
  directly, and `(self)`. Follow the largest row down to find what inside a hot function costs.
  A callee counts once per sample, so no row exceeds the total; under a function that calls
  itself (a tree's `toString`) the rows can add up to more than it.
- `--callers PATTERN`: for each matching function, its self time by the nearest caller in
  fjader's own code: who is behind a hot function of mosaic-sql or of Svelte's runtime. Own code
  is a URL matching `--own` (default `/src/`, as the dev server serves it). A production build
  has one bundle and no such URLs, and the script says so rather than guess: record on the dev
  server for this one.

`--names` gives the plain `--functions` tables the names without lines too.

`--gc` prints garbage collection as interruptions: per phase, GC time split into Blink's C++ heap
(`CppGC.*`: DOM nodes and WebGPU wrapper objects) and V8's, the tasks with GC in them, how many of
those ran longer than a frame (`--frame`, default 8.33 ms), and the most GC in one task. Report
the largest slice, not only the total: one 30 ms sweep is four dropped frames at 120 Hz. Set it
beside `dash30.py --created` from a run of the same build, which says what each phase made per
frame for a sweep to find.

`dash30.py` warns when runs differ in viewport or frame cadence: such runs don't compare. Each
script's `--help` lists its options. Write ad hoc Python only for what they don't answer, and
consider adding it to them.

What the numbers mean:

- **Queue wait** (statement logs): each connection serves its statements first in, first out, so
  a statement starts at the later of its send time and the end of the previous statement on its
  connection. A statement on a sliced lane interleaves with the main connection's in the worker,
  so its "work" includes slices spent serving the other. `qlog.py` folds per-run parts of table
  names (preagg hashes, view ids) into `*` so groups match across runs; `--raw` keeps them.
- **Main-thread times read high while the thread is busy:** a statement's settle time includes
  waiting for the main thread to get back to it (decoding, GPU uploads).
- **Frames:** p50 / p95 of `work` and GPU time per phase, and dropped frames against the idle
  phase's cadence, as the page's summary computes them.
- **Report** a table per phase or per step, with the build (`main` vs branch), the machine, the
  display rate, the window size and the number of runs, as in the measurements of #96. Say when
  a difference is within the runs' spread.

## Agent skill

A coding agent can follow this procedure as a skill: decide the metric, set up the A/B previews,
hand over the routes and run order, find the downloads, run the scripts, report, clean up. The
maintainer keeps one locally (`.agents/skills/measure/`, gitignored while it is evaluated); this
document and the scripts are what it builds on.
