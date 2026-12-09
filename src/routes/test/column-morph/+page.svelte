<script>
	/**
	 * A resident scatter whose x and y switch columns of one wide table: the
	 * testbed for morphing a column switch.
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
	 * which column was drawn under which scale. Each frame also holds the
	 * coordinator's view of the chart (its x and y scale ids, and whether each
	 * resolves to a registered scale), and each scale's id. And `trace`: every
	 * submit that used a destroyed buffer, with the bind group that bound it
	 * and the stack that destroyed it (installTrace). Saved as
	 * gap-column-morph-<rows>.json. Don't move the mouse while it runs.
	 */
	import { initFjader } from '$lib';
	import { onDestroy, onMount } from 'svelte';
	import { ChartContainer, AxisLeft, AxisBottom, Grid, DotsMark } from '$lib/components';

	// Before any GPU object is made: the trace must see every bind group.
	const trace = installTrace();
	// The prototypes are the page's to put back: another route would run wrapped.
	onDestroy(() => trace.restore());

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

	/** When the current switch began, and its index (−1 before the first): for the trace's times. */
	let switchStart = 0;
	let switchIndex = -1;

	/**
	 * A destroyed buffer in a submit, traced: WebGPU rejects such a submit
	 * whole ("used in submit while destroyed"), and says only the buffer's
	 * label. Wraps, on this page only: createBindGroup (each group's buffers),
	 * the passes' setBindGroup (the groups set since the last submit),
	 * GPUBuffer.destroy (when, and the stack that destroyed it) and
	 * GPUQueue.submit (checks the groups set since the last one). Stacks are
	 * taken only on a destroy.
	 */
	function installTrace() {
		const restores = [];
		const out = {
			destroyed: [],
			submits: [],
			/** Puts every wrapped method back. Not saved with the log (a function). */
			restore: () => {
				for (const r of restores.splice(0)) r();
			}
		};
		if (typeof GPUDevice === 'undefined') return out;
		const wrap = (proto, name, make) => {
			const original = proto[name];
			proto[name] = make(original);
			restores.push(() => (proto[name] = original));
		};
		const buffersOf = new WeakMap();
		const destroyedBy = new WeakMap();
		let used = [];
		const since = () => Math.round((performance.now() - switchStart) * 10) / 10;
		const stack = () =>
			(new Error().stack ?? '')
				.split('\n')
				.slice(2, 12)
				.map((l) => l.trim())
				.join(' | ');
		wrap(
			GPUDevice.prototype,
			'createBindGroup',
			(createBindGroup) =>
				function (descriptor) {
					const group = createBindGroup.call(this, descriptor);
					const buffers = [];
					for (const e of descriptor.entries)
						if (e.resource?.buffer) buffers.push(e.resource.buffer);
					buffersOf.set(group, buffers);
					return group;
				}
		);
		for (const Pass of [GPUComputePassEncoder, GPURenderPassEncoder]) {
			wrap(
				Pass.prototype,
				'setBindGroup',
				(setBindGroup) =>
					function (index, group, ...rest) {
						if (group) used.push(group);
						return setBindGroup.call(this, index, group, ...rest);
					}
			);
		}
		wrap(
			GPUBuffer.prototype,
			'destroy',
			(destroy) =>
				function () {
					const record = { label: this.label, t: since(), switch: switchIndex, stack: stack() };
					destroyedBy.set(this, record);
					if (/table-column|compact/.test(this.label)) out.destroyed.push(record);
					return destroy.call(this);
				}
		);
		wrap(
			GPUQueue.prototype,
			'submit',
			(submit) =>
				function (buffers) {
					for (const group of used) {
						for (const buffer of buffersOf.get(group) ?? []) {
							const by = destroyedBy.get(buffer);
							if (by && out.submits.length < 40) {
								out.submits.push({
									t: since(),
									switch: switchIndex,
									group: group.label,
									buffer: buffer.label,
									destroyedAt: by.t,
									destroyedBy: by.stack
								});
							}
						}
					}
					used = [];
					return submit.call(this, buffers);
				}
		);
		return out;
	}

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = () => new Promise((r) => requestAnimationFrame((t) => r(t)));

	/** For writeScaleParams to write into: only whether it can is read. */
	const scratch = new Float32Array(4);

	/** One frame's state: the scales in use, the table's held columns, the charts' scale ids. */
	function snapshot(t, switchIndex) {
		const scales = [];
		for (const [scale, charts] of scaleRegistry.scaleUsage) {
			if (scale.scaleType === 'band' || !scale.domain?.current) continue;
			scales.push({
				id: scale.id,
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
		// The GPU side's view: each chart's scale ids, and whether they resolve
		// to a registered scale (a chart whose ids do not is not drawn).
		const charts = gpuCoordinator.debugChartScales().map((c) => ({
			xScaleId: c.xScaleId,
			yScaleId: c.yScaleId,
			xResolves: !!c.xScaleId && gpuCoordinator.writeScaleParams(c.xScaleId, scratch, 0),
			yResolves: !!c.yScaleId && gpuCoordinator.writeScaleParams(c.yScaleId, scratch, 0)
		}));
		return { t, switch: switchIndex, x: xCol, y: yCol, scales, columns, charts };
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
				switchStart = performance.now();
				switchIndex = i;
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
					frames,
					trace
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
