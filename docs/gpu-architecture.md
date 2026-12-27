# GPU architecture and buffer layout

A living reference for what fjader passes to WebGPU, where each kind of state lives, and the patterns that keep every mark within WebGPU's default limits.

---

## 1. WebGPU limits and required features

**Fit WebGPU's default limits.** Higher adapter limits are headroom, never a requirement. A design that would exceed a default limit is redesigned rather than gated.

**Features are decided per feature:**

- `immediate_address_space` (`src/lib/gpu/immediates.ts`): **required.** Carries per-chart scale parameters and compute dispatch counts without per-chart uniform rebinds.
- `subgroups`: **opportunistic / allowed.** Already used by M4 decimation when the adapter supports it, with a fallback shader when it does not; allowed for future reductions, scans, ballots, and picking when measurements justify it. Shaders must never assume a fixed subgroup size (8–64 across vendors).
- HTML-in-Canvas: **required.** All chart text is rasterized through it. As with immediates, device setup refuses to start without it rather than drawing charts with no text.
- `timestamp-query`: requested opportunistically for performance probes.
- `indirect-first-instance`: requested when the adapter has it, so that a pan image can be drawn in slices across frames; without it, the image is drawn whole.

### Default limits that constrain fjader

`requestDevice` asks for no higher limits, so fjader always runs at the defaults. The M-series column shows adapter headroom (what could be requested), not what the device is configured with:

| Limit                             | Default (active) | M-series adapter headroom | Where pressure sits                                                                                                |
| --------------------------------- | ---------------: | ------------------------: | ------------------------------------------------------------------------------------------------------------------ |
| `maxStorageBuffersPerShaderStage` |            **8** |                        10 | Per-row channels + `@group(2) @binding(5)` `identitySlots`. Counted **per stage**, across all visible bind groups. |
| `maxImmediateSize`                |         **64 B** |                      64 B | **Full on every device.** `ChartScales` is 64 B everywhere; nothing more fits.                                     |
| `maxUniformBuffersPerShaderStage` |               12 |                        12 | Comfortable headroom.                                                                                              |
| `maxUniformBufferBindingSize`     |           64 KiB |                    64 KiB | Text atlas entry table (`TextAtlasEntries`) is 64 KiB (hard cap: 4,096 entries).                                   |
| `maxStorageBufferBindingSize`     |          128 MiB |                     4 GiB | 33.5M `f32` rows per column; 4,194,240 rows for a 32 B `Record` (one dispatch reaches 64 fewer than it holds).     |
| `maxBindGroups`                   |                4 |                         4 | fjader uses 3 (`@group(0)`–`@group(2)`); `@group(3)` stays free.                                                   |
| `maxVertexBuffers`                |                8 |                         8 | Separate budget from storage buffers (used for geometry + instance-rate attributes).                               |
| `maxTextureDimension2D`           |             8192 |                     16384 | Constrains atlas growth and any future shared multi-chart canvas.                                                  |

#### Holding sizes to the limits (`src/lib/gpu/device-limits.ts`)

One bind group or dispatch over a limit rejects the frame's submit, and with it **every** chart. So sizes are held before anything is encoded:

- **A buffer** grows by half, never past what may be bound (`grownBytes`).
- **A dispatch** has at most 65,535 workgroups an axis. A kernel over more rows either strides (`workgroupsFor`, `stridedLoop`: 64 rows a workgroup) or takes several lines (`dispatchLines`, `rowOf(gid)`: M4, whose subgroup operations need uniform control flow, which a loop would break).
- **A commit of more rows than fit** is refused whole (`BaseGPURenderer.refused`): the mark draws nothing and its chart says why, until a commit fits. Never the first rows that fit, which would look like all of them.
- **M4** keeps 24 bytes a bin of each series, so it is the series that count: about 2,800 at 2,000 bins. Past that (`M4Decimator.refused`) the line draws its rows as they are, which loses nothing and is not said.

