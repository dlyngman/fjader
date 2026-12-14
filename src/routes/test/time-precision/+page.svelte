<script>
	/**
	 * Time far from a scale's origin: what is drawn, and the checks behind it.
	 *
	 * One f32 of seconds from the origin steps by 32 s ten years out. Marks
	 * on a time axis count their positions from an origin near the view
	 * instead (TimeScaleState.queryOrigin; a time bin's edges from their
	 * exact values, gpu/bin-edges), and each layer is drawn through params
	 * counted from its own (RendererCommit.originX).
	 *
	 * Data: ten years. Rows at random over all of it, and a wave sampled
	 * densely in four places (an hour one month in and one year in at 0.1 s,
	 * the last hour at 1 s, the last minute at 10 ms), plus rows bunched in
	 * three waves in the last minute so its histogram has a shape.
	 *
	 * Charts: a scatter of every row with a brush and a constant rule 30 s
	 * before the data's end (on "the last minute", the middle of the plot); a histogram on the
	 * scatter's own scale (the checkbox mounts it late); a histogram on a
	 * time scale of its own, behind a checkbox; the bins' counts as dots on
	 * the scatter's scale (aligned on the binned axis: the dots are matched
	 * by their exact edges); the wave as a line and as an area. They may be zoomed a billion times, so the wheel
	 * works at the views the buttons set.
	 *
	 * Buttons, each saving a JSON file where it says:
	 *   a view          sets every time scale's domain
	 *   Save log        time-precision.json: origins, the marks' transition
	 *                   records, the binned statements' SQL
	 *   GPU origins     each time scale's query and GPU origin, the steps taken
	 *   Brush cost      time-brush-cost.json: a brush's predicate, four ways
	 *
	 *   ?rows=N   the rows at random (default 200000)
	 */
	import { initFjader } from '$lib';
	import { attachQueryLog } from '$lib/query-engine/debug/query-log';
	import { observeTransitions } from '$lib/animation/transition-log';
	import {
		ChartContainer,
		AxisLeft,
		AxisBottom,
		DotsMark,
		LineMark,
		AreaMarkY,
		RectYMark,
		RuleMarkX,
		IntervalX
	} from '$lib/components';
	import { Grid } from '$lib/components/guides';
	import { bin } from '$lib/sql/bin';
	import { count } from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';

	const { queryEngine, scaleRegistry, gpuCoordinator } = initFjader();
	// Every statement sent: the saved log keeps the binned ones' SQL (their
	// bins' interval and the window they are padded over are in the text).
	const statementLog = attachQueryLog(queryEngine);
	// Every transition a mark starts (transition-log.ts): a rebin's decision
	// (hold, forward and why, swap), a morph, a path's steps. The saved log
	// keeps the last of them, so a rebin that snapped says what it was given.
	const transitions = [];
	if (typeof window !== 'undefined') {
		observeTransitions((record) => {
			transitions.push({
				t: Math.round(record.time),
				part: record.part,
				snap: record.snap,
				label: record.label,
				detail: record.detail ?? null
			});
			if (transitions.length > 400) transitions.splice(0, 200);
		});
	}
	const search = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
	const rows = Math.max(1, Math.round(Number(search?.get('rows') ?? 200_000)) || 200_000);

	const BASE = '2015-01-01';
	const YEARS = 10;
	const SPAN = YEARS * 365 * 86400;
	const MONTH = 30 * 86400;
	const YEAR = 365 * 86400;
	/** Each view: its name, its start in seconds from BASE and its length. */
	const VIEWS = [
		['ten years (home)', 0, SPAN],
		['an hour, one month in', MONTH, 3600],
		['an hour, one year in', YEAR, 3600],
		['the last hour', SPAN - 3600, 3600],
		['a minute, one year in', YEAR, 60],
		['the last minute', SPAN - 60, 60]
	];

	let loaded = $state(false);
	let failed = $state('');
	let view = $state(VIEWS[0][0]);
	let chartEl = $state(null);
	let saved = $state(false);

	onMount(async () => {
		try {
			const b = `epoch_us(TIMESTAMP '${BASE}')`;
			const wave = (t) => `50 + 30 * sin(${t})`;
			// Microsecond instants: BIGINT arithmetic, an INTERVAL's count is 32 bits.
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE tp AS
				SELECT make_timestamp(${b} + CAST((hash(i * 7 + 1) % 1000000) / 1000000.0 * ${SPAN} * 1e6 AS BIGINT)) AS ts,
					CAST((hash(i * 7 + 2) % 1000000) / 10000.0 AS REAL) AS y
				FROM range(0, ${rows}) r(i)
				UNION ALL SELECT TIMESTAMP '${BASE}', 50
				UNION ALL SELECT make_timestamp(${b} + CAST(${MONTH} AS BIGINT) * 1000000 + i * 100000), ${wave('i / 600.0')} FROM range(36000) r(i)
				UNION ALL SELECT make_timestamp(${b} + CAST(${YEAR} AS BIGINT) * 1000000 + i * 100000), ${wave('i / 600.0')} FROM range(36000) r(i)
				UNION ALL SELECT make_timestamp(${b} + (CAST(${SPAN} AS BIGINT) - 3600 + i) * 1000000), ${wave('i / 60.0')} FROM range(3540) r(i)
				UNION ALL SELECT make_timestamp(${b} + CAST(${SPAN} AS BIGINT) * 1000000 - 60000000 + i * 10000), ${wave('i / 100.0')} FROM range(6000) r(i)
				UNION ALL SELECT make_timestamp(${b} + CAST(${SPAN} AS BIGINT) * 1000000 - 60000000
					+ CAST(least(59.99, greatest(0, 60 * (i / 12000.0 + 0.045 * sin(18.85 * i / 12000.0)))) * 1000000 AS BIGINT)), ${RUG}
				FROM range(12000) r(i)
			`);
			// The wave alone, in time order, for the line.
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE tp_wave AS
				SELECT ts, y FROM tp
				WHERE y <> ${RUG} AND ((epoch(ts) - epoch(TIMESTAMP '${BASE}') BETWEEN ${MONTH} AND ${MONTH + 3600})
					OR (epoch(ts) - epoch(TIMESTAMP '${BASE}') BETWEEN ${YEAR} AND ${YEAR + 3600})
					OR (epoch(ts) - epoch(TIMESTAMP '${BASE}') >= ${SPAN - 3600}))
				ORDER BY ts
			`);
			loaded = true;
		} catch (error) {
			failed = String(error?.message ?? error);
		}
	});

	/** The page's time scales (the two charts share one, by table column or not). */
	function timeScales() {
		const out = [];
		for (const [scale] of scaleRegistry.scaleUsage) {
			if (scale.scaleType === 'time' && scale.t0) out.push(scale);
		}
		return out;
	}

	/**
	 * Where each time scale's marks count from and its GPU origin is (seconds
	 * from its t0), and the steps taken on the page.
	 */
	let origins = $state(null);
	/** The histogram on the scatter's scale: off and on again mounts it late. */
	let histogram = $state(true);
	/** A histogram on a time scale of its own (xScale={false}). */
	let histogramAlone = $state(false);

	/**
	 * Mounted, the histogram on a scale of its own starts at the whole ten
	 * years: the view buttons set the scales there were. The view is set on
	 * its scale once it has one (a t0: its extent registered), within 5 s.
	 */
	async function alone(event) {
		histogramAlone = event.currentTarget.checked;
		if (!histogramAlone) return;
		const before = new Set(timeScales());
		const end = performance.now() + 5000;
		while (performance.now() < end) {
			await new Promise((r) => setTimeout(r, 50));
			if (timeScales().some((s) => !before.has(s))) return show(view);
		}
	}
	/**
	 * How far the charts may be zoomed into the data's extent: the default
	 * (100 times) stops at about 36 days of these ten years, long before an
	 * f32 shows. A billion times is a third of a second, so the wheel works
	 * at the views the buttons set.
	 */
	const DEEP = 1e9;
	/**
	 * The y of the rows that give the last minute's histogram a shape: twelve
	 * thousand more rows there, bunched in three waves (four times as dense
	 * at a crest as in a trough), drawn by the scatter as a line of dots along
	 * its foot. Without them every bin of the minute counts the same, and a
	 * rebin that morphs looks like one that does not.
	 */
	const RUG = 2;
	function readOrigins() {
		origins = {
			scales: timeScales().map((s) => ({
				name: s.name,
				queryOrigin: s.queryOriginNow,
				gpuOrigin: s.gpuOriginNow,
				domain: Array.from(s.domain.current)
			})),
			steps: gpuCoordinator.timeOriginSteps
		};
		return origins;
	}

	function show(name) {
		const v = VIEWS.find((x) => x[0] === name);
		if (!v) return;
		view = name;
		const from = new Date(Date.parse(`${BASE}T00:00:00Z`) + v[1] * 1000);
		const to = new Date(from.getTime() + v[2] * 1000);
		for (const scale of timeScales()) {
			scale.domain.set([scale.dateToOffset(from), scale.dateToOffset(to)]);
		}
	}

	/** The plot's width in device px: what a step is measured against. */
	function plotWidth() {
		const svg = chartEl?.querySelector('svg.svg-foreground');
		return svg ? svg.getBoundingClientRect().width * devicePixelRatio : 2000;
	}

	async function save() {
		const scale = timeScales()[0];
		const blob = new Blob(
			[
				JSON.stringify({
					page: 'time-precision',
					origins: readOrigins(),
					transitions: transitions.filter((r) => r.part !== 'domain').slice(-80),
					// The last binned statements, oldest first: when sent (ms), and the SQL.
					binStatements: statementLog.statements
						.filter((st) => st.sql.includes('time_bucket'))
						.slice(-16)
						.map((st) => ({ start: Math.round(st.start), sql: st.sql.slice(0, 2400) })),
					rows,
					years: YEARS,
					t0: scale?.t0?.toISOString() ?? null,
					plotWidthPx: plotWidth(),
					viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
					userAgent: navigator.userAgent
				})
			],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = 'time-precision.json';
		a.click();
		URL.revokeObjectURL(a.href);
		saved = true;
	}

	const fmt = (v, digits = 2) => (v == null ? '' : Number(v).toFixed(digits));

	// --- What a brush's predicate on a time axis costs --------------------

	let brushResult = $state('');
	/**
	 * A brush on a time axis filters the other charts' rows by a range of the
	 * time column. Four ways to write it, over 2M rows, each a count of the
	 * rows in a brush a tenth of the extent wide and in one a thousandth
	 * wide, nine times in turn (the first a warm-up):
	 *
	 *   float    as on main: the column as an f32 of seconds from the origin
	 *   double   the same as a DOUBLE, from integer microseconds: exact
	 *   micros   the column's microseconds against integer bounds: exact
	 *   column   the column itself against timestamp bounds: exact, and the
	 *            only one the database can answer from its min/max statistics
	 *
	 * Rows are counted too: the three exact forms must agree; the float may
	 * differ by the rows within its rounding of a bound. Saved as
	 * time-brush-cost.json.
	 */
	async function brushCost() {
		brushResult = 'running…';
		try {
			const origin = Date.parse(`${BASE}T00:00:00Z`) / 1000;
			const originUs = BigInt(origin) * 1_000_000n;
			const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
			const n = 2_000_000;
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE tp_cost AS
				SELECT make_timestamp(epoch_us(TIMESTAMP '${BASE}') + CAST((hash(i * 7 + 1) % 1000000) / 1000000.0 * ${SPAN} * 1e6 AS BIGINT)) AS ts,
					CAST((hash(i * 7 + 2) % 1000000) / 10000.0 AS REAL) AS y
				FROM range(0, ${n}) r(i)
			`);
			const out = [];
			let nonce = 0;
			for (const [name, share] of [
				['a tenth', 0.1],
				['a thousandth', 0.001]
			]) {
				// In the last year, ten years out: where the f32 is coarsest.
				const lo = SPAN * 0.95;
				const hi = lo + SPAN * share;
				const loUs = originUs + BigInt(Math.ceil(lo * 1e6));
				const hiUs = originUs + BigInt(Math.floor(hi * 1e6));
				const variants = {
					float: `CAST((epoch(ts) - ${origin}) AS REAL) BETWEEN ${Math.fround(lo)} AND ${Math.fround(hi)}`,
					double: `CAST(epoch_us(ts) - ${originUs} AS DOUBLE) / 1000000 BETWEEN ${lo} AND ${hi}`,
					micros: `epoch_us(ts) BETWEEN ${loUs} AND ${hiUs}`,
					column: `ts BETWEEN make_timestamp(${loUs}) AND make_timestamp(${hiUs})`
				};
				const kinds = Object.keys(variants);
				const ms = Object.fromEntries(kinds.map((k) => [k, []]));
				const rows = {};
				for (let run = 0; run < 10; run++) {
					for (let i = 0; i < kinds.length; i++) {
						const kind = kinds[(i + run) % kinds.length];
						const sql = `SELECT count(*) AS c FROM tp_cost WHERE ${variants[kind]} /* ${nonce++} */`;
						const t = performance.now();
						const table = await queryEngine.query(sql);
						const took = performance.now() - t;
						rows[kind] = Number(table.toArray()[0].c);
						if (run > 0) ms[kind].push(took);
					}
				}
				out.push({
					brush: name,
					rows,
					medians: Object.fromEntries(kinds.map((k) => [k, median(ms[k])])),
					runs: ms
				});
			}
			await queryEngine.exec(`DROP TABLE IF EXISTS tp_cost`);
			const version = (await queryEngine.query(`SELECT version() AS v`)).toArray()[0].v;
			brushResult = out
				.map(
					(r) =>
						`${r.brush}: ` +
						Object.entries(r.medians)
							.map(([k, v]) => `${k} ${fmt(v, 1)} ms (${r.rows[k]} rows)`)
							.join(', ')
				)
				.join('; ');
			const blob = new Blob(
				[
					JSON.stringify({
						page: 'time-precision',
						check: 'brush cost',
						duckdb: String(version),
						userAgent: navigator.userAgent,
						sourceRows: n,
						results: out
					})
				],
				{ type: 'application/json' }
			);
			const a = document.createElement('a');
			a.href = URL.createObjectURL(blob);
			a.download = 'time-brush-cost.json';
			a.click();
			URL.revokeObjectURL(a.href);
		} catch (error) {
			brushResult = `Brush cost failed: ${String(error?.message ?? error)}`;
		}
	}
</script>

<div class="page">
	<h2>Time precision: ten years, exact at any zoom</h2>
	{#if failed}
		<p>Failed: {failed}</p>
	{:else if !loaded}
		<p>Making {rows.toLocaleString()} rows over {YEARS} years…</p>
	{:else}
		<p class="controls">
			{#each VIEWS as v (v[0])}
				<button class:on={view === v[0]} onclick={() => show(v[0])}>{v[0]}</button>
			{/each}
			<button onclick={save}>Save log</button>
			{#if saved}<span>saved time-precision.json</span>{/if}
			<button onclick={readOrigins}>GPU origins</button>
			<label><input type="checkbox" bind:checked={histogram} /> histogram</label>
			<label
				><input type="checkbox" checked={histogramAlone} onchange={alone} /> histogram alone</label
			>
			<button onclick={brushCost}>Brush cost</button>
			{#if brushResult}<span>{brushResult}</span>{/if}
		</p>
		{#if origins}
			<p class="note">
				{#each origins.scales as o, i (i)}
					<span>{o.name}: query origin {o.queryOrigin} s, GPU origin {o.gpuOrigin} s; </span>
				{/each}
				steps {origins.steps}
			</p>
		{/if}
		<div class="charts" bind:this={chartEl}>
			<div class="chart">
				<ChartContainer xZoomLimit={DEEP} xLabel="ts" yLabel="y (every row)">
					<Grid />
					<AxisLeft />
					<AxisBottom />
					<DotsMark table="tp" x="ts" y="y" r={2} opacity={0.5} tooltip={false} />
					<!-- A constant rule 30 s before the data's end (seconds from t0, which is BASE):
					     in the middle of the plot on "the last minute", whatever its depth. -->
					<RuleMarkX x={SPAN - 30} stroke="#2563eb" strokeWidth={2} />
					<IntervalX />
				</ChartContainer>
			</div>
			{#if histogram}
				<div class="chart">
					<ChartContainer
						xZoomLimit={DEEP}
						xLabel="ts"
						yLabel="rows a bin (on the scatter's scale)"
					>
						<AxisLeft />
						<AxisBottom />
						<RectYMark table="tp" x={bin('ts')} y={count()} inset={0.5} />
					</ChartContainer>
				</div>
			{/if}
			<div class="chart">
				<ChartContainer xZoomLimit={DEEP} xLabel="ts" yLabel="rows a bin, as dots">
					<AxisLeft />
					<AxisBottom />
					<DotsMark table="tp" x={bin('ts')} y={count()} r={3} tooltip={false} />
				</ChartContainer>
			</div>
			{#if histogramAlone}
				<div class="chart">
					<ChartContainer
						xScale={false}
						xZoomLimit={DEEP}
						xLabel="ts"
						yLabel="rows a bin (a time scale of its own)"
					>
						<Grid />
						<AxisLeft />
						<AxisBottom />
						<RectYMark table="tp" x={bin('ts')} y={count()} inset={0.5} />
					</ChartContainer>
				</div>
			{/if}
			<div class="chart">
				<ChartContainer xZoomLimit={DEEP} xLabel="ts" yLabel="y (the wave)">
					<AxisLeft />
					<AxisBottom />
					<LineMark table="tp_wave" x="ts" y="y" strokeWidth={1.5} />
				</ChartContainer>
			</div>
			<div class="chart">
				<ChartContainer xZoomLimit={DEEP} xLabel="ts" yLabel="y (the wave, an area)">
					<AxisLeft />
					<AxisBottom />
					<AreaMarkY table="tp_wave" x="ts" y="y" stroke="#e8590c" strokeWidth={1.5} />
				</ChartContainer>
			</div>
		</div>
	{/if}
</div>

<style>
	.page {
		padding: 20px;
	}
	.controls {
		display: flex;
		gap: 10px;
		align-items: center;
		flex-wrap: wrap;
	}
	button.on {
		font-weight: 700;
	}
	.charts {
		display: grid;
		grid-template-columns: 1fr;
		gap: 16px;
	}
	.chart {
		width: 100%;
		height: 300px;
	}
</style>
