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
	 *
	 * Rapid switches: switches faster than a hand can, for a switch while the
	 * dots still move. Recording every frame throughout, as above: x three
	 * times 80 ms apart; x twice a tick apart (Svelte's effects run between
	 * the two; the first column may not be asked for before the second, so
	 * two switches inside one frame are the unit tests'); y, and 40 ms
	 * later x, overlapping; at rest, x and y in one tick, x to a column read
	 * before and y to one not; 60 ms later x back. Then 1.5 s to land, and a
	 * check that nothing leaked: exactly the current x and y columns held, by
	 * their lifecycle and the driver each, and no submit rejected (`summary`).
	 * Saved as rapid-column-morph-<rows>.json.
	 */
	import { initFjader } from '$lib';
	import { onDestroy, onMount, tick } from 'svelte';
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
	let rapidDone = $state(false);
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

	/** Rapid switches, as [ms to wait before, the change, what it covers]; 0 ms: a tick after the one before. */
	const RAPID = [
		[0, { x: 'normal' }, 'x'],
		[80, { x: 'skewed' }, 'x while moving'],
		[80, { x: 'wide' }, 'x while moving, again'],
		[600, { x: 'small' }, 'x twice a tick apart (1)'],
		[0, { x: 'uniform' }, 'x twice a tick apart (2)'],
		[120, { y: 'wide' }, 'y while x moves'],
		[40, { x: 'normal' }, 'x while y moves'],
		[1200, { x: 'skewed', y: 'uniform' }, 'x and y together, one column read before'],
		[60, { x: 'normal' }, 'x back before it lands']
	];

	async function rapid() {
		const frames = [];
		const steps = [];
		const pointerEvents = document.body.style.pointerEvents;
		document.body.style.pointerEvents = 'none';
		let running = true;
		let step = -1;
		try {
			await sleep(500);
			const t0 = await frame();
			switchStart = performance.now();
			// Every frame, while the steps run beside it.
			const looping = (async () => {
				let t = t0;
				while (running) {
					frames.push(snapshot(t - t0, step));
					t = await frame();
				}
			})();
			for (let i = 0; i < RAPID.length; i++) {
				const [wait, change, what] = RAPID[i];
				if (wait > 0) await sleep(wait);
				// A tick after: the effects of the change before run first.
				else await tick();
				step = i;
				switchIndex = i;
				recording = what;
				steps.push({ index: i, wait, change, what, t: performance.now() - switchStart });
				if (change.x) xCol = change.x;
				if (change.y) yCol = change.y;
			}
			recording = 'landing';
			await sleep(1500);
			running = false;
			await looping;
		} finally {
			document.body.style.pointerEvents = pointerEvents;
			recording = '';
			rapidDone = true;
		}
		// Nothing leaked: the current columns, each held by its lifecycle and the driver.
		const want = new Map();
		for (const c of [xCol, yCol]) want.set(c, (want.get(c) ?? 0) + 2);
		const held = snapshot(0, -1).columns.map((c) => ({ name: c.name, holders: c.holders }));
		const leaks = held.filter((c) => want.get(c.name) !== c.holders);
		for (const [name] of want) {
			if (!held.some((c) => c.name === name)) leaks.push({ name, holders: 0 });
		}
		const summary = {
			x: xCol,
			y: yCol,
			held,
			leaks,
			rejectedSubmits: trace.submits.length
		};
		const blob = new Blob(
			[
				JSON.stringify({
					page: 'column-morph',
					run: 'rapid',
					params: { rows },
					viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
					userAgent: navigator.userAgent,
					steps,
					frames,
					trace,
					summary
				})
			],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = `rapid-column-morph-${rows}.json`;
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
			<button disabled={!!recording || done || rapidDone} onclick={record}>
				Record switches (~7 s)
			</button>
			<button disabled={!!recording || done || rapidDone} onclick={rapid}>
				Rapid switches (~4 s)
			</button>
		</p>
		<!-- One line of fixed height: a label that changes length must not move the chart. -->
		<p class="status">
			{recording
				? `running: ${recording}…`
				: done
					? `done: saved gap-column-morph-${rows}.json (reload to rerun)`
					: rapidDone
						? `done: saved rapid-column-morph-${rows}.json (reload to rerun)`
						: ''}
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
	.status {
		height: 1.5em;
		white-space: nowrap;
		overflow: hidden;
		color: #666;
	}
	.chart-wrapper {
		height: 600px;
		max-width: 900px;
	}
</style>