---

## 2. Bind groups and immediates

All template shaders (`src/lib/gpu/ScaleTemplateSystem.ts`) share the same top-level layout across render passes and placement compute kernels:

| Container                       | Visibility                | Size / Contents                                                                                                                                                                                                    | Updated                                                                                    |
| ------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| **Immediates** (`ChartScales`)  | Vertex, Fragment, Compute | **64 B:** `scaleX` (16 B), `scaleY` (16 B), `entrance` (`vec4<f32>`, 16 B), `rows` (`vec4<u32>`, 16 B for placement dispatches; ignored by draws)                                                                  | Scales/entrance once per chart per frame; `rows` per placement dispatch (`GPUCoordinator`) |
| **`@group(0)`** — per chart     |                           |                                                                                                                                                                                                                    |                                                                                            |
| `@binding(0)` `frameUniforms`   | Vertex, Fragment, Compute | **96 B** uniform: `resolution`, `rangeMin`, `rangeMax`, `devicePixelRatio`, `activeFacetIdx`, `nullColor`, `plotOrigin`, `cellSize`, `otherColor`                                                                  | Resize, facet cell, theme                                                                  |
| `@binding(1–3)` Text atlas      | Fragment / Compute (text) | `textAtlas` (`texture_2d`), `textAtlasSampler`, `textAtlasEntries` (64 KiB uniform)                                                                                                                                | Text change                                                                                |
| **`@group(1)`** — per mark      | Mark-specific             | `markConstants` (uniform, 16-byte aligned; verified by `uniform-sizes.test.ts`), optional mode-specific uniforms (e.g. violin `BandSpread`), and per-row channel storage buffers (`array<f32>` or `array<Record>`) | Data commit, morph resolve, or uniform change                                              |
| **`@group(2)`** — shared scales |                           |                                                                                                                                                                                                                    |                                                                                            |
| `@binding(1)` `colorConfigs`    | Vertex, Fragment, Compute | **3 KiB** uniform: `array<ColorConfig, 64>` (48 B each; includes `slotBase` at byte 32 and `groupSlotBase` at byte 36)                                                                                             | Scale or group change                                                                      |
| `@binding(2)` `colorRamps`      | Fragment                  | Storage: `array<vec4<f32>>` (256 stops per continuous ramp slot)                                                                                                                                                   | Ramp change                                                                                |
| `@binding(3)` `ordinalPalettes` | Fragment                  | Storage: `array<vec4<f32>>`                                                                                                                                                                                        | Palette change                                                                             |
| `@binding(4)` `sizeConfigs`     | Vertex, Compute           | **1 KiB** uniform: `array<SizeConfig, 64>` (16 B each: `domainMin, domainMax, rangeMin, rangeMax`). Used by dot size scales **and** private inner scales (`SpreadScaleState`)                                      | Scale change or spring step                                                                |
| `@binding(5)` `identitySlots`   | Vertex, Fragment, Compute | Storage: `array<f32>` holding resolved band slot blocks, selection activity blocks, and `groupBlock` sub-band slot tables. Capped at 65,536 values for the page (`IDENTITY_SLOT_CAPACITY`)                         | Domain, sort, group, or selection fade                                                     |

### Why every storage count includes `+ 1`

`@group(2) @binding(5)` (`identitySlots`) is visible to vertex, fragment, and compute stages, so WebGPU counts it against every stage's 8-buffer limit whether a shader reads it or not. Fragment-only `colorRamps` and `ordinalPalettes` do **not** count against vertex or compute stages.

---

## 3. Shared GPU patterns across marks

### 3.1 Placement kernels and records (`RectsDriver`)

`RectsDriver` separates **inputs** (per-row `f32` columns), **placement compute kernels**, and **drawing**:

```
per-row columns (@group(1)) ──► geometry kernel  ──┐
immediates (scales, rows)   ──► appearance kernel ─┴──► records: array<Record> (32 B/row) ──► draw, labels, culling
@group(0) & @group(2)       ──┘
```

