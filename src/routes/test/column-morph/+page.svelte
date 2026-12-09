<script>
	/**
	 * A resident scatter whose x and y switch columns of one wide table: the
	 * testbed for morphing a column switch (proposal_keyed_morphing.md §12).
	 *
	 * The table `wide` is made by range() and hash() in DuckDB: the same rows on
	 * every load, no file. Its columns are REALs of different extents, so a
	 * switch moves the axis as well as the dots.
	 *
	 *   ?rows=N   rows (default 200000)
	 *
	 * Record switches: what is on screen between a column switch and the new
	 * column's commit, frame by frame. The page switches x (uniform → normal →
	 * skewed → uniform), then y (normal → wide), waiting 1.5 s after each, and
	 * records on every frame: the continuous scales in use (name, the domain
	 * drawn and its target) and every held column of the table (its holders,
	 * whether its rows are on the GPU, its version). A dots mark keeps its last
	 * committed columns bound until every new one is on the GPU, and a column
	 * draws only while its buffer is there: so the frames after a switch say
	 * which column was drawn under which scale. Saved as
	 * gap-column-morph-<rows>.json. Don't move the mouse while it runs.
	 */
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import { ChartContainer, AxisLeft, AxisBottom, Grid, DotsMark } from '$lib/components';

	const { queryEngine, gpuCoordinator, scaleRegistry } = initFjader();

	const search = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
	const rows = Math.max(1, Math.round(Number(search?.get('rows') ?? 200_000)) || 200_000);

	/** The table's columns: names that no other column's name contains. */
	const COLUMNS = ['uniform', 'normal', 'skewed', 'wide', 'small'];

	let loaded = $state(false);
	let xCol = $state('uniform');
	let yCol = $state('normal');
	let recording = $state('');
	let done = $state(false);

	onMount(async () => {
		// hash() gives 64 bits; modulo a million, divided down: a value in [0, 1).
		const u = (k) => `((hash(i * 7 + ${k}) % 1000000) / 1000000.0)`;
		await queryEngine.exec(`
			CREATE TABLE wide AS
			SELECT
				CAST(${u(1)} AS REAL) AS uniform,
				CAST(50 + 10 * (${u(2)} + ${u(3)} + ${u(4)} - 1.5) AS REAL) AS normal,
				CAST(pow(${u(5)}, 3) * 200 AS REAL) AS skewed,
				CAST(${u(6)} * 10000 - 5000 AS REAL) AS wide,
				CAST(${u(7)} * 0.01 AS REAL) AS small
			FROM range(0, ${rows}) r(i)
		`);
		loaded = true;
	});

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = () => new Promise((r) => requestAnimationFrame((t) => r(t)));

	/** One frame's state: the scales in use and the table's held columns. */
	function snapshot(t, switchIndex) {
		const scales = [];
		for (const [scale, charts] of scaleRegistry.scaleUsage) {
			if (scale.scaleType === 'band' || !scale.domain?.current) continue;
			scales.push({
				name: scale.name,
				charts: charts.size,
				current: Array.from(scale.domain.current),
				target: Array.from(scale.domain.target)
			});
		}
		const columns = [];
		for (const column of gpuCoordinator.tableColumns.held()) {
			if (column.key.table !== 'wide') continue;
			const name = COLUMNS.find((c) => column.key.expr.includes(`"${c}"`)) ?? column.key.expr;
			columns.push({
				name,
				holders: column.holders,
				onGpu: !!column.buffer,
				version: column.version,
				length: column.length
			});
		}
		return { t, switch: switchIndex, x: xCol, y: yCol, scales, columns };
	}

	async function record() {
		const frames = [];
		const switches = [];
		const steps = [
			['x', 'normal'],
			['x', 'skewed'],
			['x', 'uniform'],
			['y', 'wide']
		];
		// The real pointer out of it: a hover would redraw the chart.
		const pointerEvents = document.body.style.pointerEvents;
		document.body.style.pointerEvents = 'none';
		try {
			await sleep(500);
			for (let i = 0; i < steps.length; i++) {
				const [axis, column] = steps[i];
				recording = `${axis} → ${column}`;
				const t0 = await frame();
				switches.push({ index: i, axis, column, t: t0 });
				if (axis === 'x') xCol = column;
				else yCol = column;
				const end = t0 + 1500;
				let t = t0;
				while (t < end) {
					frames.push(snapshot(t - t0, i));
					t = await frame();
				}
			}
		} finally {
			document.body.style.pointerEvents = pointerEvents;
			recording = '';
			done = true;
		}
		const blob = new Blob(
			[
				JSON.stringify({
					page: 'column-morph',
					params: { rows },
					viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
					userAgent: navigator.userAgent,
					switches,
					frames
				})
			],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = `gap-column-morph-${rows}.json`;
		a.click();
		URL.revokeObjectURL(a.href);
	}
</script>

<div class="page">
	<h2>Column switch on a resident scatter</h2>
	<p>
		{rows.toLocaleString()} rows of <code>wide</code>. Switch x or y: today the dots snap.
	</p>
	{#if !loaded}
		<p>Making the table…</p>
	{:else}
		<p class="controls">
			<label>
				x
				<select value={xCol} onchange={(e) => (xCol = e.currentTarget.value)}>
					{#each COLUMNS as c (c)}<option value={c}>{c}</option>{/each}
				</select>
			</label>
			<label>
				y
				<select value={yCol} onchange={(e) => (yCol = e.currentTarget.value)}>
					{#each COLUMNS as c (c)}<option value={c}>{c}</option>{/each}
				</select>
			</label>
			<button disabled={!!recording || done} onclick={record}>
				{recording
					? `recording ${recording}…`
					: done
						? `done: saved gap-column-morph-${rows}.json (reload to rerun)`
						: 'Record switches (~7 s)'}
			</button>
		</p>
		<div class="chart-wrapper">
			<ChartContainer xLabel={xCol} yLabel={yCol}>
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<DotsMark table="wide" x={xCol} y={yCol} r={1.5} opacity={0.3} tooltip={false} />
			</ChartContainer>
		</div>
	{/if}
</div>

<style>
	.page {
		padding: 20px;
	}
	.controls {
		display: flex;
		gap: 16px;
		align-items: center;
	}
	.chart-wrapper {
		height: 600px;
		max-width: 900px;
	}
</style>
