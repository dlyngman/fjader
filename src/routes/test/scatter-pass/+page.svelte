<script>
	/**
	 * What one scatter's render pass costs on the GPU, and what it scales with.
	 *
	 * One chart, one dots mark over a table's resident rows, redrawn every
	 * frame for a while under each configuration; the GPU time of ITS render
	 * pass is taken from timestamp queries (the dashboard's frame probe). No
	 * other chart draws, so nothing else competes for the GPU.
	 *
	 * Swept in one page load:
	 *   rows        25k, 100k, 400k, 1.6M
	 *   placement   uniform over the plot, or clustered (most rows within a
	 *               few pixels of three points, as a delay near 0 is)
	 *   radius      1, 2, 4 px
	 *   shown       every row, or a tenth of them through a mask (radius 2):
	 *               the rest are vertices that draw nothing
	 *
	 * Per page load (it is the device's, or the layout's):
	 *   ?msaa=1     no multisampling (default 4, as the library draws)
	 *   ?w=420&h=300  the plot's size in CSS pixels
	 *   ?frames=90  frames drawn a configuration
	 *
	 * Runs at load and saves scatter-pass-msaa<N>.json. Hands off the mouse.
	 */
	import { onDestroy, onMount, tick } from 'svelte';
	import { page } from '$app/state';
	import { column, isBetween } from '@uwdata/mosaic-sql';
	import { setScaleRegistry } from '$lib/scales';
	import { setGPUCoordinator } from '$lib/gpu';
	import { setQueryContext, initDuckDB } from '$lib/query-engine';
	import { ChartContainer, Frame, AxisLeft, AxisBottom, DotsMark } from '$lib/components';
	import { FrameProbe } from '../dashboard-30/frame-probe';

	const params = page.url.searchParams;
	const MSAA = params.get('msaa') === '1' ? 1 : 4;
	const W = Number(params.get('w') ?? 420);
	const H = Number(params.get('h') ?? 300);
	const FRAMES = Number(params.get('frames') ?? 90);

	// As initFjader, with the sample count this page is here to vary.
	const { queryEngine, filterGroups } = setQueryContext(initDuckDB({}), undefined);
	const scaleRegistry = setScaleRegistry();
	const gpuCoordinator = setGPUCoordinator({ msaaSampleCount: MSAA });
	gpuCoordinator.setScaleRegistry(scaleRegistry);
	gpuCoordinator.setFilterGroups(filterGroups);
	scaleRegistry.setGPUCoordinator(gpuCoordinator);
	onDestroy(() =>
		queueMicrotask(() => {
			gpuCoordinator.destroy();
			queryEngine.destroy().catch(() => {});
		})
	);

	const ROWS = [25_000, 100_000, 400_000, 1_600_000];
	const PLACEMENTS = ['uniform', 'clustered'];
	const RADII = [1, 2, 4];
	const tableOf = (rows, placement) => `sp_${placement}_${rows}`;
	const CONFIGS = [];
	for (const rows of ROWS) {
		for (const placement of PLACEMENTS) {
			for (const r of RADII) CONFIGS.push({ rows, placement, r, shown: 1 });
			CONFIGS.push({ rows, placement, r: 2, shown: 0.1 });
		}
	}

	let current = $state(null);
	let results = $state([]);
	let status = $state('Loading…');
	let chartEl = $state(null);
	/** @type {FrameProbe | null} */
	let probe = null;
	onDestroy(() => probe?.destroy());

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
	const q = (sorted, p) =>
		sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null;

	/** A tenth of a table's rows as a range on x: its 45th to 55th percentile. */
	const tenth = new Map();

	async function run() {
		const group = filterGroups.get('sp');
		const out = [];
		for (let i = 0; i < CONFIGS.length; i++) {
			const config = CONFIGS[i];
			const table = tableOf(config.rows, config.placement);
			const name = `${config.rows}/${config.placement}/r${config.r}/${config.shown}`;
			status = `${i + 1} of ${CONFIGS.length}: ${name}`;
			// A chart of its own: its columns are read, then let go of with it.
			current = null;
			await tick();
			current = { ...config, table, key: name };
			await tick();
			// Until its two columns are on the GPU and it has drawn.
			for (let waited = 0; waited < 400; waited++) {
				await frame();
				const canvas = chartEl?.querySelector('canvas[data-chart-id]');
				if (canvas && gpuCoordinator.tableColumns.stats().columns >= 2 && waited > 20) break;
			}
			await sleep(500);
			if (config.shown < 1) {
				const bounds = tenth.get(table);
				group.upsertManual('tenth', isBetween(column('x'), bounds), bounds, {
					kind: 'range',
					column: 'x',
					values: bounds
				});
				await sleep(400);
			}
			const chartId = chartEl.querySelector('canvas[data-chart-id]').dataset.chartId;
			probe.setPhase(name);
			for (let f = 0; f < FRAMES; f++) {
				await frame();
				gpuCoordinator.invalidateChart(chartId);
			}
			await frame();
			probe.setPhase('between');
			const masks = gpuCoordinator.tableMasks.stats().masks;
			if (config.shown < 1) group.removeManual('tenth');
			out.push({ ...config, name, chartId, masks });
			await sleep(150);
		}
		// The GPU's timings resolve a few frames after their submit.
		await sleep(600);
		probe.stop();
		const log = probe.toJSON();
		const phaseOf = (n) => log.phases.indexOf(n);
		for (const config of out) {
			const at = phaseOf(config.name);
			const pass = [];
			let submits = 0;
			if (log.submits) {
				for (let s = 0; s < log.submits.at.length; s++) {
					if (log.submits.phase[s] !== at) continue;
					submits++;
					const timing = log.submits.timings[s];
					if (!timing) continue;
					const k = timing.labels.indexOf(config.chartId);
					if (k !== -1) pass.push(timing.each[k]);
				}
			}
			pass.sort((a, b) => a - b);
			const dts = [];
			for (let f = 1; f < log.frames.ts.length; f++) {
				if (log.frames.phase[f] === at && log.frames.phase[f - 1] === at) {
					dts.push(log.frames.ts[f] - log.frames.ts[f - 1]);
				}
			}
			dts.sort((a, b) => a - b);
			config.passMsP50 = q(pass, 0.5);
			config.passMsP95 = q(pass, 0.95);
			config.passMsMin = pass[0] ?? null;
			config.timed = pass.length;
			config.submits = submits;
			config.frameMsP50 = q(dts, 0.5);
			config.frameMsP95 = q(dts, 0.95);
		}
		results = out;
		const blob = new Blob(
			[
				JSON.stringify(
					{
						msaa: MSAA,
						plot: { w: W, h: H },
						frames: FRAMES,
						viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
						userAgent: navigator.userAgent,
						passesTimed: probe.passesTimed,
						configs: out
					},
					null,
					2
				)
			],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = `scatter-pass-msaa${MSAA}.json`;
		a.click();
		URL.revokeObjectURL(a.href);
		status = `Done: scatter-pass-msaa${MSAA}.json saved.`;
	}

	onMount(async () => {
		try {
			for (const rows of ROWS) {
				// Uniform over the unit square.
				await queryEngine.exec(
					`CREATE OR REPLACE TABLE ${tableOf(rows, 'uniform')} AS ` +
						`SELECT random()::REAL AS x, random()::REAL AS y FROM range(${rows})`
				);
				// Nine rows in ten within a few hundredths of one of three points
				// (Box-Muller), the rest uniform so the axes span the same square.
				await queryEngine.exec(
					`CREATE OR REPLACE TABLE ${tableOf(rows, 'clustered')} AS SELECT ` +
						`CASE WHEN u < 0.1 THEN a ELSE least(1, greatest(0, 0.25 + 0.25 * (i % 3) + 0.02 * g * cos(t))) END::REAL AS x, ` +
						`CASE WHEN u < 0.1 THEN b ELSE least(1, greatest(0, 0.5 + 0.02 * g * sin(t))) END::REAL AS y ` +
						`FROM (SELECT i, random() AS u, random() AS a, random() AS b, ` +
						`sqrt(-2 * ln(greatest(random(), 1e-9))) AS g, 2 * pi() * random() AS t FROM range(${rows}) r(i))`
				);
				for (const placement of PLACEMENTS) {
					const table = tableOf(rows, placement);
					const result = await queryEngine.query(
						`SELECT quantile_cont(x, 0.45)::DOUBLE AS lo, quantile_cont(x, 0.55)::DOUBLE AS hi FROM ${table}`
					);
					const row = result.get(0);
					tenth.set(table, [Number(row.lo), Number(row.hi)]);
				}
			}
			if (!(await gpuCoordinator.ready)) throw new Error('no WebGPU device');
			probe = new FrameProbe({ mutationRoot: null, device: gpuCoordinator.device });
			if (!probe.passesTimed) throw new Error('this device has no timestamp queries');
			probe.start();
			probe.setPhase('between');
			await run();
		} catch (error) {
			console.error(error);
			status = `Failed: ${error.message}`;
		}
	});

	const fmt = (v) => (v == null ? '–' : v.toFixed(2));
</script>

<div class="page">
	<h1>A scatter's render pass</h1>
	<p>MSAA {MSAA}×, plot {W}×{H} px. {status}</p>
	<div class="plot" style:width={`${W}px`} style:height={`${H}px`} bind:this={chartEl}>
		{#if current}
			{#key current.key}
				<ChartContainer xLabel="x" yLabel="y">
					<Frame />
					<AxisLeft />
					<AxisBottom />
					<DotsMark
						table={current.table}
						x="x"
						y="y"
						r={current.r}
						opacity={0.25}
						tooltip={false}
						selection="sp"
					/>
				</ChartContainer>
			{/key}
		{/if}
	</div>
	<table>
		<thead>
			<tr>
				<th>rows</th><th>placement</th><th>r</th><th>shown</th><th>pass p50 ms</th>
				<th>pass p95 ms</th><th>timed</th><th>frame p50 ms</th>
			</tr>
		</thead>
		<tbody>
			{#each results as row (row.name)}
				<tr>
					<td>{row.rows}</td>
					<td>{row.placement}</td>
					<td>{row.r}</td>
					<td>{row.shown}</td>
					<td>{fmt(row.passMsP50)}</td>
					<td>{fmt(row.passMsP95)}</td>
					<td>{row.timed}</td>
					<td>{fmt(row.frameMsP50)}</td>
				</tr>
			{/each}
		</tbody>
	</table>
</div>

<style>
	.page {
		padding: 16px;
		font-family: system-ui, sans-serif;
	}
	.plot {
		margin: 12px 0;
	}
	td,
	th {
		padding: 2px 12px;
		text-align: right;
	}
</style>