- The two compute kernels run sequentially in the same compute pass (`geometry` first, then `appearance`). They do **not** write strictly disjoint fields: `geometry` hands off per-row `groupActivity` through `records[i].alpha`, and `appearance` reads `records[i].alpha` before overwriting it with final opacity. WebGPU makes one dispatch's writes visible to the next in the same pass without an explicit barrier, so no second buffer is needed — **but dispatch order matters (`geometry` must precede `appearance`, never reordered or run independently)**.
- The draw shader binds only **2** storage buffers (`records` + `identitySlots`), and downstream consumers (`<Labels>`, picking) read `records` directly instead of re-binding every mark channel.
- **Resident raw marks (`DotsMark`):** Stay vertex-placed (plus `dots-cull` compute for 50k+ rows) over zero-copy shared `TableColumns` + `TableMask`. A 24 B per-row dot record across multiple views would multiply memory and lower the 128 MiB per-binding row ceiling ~6× (5.6M rows vs. 33.5M for an `f32` column; 8× / 4.2M at 32 B).
- **Paths (`LinesDriver`, `AreasDriver`):** Stay vertex-placed so curve subdivision (`CurveShaderLib`), M4 decimation, and `PathTransition` resampling work directly over the path's rows/samples.

#### Picking a row (`src/lib/gpu/Picks.ts`, `pick-kernel.ts`)

Which row a hover or a click is on, where only the GPU knows where the rows are (sub-bands, violins):

```
records, or a mark's own rows ──► search: one candidate a workgroup ──► reduce: one answer ──► readback (ring of 3)
```

- Encoded in the coordinator's frame after placement, so it searches the shapes that frame draws; a frame is made for it when no chart draws. All of a frame's picks share a pass, a parameter buffer (dynamic offsets) and a readback.
- A **hover** waits until `GPUCoordinator.shapesAtRest(chartId)`: no pan, scale, band, morph, rebin or entrance. A scale within half a pixel of its target is there (`looksAtRest`), and a pan image left up is no movement. A clock that only fades or recolours says so (`appearance`), or the tooltip would blink after each click. A **click** goes in the next frame, whatever moves.
- While the pointer moves, a hover is asked for in every frame, and several are on their way at once: an answer takes longer than a frame. They are numbered, so none is shown after a newer one, and one no frame has sent yet gives way to the next (`TooltipManager.#pickHover`).
- The answer is a row number **of what is drawn**, which a rebin may hold while the mark has a newer result: the commit carries what its rows are of (`RendererCommit.rows`), and the pick hands that back with the number.
- A **search** is WGSL that says how far row `i`'s shape is from the pointer, 0 inside it, and where it is (`pickSearchWgsl`). Equal distances go to the row drawn on top, so what is under the pointer is what is seen there.
  - Boxes (`BOX_SEARCH_WGSL`): read from the records, nothing placed again. 2 storage buffers.
  - Dots (`dots-pick.ts`): no record, so each row is placed as the draw places it, by the chart's scales and `dotPlace`. A renderer kernel (`InitConfig.kernels`), compiled after the mark can draw (`later`). Every row, not a culled scatter's kept list, which a pan image drawn ahead overwrites.
  - Violins' curves (`violin-pick.ts`): a curve has no shape a row, so each bin is given the stretch from halfway to the bin before to halfway to the one after, placed by the draw's own `spreadPx`. A bin with no spread, a gap, or a tail thinner than half a device pixel is left out. The place handed back is the outer edge at that bin. A transition's samples are not searched: a click while a curve travels finds the shape it is on its way to.
  - Grouped rules and ticks (`rules-pick.ts`): placed by the draw's own sub-band code. Within 4 px of a line counts as **on** it, so a median wins over the box it lies in, by the order they are drawn in. A line shorter than half a device pixel is not found.
  - The last three are kernels on one base (`kernel-pick.ts`): the draw's buffers in `@group(1)`, then the pick's parameters and its candidates.
