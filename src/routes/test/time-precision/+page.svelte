<script>
	/**
	 * What a time axis resolves, far from its origin. A time channel reaches
	 * the GPU as one f32, seconds from the scale's origin t0 (the earliest
	 * row's whole second): `CAST((epoch(ts) - t0) AS REAL)`. An f32 has 24
	 * bits, so ten years from t0 its step is 32 s.
	 *
	 * The table spans ten years. Rows at random over all of it, and a smooth
	 * wave sampled densely in four places: every 0.1 s for an hour one month in
	 * and one year in, every second for the last hour, every 10 ms for the last
	 * minute. The scatter draws every row, the line the wave.
	 *
	 * The buttons set the view; the table below says, from the database, what
	 * the view's rows are sent as: how many distinct x values, the step between
	 * them in seconds and in device px of this plot. Save log writes every
	 * view's numbers to time-precision.json.
	 *
	 *   ?rows=N   the rows at random (default 200000)
	 */
	import { initFjader } from '$lib';
	import { ChartContainer, AxisLeft, AxisBottom, DotsMark, LineMark } from '$lib/components';
	import { onMount } from 'svelte';

	const { queryEngine, scaleRegistry } = initFjader();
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
	let measured = $state([]);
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
				UNION ALL SELECT make_timestamp(${b} + (CAST(${SPAN} AS BIGINT) - 3600 + i) * 1000000), ${wave('i / 60.0')} FROM range(3600) r(i)
				UNION ALL SELECT make_timestamp(${b} + CAST(${SPAN} AS BIGINT) * 1000000 - 60000000 + i * 10000), ${wave('i / 100.0')} FROM range(6000) r(i)
			`);
			// The wave alone, in time order, for the line.
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE tp_wave AS
				SELECT ts, y FROM tp
				WHERE (epoch(ts) - epoch(TIMESTAMP '${BASE}') BETWEEN ${MONTH} AND ${MONTH + 3600})
					OR (epoch(ts) - epoch(TIMESTAMP '${BASE}') BETWEEN ${YEAR} AND ${YEAR + 3600})
					OR (epoch(ts) - epoch(TIMESTAMP '${BASE}') >= ${SPAN - 3600})
				ORDER BY ts
			`);
			loaded = true;
		} catch (error) {
			failed = String(error?.message ?? error);
		}
	});

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

	/** The page's time scales (the two charts share one, by table column or not). */
	function timeScales() {
		const out = [];
		for (const [scale] of scaleRegistry.scaleUsage) {
			if (scale.scaleType === 'time' && scale.t0) out.push(scale);
		}
		return out;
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

	/**
	 * A view's rows as the database sends them: the mark's own select
	 * (MarkLifecycleV2: `CAST((epoch(col) - t0) AS REAL)`), t0 the scale's.
	 */
	async function measure(v) {
		const scale = timeScales()[0];
		if (!scale) return null;
		const t0 = scale.originSeconds;
		const shift = Date.parse(`${BASE}T00:00:00Z`) / 1000 - t0;
		const sent = `CAST((epoch(ts) - ${t0}) AS REAL)`;
		const exact = `(epoch(ts) - ${t0})`;
		const where = `${exact} >= ${v[1] + shift} AND ${exact} <= ${v[1] + shift + v[2]}`;
		const a = (
			await queryEngine.query(
				`SELECT count(*)::DOUBLE AS n, count(DISTINCT ${sent})::DOUBLE AS d,
					max(abs(${sent}::DOUBLE - ${exact})) AS err FROM tp WHERE ${where}`
			)
		).toArray()[0];
		const s = (
			await queryEngine.query(
				`WITH o AS (SELECT DISTINCT ${sent} AS o FROM tp WHERE ${where}),
					g AS (SELECT o - lag(o) OVER (ORDER BY o) AS d FROM o)
				SELECT min(d)::DOUBLE AS step FROM g WHERE d > 0`
			)
		).toArray()[0];
		const w = plotWidth();
		const step = s?.step == null ? null : Number(s.step);
		return {
			view: v[0],
			seconds: v[2],
			rows: Number(a.n),
			distinctX: Number(a.d),
			stepSeconds: step,
			stepPx: step == null ? null : (step / v[2]) * w,
			maxErrorSeconds: Number(a.err),
			maxErrorPx: (Number(a.err) / v[2]) * w
		};
	}

	async function measureAll() {
		const out = [];
		for (const v of VIEWS) out.push(await measure(v));
		measured = out.filter(Boolean);
	}

	async function save() {
		await measureAll();
		const scale = timeScales()[0];
		const blob = new Blob(
			[
				JSON.stringify({
					page: 'time-precision',
					rows,
					years: YEARS,
					t0: scale?.t0?.toISOString() ?? null,
					plotWidthPx: plotWidth(),
					viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
					userAgent: navigator.userAgent,
					views: measured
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

	async function go(name) {
		show(name);
		await sleep(900);
		await measureAll();
	}

	const fmt = (v, digits = 2) => (v == null ? '' : Number(v).toFixed(digits));
</script>

<div class="page">
	<h2>Time precision: ten years, one f32 a value</h2>
	{#if failed}
		<p>Failed: {failed}</p>
	{:else if !loaded}
		<p>Making {rows.toLocaleString()} rows over {YEARS} years…</p>
	{:else}
		<p class="controls">
			{#each VIEWS as v (v[0])}
				<button class:on={view === v[0]} onclick={() => go(v[0])}>{v[0]}</button>
			{/each}
			<button onclick={save}>Save log</button>
			{#if saved}<span>saved time-precision.json</span>{/if}
		</p>
		<div class="charts" bind:this={chartEl}>
			<div class="chart">
				<ChartContainer xLabel="ts" yLabel="y (every row)">
					<AxisLeft />
					<AxisBottom />
					<DotsMark table="tp" x="ts" y="y" r={2} opacity={0.5} tooltip={false} />
				</ChartContainer>
			</div>
			<div class="chart">
				<ChartContainer xLabel="ts" yLabel="y (the wave)">
					<AxisLeft />
					<AxisBottom />
					<LineMark table="tp_wave" x="ts" y="y" strokeWidth={1.5} />
				</ChartContainer>
			</div>
		</div>
		{#if measured.length}
			<table>
				<thead>
					<tr>
						<th>view</th><th>rows</th><th>distinct x sent</th><th>step, s</th><th>step, px</th>
						<th>largest error, s</th><th>largest error, px</th>
					</tr>
				</thead>
				<tbody>
					{#each measured as m (m.view)}
						<tr class:on={m.view === view}>
							<td>{m.view}</td><td>{m.rows}</td><td>{m.distinctX}</td>
							<td>{fmt(m.stepSeconds, 4)}</td><td>{fmt(m.stepPx)}</td>
							<td>{fmt(m.maxErrorSeconds, 3)}</td><td>{fmt(m.maxErrorPx)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		{/if}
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
	table {
		margin-top: 16px;
		border-collapse: collapse;
		font-variant-numeric: tabular-nums;
	}
	th,
	td {
		padding: 3px 12px;
		text-align: right;
	}
	th:first-child,
	td:first-child {
		text-align: left;
	}
	tr.on td {
		font-weight: 700;
	}
</style>
