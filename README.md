# fjader

An experimental charting library for Svelte and Python with a declarative, grammar-of-graphics API, that queries DuckDB and renders with WebGPU. It is not feature complete, and the API may still change.

fjader builds on the ideas of [Mosaic](https://github.com/uwdata/mosaic): charts are described as marks whose data comes from SQL queries run in DuckDB, and linked charts filter each other through selections. Its marks and channels borrow from [Observable Plot](https://observablehq.com/plot/), but the API is its own and not compatible with Plot's. Query results arrive as Arrow and are drawn with WebGPU.

There are three ways to use it: Svelte components; a JSON spec, rendered from JavaScript with `Fjader.render(element, spec)`; and a Python package that builds specs and renders them in Jupyter, marimo or Streamlit.

The name comes from Swedish _fjäder_ (say "fyeh-der"), which means both spring and feather.

## Install

```bash
npm install @fjader/svelte @uwdata/mosaic-sql   # Svelte 5 components, and the SQL builder the examples use
pip install fjader                 # Python: marimo and Jupyter
pip install "fjader[streamlit]"    # Python: Streamlit
```

`@uwdata/mosaic-sql` is a peer dependency (0.34 or 0.35), so your app and fjader share one copy. Two copies would not recognise each other's expressions: an aggregate such as `sum(...)` written with one would be misread by the other.

fjader needs Chrome 157 or later, or another Chromium browser on that version. It relies on three recent features other browsers don't ship yet: WebGPU's `immediate_address_space`, through which every chart passes its scales to the shaders (so every zoom and pan uses it); HTML-in-Canvas (`GPUQueue.drawElementImageToTexture`), through which all of a chart's text, axis labels included, is drawn on the GPU; and the `Temporal` API, used for calendar offsets. There is no fallback renderer: without immediates or HTML-in-Canvas, fjader stops at startup with a message naming what is missing.

Four things to know before using it in a deployed app:

- **Data goes to the browser in full.** The Python widget and the Streamlit component send every column of a DataFrame to the browser, where DuckDB-WASM queries it. Anyone viewing the app can extract it, so pass only the columns you mean to show. In Jupyter, saved widget state can also store the data in the notebook file.
- **DuckDB-WASM loads from jsDelivr at runtime by default.** A Svelte app can serve the files itself with `initFjader({ bundles })`, or pass a DuckDB instance it already has with `initFjader(connectionFrom(conn))`. `Fjader.render()`, the Python widget and Streamlit always load from the CDN, so locked-down networks that block it cannot render charts with them.
- **Specs are trusted input.** A spec's `{ "sql": "…" }` field runs as raw SQL in the viewer's DuckDB-WASM. Don't build specs from untrusted input.
- **A mark that draws every row is supported up to about 16 million rows.** Aggregated and binned marks are sized by the chart, not by the data, so the table itself can be larger; the limit is for marks that draw each row, such as a scatter or a raw line. It follows from WebGPU's default buffer limits.

## Svelte

```svelte
<script>
	import {
		initFjader,
		ChartContainer,
		AxisLeft,
		AxisBottom,
		Grid,
		BarMarkY,
		stack
	} from '@fjader/svelte';
	import { count, loadParquet } from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';

	const { queryEngine } = initFjader();
	let loaded = $state(false);

	// DuckDB-WASM fetches only full URLs; a bare path means its own file system.
	onMount(async () => {
		const url = new URL('/data/penguins.parquet', location.href).href;
		await queryEngine.exec([loadParquet('penguins', url).toString()]);
		loaded = true;
	});
</script>

{#if loaded}
	<div style="height: 400px">
		<ChartContainer xLabel="island" yLabel="count">
			<AxisLeft />
			<AxisBottom />
			<Grid />
			<BarMarkY table="penguins" x="island" y={count()} fill="species" transforms={[stack()]} />
		</ChartContainer>
	</div>
{/if}
```

A chart is a container, and everything in it is its child: axes, grid, marks, and the crosshair, brushes, toggles and legend when you add them; each draws where it belongs. It fills its parent, so give the parent a height; the Python widget and Streamlit set one for you (400 and 500 px). The same chart can be written as a JSON spec and rendered with `Fjader.render(element, spec)`; the npm package ships Svelte source, so this needs a build that compiles Svelte, such as Vite with the Svelte plugin.

Data colours follow a theme: from CSS, `--fjader-color` (marks given no colour) and `--fjader-color-1` to `-N` (the categorical palette, as many colours as you define); from JS, `initFjader({ theme })` or a spec's `theme`, which also sets ramps, named schemes (`scheme="brand"`) and the font. Any colour may be `light-dark()` or `var()`, or in a theme a `{ light, dark }` pair, and charts follow a switch between light and dark with no rebuild. A mark's own colour or scheme wins. Charts inherit the page's font unless `--fjader-font` is set.

When the component that called `initFjader()` unmounts, fjader releases its GPU device and, if it started DuckDB itself, ends that worker; a connection you passed in stays open. A load still running then, such as the `queryEngine.exec` above when its page is left early, rejects with an `AbortError`, which can be ignored.

## Python

```python
import polars as pl
import fjader as fj

weather = pl.read_parquet("seattle-weather.parquet")

fj.plot(
    fj.dot(data=weather, x="date", y="temp_max", fill="weather", r="precipitation"),
    x_label="Date",
    y_label="Max temperature (°F)",
)
```

Charts display on their own in marimo and Jupyter; in Streamlit, call `fj.streamlit.render(chart)`. polars DataFrames need nothing more; pandas ones need pyarrow (`pip install "fjader[pyarrow]"`). Marks compose: `*` overlays two marks in one chart, `+` places charts side by side, and `df.fj.dot(x=..., y=...)` works straight from a pandas or polars DataFrame.

Themes set data colours and font, for the session or one chart: `fj.set_theme(color=..., ordinal=[...], sequential=[...], schemes={"brand": [...]}, font=...)`, and `theme=` on `fj.plot`, `fj.hconcat` and `fj.vconcat` or in `.opts(theme=...)`, merged over the session's. A colour can be `{"light": ..., "dark": ...}`: charts follow the notebook's light or dark theme with no re-run. A theme is read when a chart is shown.

A DataFrame goes to the browser once per page: a chart shown again over the same rows (a re-run cell, another chart) uses the copy the page already has. So a notebook saved from a live session, with marimo's _Download as HTML_ or Jupyter's _Save Widget State_, can lack the data of charts shown again; without a kernel they show an error. To share a notebook with its charts, export it with `marimo export html notebook.py` or `jupyter nbconvert --to html --execute notebook.ipynb`: they run it afresh, and each chart carries its data.

## Violins, box plots and jittered dots

A distribution for each category of an axis is a mark like any other: it takes a selection, a tooltip and a legend, and overlays with other marks. The violin and box marks are short for marks you can also write yourself.

```svelte
<!-- A violin a species -->
<ViolinMarkY table="penguins" x="species" y="body_mass" fill="species" />

<!-- Split: two groups back to back. nulls="drop": some penguins have no sex, and a split takes two -->
<ViolinMarkY table="penguins" x="species" y="body_mass" fill="sex" side="split" nulls="drop" />

<!-- Every penguin, with half a violin over them -->
<DotsMark table="penguins" x="species" y="body_mass" fill="species" r={1.5} jitter={0.3} />
<ViolinMarkY table="penguins" x="species" y="body_mass" fill="species" side="right" />

<!-- A box plot, a box a sex side by side -->
<BoxMarkY table="penguins" x="species" y="body_mass" fill="sex" group />
```

```python
fj.violin_y(data=df, x="species", y="body_mass", fill="species")
fj.violin_y(data=df, x="species", y="body_mass", fill="sex", side="split", nulls="drop")
(
    fj.dot(data=df, x="species", y="body_mass", fill="species", r=1.5, jitter=0.3)
    * fj.violin_y(data=df, x="species", y="body_mass", fill="species", side="right")
)
fj.box_y(data=df, x="species", y="body_mass", fill="sex", group=True)
```

`ViolinMarkX` and `BoxMarkX` (`fj.violin_x`, `fj.box_x`) lie down, with the category on `y`. `side` is `"both"` (the default), `"split"`, or one half: `"left"` or `"right"`, lying down `"top"` or `"bottom"`. `group` puts them side by side in their band.

Underneath, a violin is an area over bins, and a box plot is whiskers, a box and a median. Write those for what the short forms do not do, such as bars in place of a curve or whiskers at other quantiles:

```svelte
<!-- The first violin -->
<AreaMarkX table="penguins" x="species" y={bin('body_mass')} fill="species" transforms={[kde()]} />

<!-- As a histogram -->
<RectXMark table="penguins" x="species" y={bin('body_mass')} fill="species" />

<!-- A box plot with whiskers from the 5th percentile to the 95th -->
<RuleMarkX
	table="penguins"
	x="species"
	y1={quantile('body_mass', 0.05)}
	y2={quantile('body_mass', 0.95)}
/>
<BarMarkY
	table="penguins"
	x="species"
	y1={quantile('body_mass', 0.25)}
	y2={quantile('body_mass', 0.75)}
	fill="species"
/>
<TickMarkY table="penguins" x="species" y={median('body_mass')} stroke="black" />
```

`bin`, `kde` and `quantile` come from `@fjader/svelte`, `median` from `@uwdata/mosaic-sql`. In a component, keep `transforms` in a constant (`const smooth = [kde()]`): a new array rebuilds the mark.

## How it works

**Queries.** Aggregation, binning, filtering, top-N, stacking and normalization compile to SQL and run in DuckDB-WASM in the browser. What reaches JavaScript is sized by the chart, not by the data.

**Selections.** As in Mosaic, brushes crossfilter the other charts, and pre-aggregated tables binned at pixel resolution keep brushing fast. fjader builds them on the first hover over a chart.

**Marks.** Charts are built from marks (dots, bars, rects, lines, areas, rules, text, parallel coordinates). Marks declare the scales they need, and charts sharing a variable share its scale.

**Rendering.** WebGPU shaders draw the marks, and the text too: axis labels, `TextMark` and `<Labels>` are laid out by the browser and drawn into a texture through HTML-in-Canvas. A fixed-timestep spring simulation animates domain changes and transitions between states. Level-of-detail rungs move between dots, bins and smoothed density; shift+scroll moves through them.

## Project structure

```
src/lib/
  components/     Marks, charts, axes, legends, interaction overlays
  query-engine/   DuckDB connection, crossfilter, pre-aggregation
  transforms/     Transform pipeline (SQL first, then JS)
  scales/         Scale requirements, resolution and shared scale state
  gpu/            GPUCoordinator, pipelines, shader libraries
  animation/      Spring physics and the fixed-timestep loop
  lod/            Level-of-detail rungs
  interactors/    Brushes, toggles, tooltips, pan and zoom
  spec/           JSON spec renderer and export
python/fjader/    Python API, Jupyter widget, Streamlit component
```

## Development

```bash
npm install
npm run fetch-data       # Example datasets, from their upstream sources
npm run dev              # Dev server with examples and test routes
npm run build            # Production build
npm run lint             # ESLint + Prettier
npx vitest               # JavaScript tests
npm run build:python     # Widget and Streamlit bundles, then the Python wheel
```

The Python package's widget and Streamlit bundles are build output and not in git. In a checkout, run `npm run build:all` before using the Python package, and again after changing JavaScript code.

The pages under `src/routes/` are development and test pages for working on fjader, not documentation. They read the example data that `npm run fetch-data` downloads.

How the GPU side is laid out, and what to do when a shader runs out of storage buffers, is in `docs/gpu-architecture.md`; how performance is measured, in `docs/measuring.md`.

## Acknowledgements

fjader takes ideas from two projects, and in places code from Mosaic:

- **[Mosaic](https://github.com/uwdata/mosaic)**, by the UW Interactive Data Lab. fjader began as a Mosaic client, with `@uwdata/mosaic-core` as a dependency, and its query layer still follows Mosaic's design: pre-aggregation with sufficient statistics and the crossfilter selection model. The API, interactors and JSON spec layout are modeled on vgplot's, without being compatible with it. As fjader moved to rendering directly in WebGPU, it needed its queries tied more closely to its marks: results shaped for GPU buffers, query timing coupled to interaction frames, and state that follows Svelte 5's reactivity rather than a callback protocol. So it replaced `mosaic-core` with its own query layer, adapted from Mosaic's, and still builds every query with `@uwdata/mosaic-sql`.
- **[Observable Plot](https://github.com/observablehq/plot)**, by Observable. Mark names, channel shorthands, stacking conventions and many defaults are modeled on Plot's.

Mosaic is described in Jeffrey Heer and Dominik Moritz, [_Mosaic: An Architecture for Scalable & Interoperable Data Views_](https://idl.uw.edu/papers/mosaic), IEEE Transactions on Visualization and Computer Graphics 30 (Proc. VIS 2023), 2024, [doi:10.1109/TVCG.2023.3327189](https://doi.org/10.1109/TVCG.2023.3327189).

It also rests on [DuckDB](https://duckdb.org) and [DuckDB-WASM](https://github.com/duckdb/duckdb-wasm), [Flechette](https://github.com/uwdata/flechette), [d3](https://d3js.org) and [Svelte](https://svelte.dev).

## License

BSD 3-Clause; see [LICENSE](https://github.com/dlyngman/fjader/blob/main/LICENSE). [NOTICE](https://github.com/dlyngman/fjader/blob/main/NOTICE) credits the work fjader adapts or builds on and reproduces the licenses of Mosaic and Observable Plot in full. The Python package's bundled JavaScript ships with a `THIRD_PARTY_LICENSES.txt` covering every package compiled into it.