- No cell of a facet grid is picked: none has a tooltip.
- A row drawn from its table is then fetched by its number (`tableRowSql`); one drawn from a result is read from it. A violin adds how much of its own curve lies below the bin (`distribution-tip.ts`), from the totals under its `kde()`: one pass over the lane's bins, no query. An ordinary `kde()` or density histogram adds it to the row it looks up (`TooltipMarkRegistration.complete`), found again in the result by `resultRowOf`, which goes once they are picked.

### 3.2 Sub-band grouping (`src/lib/gpu/sub-band.ts`)

Every grouped mark (`BarMark*`, `RuleMark*`, `TickMark*`, `DotsMark`, violins and histogram-violins) uses one GPU lookup:

- `MarkGroup` holds a refcounted `groupBlock` on the grouping field's `ColorScaleState`, packed into `identitySlots` and pointed to by `ColorConfig.groupSlotBase` (byte 36). Ungrouped charts use no slot space.
- Shaders pass the row's raw category ID into `groupedBand(lo, hi, scaleIndex, id, count)` (`GROUPED_BAND_WGSL`), which looks up `identitySlot(base, u32(id))` and splits `[lo, hi]` with the shared `SUB_BAND_WGSL` formula (`SUB_BAND_PADDING = 0.05`).
- Unknown/absent IDs and pre-packed frames map off-plot (`-1.0e6`), never to a shader `NaN` constant (which Chrome/Tint rejects); all casts to `u32` are guarded with `NanShaderLib`'s bit checks first.

### 3.3 Inner scales via `sizeConfigs` (`SpreadScaleState`)

When a mark has a local measure that lives _inside_ a band rather than on a chart axis (e.g., a violin's `spread`), it does **not** allocate a chart axis or duplicate `maxSpread` across multiple `MarkConstants` buffers:

- `SpreadScaleState` (`src/lib/scales/SpreadScaleState.svelte.ts`) extends `LinearScaleState` over `[0, widest]`. It steps on `GPUCoordinator.addAnimatedSource` and writes its width, `domainMax`, to a `sizeConfigs` slot from `ScaleRegistry.allocateSizeSlot()`. The slot holds the width and nothing else.
- **A chart's scales are held by `SpreadScales`** (`src/lib/scales/SpreadScales.ts`, on `ChartScales`). Marks that name one key, (band axis, unit, part of the band), are measured on one scale: a `kde()` violin over bars of the same density. It fits the widest value of them all, holds while results of any keep coming, and settles 300 ms after the last. Only densities and rates are shared; a total a bin is in units of the mark's own bins, so it keeps a scale of its own. The slot goes back when the last mark leaves.
- **Where a mark's shapes stand in the band is its own uniform** (`SpreadPlace`, 16 B: the slot, which side, the group's colour scale, and the number of sub-bands or, split, the id of the first half). Marks drawn to other sides can therefore share a slot.
- `bandSpreadWGSL` (`spreadPx`) places everything from the two: a curve's fill and both outlines, a transition's samples, and a histogram-violin's bars, which so meet the curve over them to the pixel.
- **64-slot page-wide cap:** `MAX_SIZE_SLOTS = 64` is shared by all violins and dot size scales on the page; asking for a 65th throws. Reporting that in the chart instead would be worth doing.

### 3.4 Packed lane identity for paths (`src/lib/gpu/lane-code.ts`)

`PathTransitionShader` matches old and new curves by a single `series` ID and carries `(dim, top, bottom, color, series, facet)` through its extract/merge samples. Its extract kernel already uses **8 / 8** storage buffers on a faceted, coloured area, leaving no room for a separate band column. For paths over a band axis, series IDs also repeat in every band, so without a distinct per-`(band, series)` ID every band would morph from the first band's shape:

- SQL computes a single `f32` lane code after `dense()` padding (`src/lib/transforms/lane-code.ts`): **10 bits band (`0..1022`) + 9 bits series (`0..510`) + 5 bits group (`0..30`) = 24 exact `f32` bits**. All 24 bits are used; facets stay in their own column because transitions treat each facet as holding the same series.
- Each field is biased by `+1` so absent/`-1` encodes as `0`; an out-of-range or `NULL` ID becomes `'NaN'::REAL`, and its row is not drawn. A field with more categories than its bits hold is reported in the chart (`props:lanes`); a single row with a `NULL` ID is not.
- **A histogram-violin's bars** hold the lane in the first channel of their band axis and the spread in the second. Only the spread travels between results (`rect-columns.ts`): a blend of two lanes is a third one's. A rebin's cut hands each bar's lane on to its pieces.
- Shaders decode `laneBand`, `laneSeries`, and `laneGroup`. The lane code disambiguates curves across bands, and keeps `PathTransitionShader`'s extract kernel within 8 storage buffers, where a separate band column would be a ninth. (`AreasDriver`'s draw would reach 8 with a band column, and pass it only with a group column as well.) It needs no extra columns in `MorphedChannels`, `PathShaderLib`, or `LinesSource` outlines.

### 3.5 Compile-time shader gating vs. fixed layouts

- **Compile-time gating (`AreasDriver`, `LinesDriver`, `RectsDriver`):** Optional modes that change geometry or bindings (`faceted`, `binnedAxis`, `spreadBand`, the last for curves and for a histogram-violin's bars) compile into distinct pipeline cache keys so ordinary marks pay zero runtime cost and keep identical shaders/bindings (non-violin lines and areas contain no violin code or bindings).
- **Fixed layout with stand-in bindings (`DotsDriver`):** The `group` and `rows` bindings are always present, filled with unread stand-ins when a scatter is not grouped, or neither masked nor culled. Only facets are compiled apart (`dots-faceted`), as an instance-rate vertex attribute. Every scatter's draw is therefore at **8 / 8** storage buffers, with two variants instead of one for each combination of modes.

### 3.6 Single source of truth for selection dimming (`activity-reads.ts`)

`activityReads()` (`src/lib/components/rendering/activity-reads.ts`) is read twice:

1. By each renderer to generate its WGSL `selectionDim(...)` call (`markActivityWGSL`, `connectedActivityWGSL`, `groupActivityWGSL`, `spreadActivityWGSL`).
2. By `MarkLifecycleV2.#reads` to decide whether a categorical selection on a field dims the mark on the GPU or filters it in DuckDB.

Deriving both from one table prevents a mark from being filtered _and_ dimmed at once, or neither. One known exception (documented in `activity-reads.ts`): if a field's activity block does not fit in `identitySlots`, dimming and routing can still disagree. That buffer's cap is in the table in section 2.

---

## 4. Current storage-buffer budget by stage

Checked by `src/lib/components/rendering/grouped-shaders.test.ts` (storage counts + `naga` WGSL validation) and `src/lib/gpu/path-transition.test.ts` (`PathTransitionShader` extract):

| Stage / Driver                                             | Storage buffers | Notes                                                                                                            |
| ---------------------------------------------------------- | --------------: | ---------------------------------------------------------------------------------------------------------------- |
| `DotsDriver` draw (every scatter)                          |       **8 / 8** | Always binds `group` and `rows` (with unread stand-ins) + `identitySlots`; `facet` is a vertex attribute         |
| `dots-cull` (`cull-tag-kept`)                              |       **8 / 8** | Includes `identitySlots`; at default ceiling                                                                     |
| `dots-pick` search                                         |       **7 / 8** | `x, y, radius, mask, group, found, identitySlots`; the answers are the second pass's (`grouped-shaders.test.ts`) |
| `violin-pick` search                                       |       **5 / 8** | `dim, top, series(lane), found, identitySlots`; `SpreadPlace` is a uniform                                       |
| `rules-pick` search (grouped, with an extent)              |       **6 / 8** | `position, extent0, extent1, group, found, identitySlots`                                                        |
| `PathTransitionShader` extract (faceted coloured area)     |       **8 / 8** | `vertices, slotSeries, dim, a, series, b, colour, facet` (no `@group(2)`); enforced in `path-transition.test.ts` |
| `RectsDriver` geometry kernel (binned + faceted)           |       **8 / 8** | `x0, x1, y0, y1, records, seams (binnedAxis), facets, identitySlots`                                             |
| `RectsDriver` geometry kernel (histogram-violin + faceted) |       **8 / 8** | The same eight: the lane and the spread take the band axis's two channels; `SpreadPlace` is a uniform            |
| `RectsDriver` appearance kernel (faceted)                  |       **8 / 8** | `x0, y0, color, alpha, share, records, facets, identitySlots` (7 / 8 un-faceted)                                 |
| `RectsDriver` draw (vertex)                                |       **2 / 8** | `records` + `identitySlots`                                                                                      |
| `AreasDriver` draw (violin + faceted)                      |       **7 / 8** | `dim, top, bottom, series(lane), color, facet, identitySlots`                                                    |
| `LinesDriver` draw (violin outline + faceted)              |       **6 / 8** | `x, y, series(lane), color, facet, identitySlots`                                                                |
| `RulesDriver` draw (grouped + faceted)                     |       **6 / 8** | Group ID passed as vertex attribute                                                                              |

---

## 5. Playbook when a pass hits the 8-storage-buffer limit

Choose the mechanism based on **where the data comes from** and **which stage reads it**:

| Situation                                                                                                                                 | Mechanism                                                                                                         | Why                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Multiple discrete IDs from a SQL query (e.g. `band` + `series` + `group`, or separate `u32` packed IDs)                                   | **Bit-pack into one `u32` (32 b) or `f32` (24 b) in SQL** (`lane-code.ts`)                                        | Almost zero SQL cost and frees 1–2 bindings; flows through `PathTransition` / `MorphedChannels` untouched. Always `+1`-bias for `-1`/absent, validate bounds, and keep facets out of transition lane IDs (24 bits in `laneCode` are already full).                            |
| Compute pass over a query's result rows, or its continuous `f32` channels                                                                 | **Two kernels and one interleaved `Record` buffer** (`RectsDriver` `geometry` → `appearance`)                     | Splits the inputs between kernels without quantizing positions. Consecutive dispatches in one compute pass see earlier writes without an explicit barrier; where a later kernel reads an earlier one's handoff (`groupActivity` in `records[i].alpha`), their order is fixed. |
| Compute pass over resident `TableColumns` (1M+ rows, zero-copy shared columns)                                                            | **Split the pass, handing over something small**: a grid of cells, or one bit per row (`dots-cull`)               | A `Record`, or any packed copy, is a buffer per row _per mark_: too much memory at this size (section 3.1).                                                                                                                                                                   |
| Vertex shader needing a per-row value only at its _own_ `instanceIdx` (never a neighbour like `nextIdx`, and never an indirect row index) | **Instance-rate vertex attribute** (`@location(n)`)                                                               | Uses the separate `maxVertexBuffers = 8` budget (already used for facets and for `RulesDriver` group IDs). Does **not** work for grid-mode path shaders (`rowIdx != instanceIdx`) or culled scatters (`rows[instanceIdx]`).                                                   |
| Per-mark scalar or small table changing per frame across multiple drivers (fill + outlines + layered marks)                               | **Shared uniform slot** (`sizeConfigs` / `colorConfigs` in `@group(2)`) or small mode-only uniform in `@group(1)` | Uniforms have a separate 12-buffer stage budget and update all consumers in one write. Never add fields to 64 B immediates.                                                                                                                                                   |
