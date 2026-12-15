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
	 * Record scale toggles: the same record for a change of scale type on
	 * the same columns, as the command palette's x scale and y scale make it
	 * (and the x type / y type selects here): x and y on `normal` (positive,
	 * so log draws every row), then x to log, symlog, linear, then y to log
	 * and back, 1.5 s apart. Each frame's scales carry their type; a column
	 * whose holders drop to none or whose version moves was read again, and
	 * `trace.destroyed` says when an old column's buffer went. Saved as
	 * types-column-morph-<rows>.json.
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
	 *
	 * Time switches: what a column switch costs, at 500k, 1M and 2M rows in
	 * one load. Per tier a table of its own (wide_500k, …; the one before is
	 * dropped once the next has drawn), a fresh chart, then six switches 1.5 s
	 * apart (x, x, y, x, y, then x and y together), timed by the dashboard's
	 * frame probe: per frame the interval and main-thread work, per submit
	 * each pass's GPU time by label (`morph`, `placement`, the chart's render
	 * pass). Each switch is a phase of its own (`<tier>/<n>`), and its record
	 * says when the switched columns were first on the GPU. The trace is
	 * taken off first (its wrappers would be timed too; `traced` in the log
	 * says whether it was ever on). Saved as switch-timing-column-morph.json;
	 * scripts/measure/column_morph.py reads it. Needs timestamp queries.
	 *
	 *
	 * Record by hand: 10 s of your own panning and zooming, timed, with what
	 * the pan image decided each frame (hand-pan-column-morph.json).
	 *
	 *   ?trace=0  no destroyed-buffer trace at all (Record and Rapid then
	 *             report no rejected submits: they are not looked for)
	 *   ?cullK=N&cullCell=C  rows a cell keeps and its side in CSS px, in place
	 *             of the dots' rules (GPUCoordinator.cullK, .cullCell): what
	 *             culling harder would save. In the log and its file name.
	 *   ?ladder=F  a culled cell is F to 2F times the rule's (cullLadder; the
	 *             library's CULL_LADDER when left out). In the log and its
	 *             file name.
	 *
	 * After each tier's switches, Time switches pans the plot (a drag back
	 * and forth over 2 s) and zooms it (8 wheel steps in, 8 out), phases
	 * `<tier>/pan` and `<tier>/zoom`: what a culled scatter's frame costs
	 * while it moves under the pointer, and what it uploads.
	 *
	 *   ?cull=0   every row drawn from the start, as the Cull button's
	 *             "every row": the reference for how a culled view looks.
	 *
	 *   ?color=1  dots coloured by `cat`, six categories at random over the
	 *             rows: a change in which rows a cell keeps shows as colour.
	 *
	 *   ?capture=1  adds "Image vs live": the chart at rest, panned by whole
	 *             and by half pixels, and zoomed, read back as the live draw
	 *             (twice) and as its pan image (GPUCoordinator.panImageAtRest),
	 *             saved as captures-panimage-live.json, -live-again.json and
	 *             -image.json
	 *             for scripts/measure/captures.py. What the image decided in
	 *             each state is in the image file (`decisions`).
	 *
	 *   ?x=COL&y=COL  the columns at load (`ts`, a timestamp over a year, is
	 *             one). ?xtype=T&ytype=T  a scale type for an axis (log,
	 *             symlog, time): for the pan image on axes that are not
	 *             linear.
	 *
	 * Cull: on / every row. Remounts the chart with culling (the default for
	 * this many rows) or with every row drawn (`GPUCoordinator.cullFrom`), for
	 * judging by eye whether re-culling moving dots shimmers.
	 */
	import { initFjader } from '$lib';
	import { captureCases, saveCaptures } from '../capture-net.js';
	import { onDestroy, onMount, tick } from 'svelte';
	import { ChartContainer, AxisLeft, AxisBottom, DotsMark } from '$lib/components';
	import { FrameProbe } from '../dashboard-30/frame-probe';

	const search = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;

	// Before any GPU object is made: the trace must see every bind group.
	const trace = installTrace(search?.get('trace') !== '0');
	// The prototypes are the page's to put back: another route would run wrapped.
	onDestroy(() => trace.restore());

	const { queryEngine, gpuCoordinator, scaleRegistry } = initFjader();

	const rows = Math.max(1, Math.round(Number(search?.get('rows') ?? 200_000)) || 200_000);

	/** The table's columns: names that no other column's name contains. */
	const COLUMNS = ['uniform', 'normal', 'skewed', 'wide', 'small'];

	let loaded = $state(false);
	let xCol = $state(search?.get('x') || 'uniform');
	let yCol = $state(search?.get('y') || 'normal');
	const X_TYPE = search?.get('xtype') || null;
	const Y_TYPE = search?.get('ytype') || null;
	/** The scale types asked for now (null: inferred), as the command palette sets them. */
	let xType = $state(X_TYPE);
	let yType = $state(Y_TYPE);
	const TYPES = ['linear', 'log', 'symlog'];
	// Read back before any chart mounts (a canvas reads it when it configures its context).
	const CAPTURE = search?.get('capture') === '1';
	if (CAPTURE) gpuCoordinator.readbackEnabled = true;
	let recording = $state('');
	let rapidDone = $state(false);
	/** The file the last record saved, or empty. */
	let done = $state('');
	/** The table the chart reads: `wide`, or a tier's of Time switches. */
	let table = $state('wide');
	let tableRows = $state(rows);
	let chartEl = $state(null);
	/** Whether the chart culls (cullFrom as the library sets it) or draws every row. */
	const CULL_FROM = gpuCoordinator.cullFrom;
	// ?cull=0: every row drawn from the start (the reference a culled look is compared with).
	const CULL_AT_LOAD = search?.get('cull') !== '0';
	let culled = $state(CULL_AT_LOAD);
	if (!CULL_AT_LOAD) gpuCoordinator.cullFrom = Infinity;
	// Fixed before any mark sets up: the lifecycle reads them then.
	const knob = (name) => {
		const v = search?.get(name);
		return v === null || v === undefined || v === '' ? null : Number(v);
	};
	gpuCoordinator.cullK = knob('cullK');
	gpuCoordinator.cullCell = knob('cullCell');
	gpuCoordinator.cullLadder = knob('ladder');
	const COLOR = search?.get('color') === '1';
	// What the run was: the knobs fixed at load, and the Cull toggle as it is.
	const timingFile = $derived(
		`switch-timing-column-morph${COLOR ? '-color' : ''}${culled ? '' : '-nocull'}${
			gpuCoordinator.cullK === null ? '' : `-k${gpuCoordinator.cullK}`
		}${gpuCoordinator.cullCell === null ? '' : `-cell${gpuCoordinator.cullCell}`}${
			gpuCoordinator.cullLadder === null ? '' : `-ladder${gpuCoordinator.cullLadder}`
		}.json`
	);
	let timing = $state('');
	let timingDone = $state(false);
	let capturesDone = $state(false);
	let timingFailed = $state('');
	const busy = $derived(!!recording || !!timing || done || rapidDone || timingDone || capturesDone);

	/** The cull read once, as the lifecycle sets up: the chart is remounted to change it. */
	function setCulled(on) {
		gpuCoordinator.cullFrom = on ? CULL_FROM : Infinity;
		culled = on;
	}

	/**
	 * A wide table of `n` rows: the same rows on every load, no file. hash()
	 * gives 64 bits; modulo a million, divided down: a value in [0, 1).
	 */
	async function makeTable(name, n) {
		const u = (k) => `((hash(i * 7 + ${k}) % 1000000) / 1000000.0)`;
		await queryEngine.exec(`
			CREATE OR REPLACE TABLE ${name} AS
			SELECT
				CAST(${u(1)} AS REAL) AS uniform,
				CAST(50 + 10 * (${u(2)} + ${u(3)} + ${u(4)} - 1.5) AS REAL) AS normal,
				CAST(pow(${u(5)}, 3) * 200 AS REAL) AS skewed,
				CAST(${u(6)} * 10000 - 5000 AS REAL) AS wide,
				CAST(${u(7)} * 0.01 AS REAL) AS small,
				TIMESTAMP '2024-01-01' + INTERVAL 1 SECOND * CAST(${u(9)} * 31536000 AS BIGINT) AS ts,
				'c' || CAST(hash(i * 7 + 8) % 6 AS VARCHAR) AS cat
			FROM range(0, ${n}) r(i)
		`);
	}

	onMount(async () => {
		await makeTable('wide', rows);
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
	function installTrace(on) {
		const restores = [];
		const out = {
			destroyed: [],
			submits: [],
			/** Whether the wrappers are in place now. */
			active: false,
			/** Puts every wrapped method back. Not saved with the log (a function). */
			restore: () => {
				for (const r of restores.splice(0)) r();
				out.active = false;
			}
		};
		if (!on || typeof GPUDevice === 'undefined') return out;
		out.active = true;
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
				type: scale.scaleType,
				charts: charts.size,
				current: Array.from(scale.domain.current),
				target: Array.from(scale.domain.target)
			});
		}
		const columns = [];
		for (const column of gpuCoordinator.tableColumns.held()) {
			if (column.key.table !== table) continue;
			const name =
				[...COLUMNS, 'cat'].find((c) => column.key.expr.includes(`"${c}"`)) ?? column.key.expr;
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
		// Whether each chart waits for a layer rebuilt for new scale types, and each
		// layer's types: compiled, compiling, wanted (GPUCoordinator.debugCharts).
		const waits = gpuCoordinator.debugCharts().map((c) => ({
			chartId: c.chartId,
			waitsForPipelines: c.waitsForPipelines,
			lastRenderFrame: c.lastRenderFrame,
			frame: c.frame,
			needsPlanRebuild: c.needsPlanRebuild,
			registeredLayers: c.registeredLayers,
			layers: c.layers.map((l) => ({
				markType: l.markType,
				stale: l.stale,
				scaleTypes: l.scaleTypes
			}))
		}));
		return {
			t,
			switch: switchIndex,
			x: xCol,
			y: yCol,
			xType,
			yType,
			scales,
			columns,
			charts,
			waits
		};
	}

	/** Record switches: columns, from x uniform and y normal. */
	const record = () =>
		recordSteps(
			[{ x: 'normal' }, { x: 'skewed' }, { x: 'uniform' }, { y: 'wide' }],
			`gap-column-morph-${rows}.json`
		);

	/** Record scale toggles: scale types on the same columns, both on `normal`. */
	async function recordTypes() {
		xCol = 'normal';
		yCol = 'normal';
		xType = 'linear';
		yType = 'linear';
		// The columns read and drawn before the first toggle.
		await sleep(1500);
		await recordSteps(
			[
				{ xType: 'log' },
				{ xType: 'symlog' },
				{ xType: 'linear' },
				{ yType: 'log' },
				{ yType: 'linear' }
			],
			`types-column-morph-${rows}.json`
		);
	}

	/**
	 * Each step (`x`, `y`: a column; `xType`, `yType`: a scale type) 1.5 s
	 * apart, every frame snapshotted; saved as `file`.
	 */
	async function recordSteps(steps, file) {
		const frames = [];
		const switches = [];
		// The real pointer out of it: a hover would redraw the chart.
		const pointerEvents = document.body.style.pointerEvents;
		document.body.style.pointerEvents = 'none';
		try {
			await sleep(500);
			for (let i = 0; i < steps.length; i++) {
				const step = steps[i];
				recording = Object.entries(step)
					.map(([k, v]) => `${k} → ${v}`)
					.join(', ');
				const t0 = await frame();
				switchStart = performance.now();
				switchIndex = i;
				switches.push({ index: i, ...step, t: t0 });
				if (step.x) xCol = step.x;
				if (step.y) yCol = step.y;
				if (step.xType) xType = step.xType;
				if (step.yType) yType = step.yType;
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
			done = file;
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
		a.download = file;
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
		for (const c of [xCol, yCol, ...(COLOR ? ['cat'] : [])]) want.set(c, (want.get(c) ?? 0) + 2);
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
	/** Time switches' tiers: rows, and the table each reads. */
	const TIERS = [
		[500_000, 'wide_500k'],
		[1_000_000, 'wide_1m'],
		[2_000_000, 'wide_2m']
	];
	/** Each tier's switches, from x uniform, y normal: one axis, then both at once. */
	const TIMED = [
		{ x: 'normal' },
		{ x: 'skewed' },
		{ y: 'wide' },
		{ x: 'uniform' },
		{ y: 'normal' },
		{ x: 'wide', y: 'skewed' }
	];
	const SWITCH_MS = 1500;

	/** Whether the table's column `name` is held with its rows on the GPU. */
	function onGpu(name) {
		for (const column of gpuCoordinator.tableColumns.held()) {
			if (column.key.table === table && column.key.expr.includes(`"${name}"`) && column.buffer)
				return true;
		}
		return false;
	}

	/** As dashboard-30 sends them: the chart's own gesture surface. */
	const moveType =
		typeof window !== 'undefined' && 'onpointerrawupdate' in window && window.self === window.top
			? 'pointerrawupdate'
			: 'pointermove';
	function pointer(target, type, x, y, buttons = 0) {
		target.dispatchEvent(
			new PointerEvent(type, {
				bubbles: type !== 'pointerenter' && type !== 'pointerleave',
				cancelable: true,
				composed: true,
				pointerId: 1,
				pointerType: 'mouse',
				isPrimary: true,
				button: 0,
				buttons,
				clientX: x,
				clientY: y
			})
		);
	}

	/**
	 * A pan, then a zoom, of the plot, as dashboard-30 does its axis: the
	 * pointer in (the wheel zooms only after it has dwelt), a drag back and
	 * forth over 2 s, one move a frame; then 8 wheel steps in and 8 out.
	 */
	async function panAndZoom(probe, tier) {
		const svg = chartEl?.querySelector('svg.svg-foreground');
		if (!svg) return;
		const r = svg.getBoundingClientRect();
		const at = (fx, fy) => [r.left + r.width * fx, r.top + r.height * fy];
		const [cx, cy] = at(0.5, 0.5);
		pointer(svg.closest('.chart-cell') ?? svg, 'pointerenter', cx, cy);
		pointer(svg, 'pointerenter', cx, cy);
		await sleep(400);
		const stats = gpuCoordinator.panImageStats;
		const counted = () => {
			const copy = { ...stats };
			for (const k of Object.keys(stats)) stats[k] = 0;
			return copy;
		};
		counted();
		probe.setPhase(`${tier}/pan`);
		const path = (t) => {
			const u = t < 0.5 ? t * 2 : 2 - t * 2;
			return at(0.35 + 0.3 * u, 0.4 + 0.2 * u);
		};
		const [x0, y0] = path(0);
		pointer(svg, 'pointerdown', x0, y0, 1);
		const start = performance.now();
		for (;;) {
			await frame();
			const t = Math.min(1, (performance.now() - start) / 2000);
			const [x, y] = path(t);
			pointer(svg, moveType, x, y, 1);
			if (t >= 1) break;
		}
		const [x1, y1] = path(1);
		pointer(svg, 'pointerup', x1, y1, 0);
		await sleep(500);
		panImage[`${tier}/pan`] = counted();
		probe.setPhase(`${tier}/zoom`);
		timing = `${tier}: zoom`;
		for (const deltaY of [-100, 100]) {
			for (let i = 0; i < 8; i++) {
				svg.dispatchEvent(
					new WheelEvent('wheel', {
						bubbles: true,
						cancelable: true,
						clientX: cx,
						clientY: cy,
						deltaY
					})
				);
				await sleep(60);
			}
			await sleep(700);
		}
		pointer(svg, 'pointerleave', r.right + 1, r.top - 1);
		pointer(svg.closest('.chart-cell') ?? svg, 'pointerleave', r.right + 1, r.top - 1);
		panImage[`${tier}/zoom`] = counted();
	}

	/**
	 * Image vs live (?capture=1): four views of the chart at rest, each read
	 * back as the live draw, then as its pan image. `rest`: the view as
	 * loaded (the image drawn whole for it). `pan-whole`, `pan-half`: the view
	 * moved by 40 and 24, then 40.5 and 24.5 device px (the same image, moved:
	 * the second sampled between its texels). `zoom`: the middle 60 % of each
	 * axis (the image renewed in slices). The domains are set at once, in
	 * each scale's own visual space, so a log or time axis moves as a pan
	 * moves it.
	 */
	async function imageVsLive() {
		const svg = chartEl?.querySelector('svg.svg-foreground');
		if (!svg) return;
		timing = 'image vs live';
		try {
			const r = svg.getBoundingClientRect();
			const w = r.width * devicePixelRatio;
			const h = r.height * devicePixelRatio;
			const axes = [];
			for (const [scale] of scaleRegistry.scaleUsage) {
				if (scale.scaleType === 'band' || !scale.domain?.current || !scale.denormalizeValue)
					continue;
				const isY = String(scale.name).includes(yCol) && !String(scale.name).includes(xCol);
				axes.push({ scale, isY, base: Array.from(scale.domain.current) });
			}
			// lo and hi as fractions of the base view, x's; y's from its own.
			const view = (xa, xb, ya, yb) => {
				for (const { scale, isY, base } of axes) {
					const [a, b] = isY ? [ya, yb] : [xa, xb];
					scale.domain.set(
						[
							scale.denormalizeValue(a, base[0], base[1]),
							scale.denormalizeValue(b, base[0], base[1])
						],
						{ instant: true }
					);
				}
			};
			const states = [
				['rest', () => view(0, 1, 0, 1)],
				['pan-whole', () => view(40 / w, 1 + 40 / w, 24 / h, 1 + 24 / h)],
				['pan-half', () => view(40.5 / w, 1 + 40.5 / w, 24.5 / h, 1 + 24.5 / h)],
				['zoom', () => view(0.2, 0.8, 0.2, 0.8)]
			];
			const stats = gpuCoordinator.panImageStats;
			// Live twice: what two reads of the same draw differ by (the cull keeps
			// a row a cell by a race) is what the image may differ by.
			for (const [asImage, file] of [
				[false, 'live'],
				[false, 'live-again'],
				[true, 'image']
			]) {
				gpuCoordinator.panImageAtRest = asImage;
				const out = [];
				const decisions = {};
				for (const [state, apply] of states) {
					apply();
					for (const k of Object.keys(stats)) stats[k] = 0;
					await sleep(500);
					await captureCases(gpuCoordinator, state, [chartEl], out);
					decisions[state] = { ...stats };
				}
				saveCaptures('column-morph', `captures-panimage-${file}.json`, out, {
					rows: tableRows,
					color: COLOR,
					culled,
					x: xCol,
					y: yCol,
					xtype: X_TYPE,
					ytype: Y_TYPE,
					axes: axes.map((a) => ({ name: a.scale.name, y: a.isY, base: a.base })),
					decisions
				});
				await sleep(300);
			}
			gpuCoordinator.panImageAtRest = false;
			view(0, 1, 0, 1);
			capturesDone = true;
		} finally {
			gpuCoordinator.panImageAtRest = false;
			timing = '';
		}
	}

	/** The pan image's decisions per gesture phase (GPUCoordinator.panImageStats). */
	const panImage = {};

	/**
	 * Record by hand: 10 s of the user's own panning and zooming, timed by
	 * the frame probe, with what the pan image decided in each frame
	 * (GPUCoordinator.panImageStats, the counts that moved since the frame
	 * before). Saved as hand-pan-column-morph.json: column_morph.py lists
	 * every long frame and what it did.
	 */
	async function recordByHand() {
		trace.restore();
		if (!(await gpuCoordinator.ready)) return;
		const probe = new FrameProbe({ mutationRoot: null, device: gpuCoordinator.device });
		const stats = gpuCoordinator.panImageStats;
		const last = { ...stats };
		const decisions = [];
		probe.start();
		probe.setPhase('hand');
		const start = performance.now();
		try {
			for (;;) {
				const t = await frame();
				const left = 10 - (performance.now() - start) / 1000;
				timing = `recording by hand: pan and zoom now (${Math.max(0, left).toFixed(0)} s)`;
				const moved = [];
				for (const k of Object.keys(stats)) {
					if (stats[k] !== (last[k] ?? 0)) moved.push(`${k} ${stats[k] - (last[k] ?? 0)}`);
					last[k] = stats[k];
				}
				if (moved.length) decisions.push({ t, moved });
				if (left <= 0) break;
			}
			await sleep(600);
			probe.stop();
			const blob = new Blob(
				[
					JSON.stringify({
						page: 'column-morph',
						run: 'hand',
						rows: tableRows,
						color: COLOR,
						canSliceDraws: gpuCoordinator.canSliceDraws,
						viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
						userAgent: navigator.userAgent,
						decisions,
						probe: probe.toJSON()
					})
				],
				{ type: 'application/json' }
			);
			const a = document.createElement('a');
			a.href = URL.createObjectURL(blob);
			a.download = 'hand-pan-column-morph.json';
			a.click();
			URL.revokeObjectURL(a.href);
			timingDone = true;
		} finally {
			probe.destroy();
			timing = '';
		}
	}

	async function timeSwitches() {
		// The trace's wrappers would be timed with everything else: off before
		// the probe patches the same prototypes over them.
		const traced = trace.active;
		trace.restore();
		timing = 'starting';
		const pointerEvents = document.body.style.pointerEvents;
		document.body.style.pointerEvents = 'none';
		const switches = [];
		const tiers = [];
		let probe = null;
		try {
			if (!(await gpuCoordinator.ready)) throw new Error('no WebGPU device');
			probe = new FrameProbe({ mutationRoot: null, device: gpuCoordinator.device });
			if (!probe.passesTimed) throw new Error('this device has no timestamp queries');
			probe.start();
			for (const [tierRows, name] of TIERS) {
				const tier = name.slice('wide_'.length);
				probe.setPhase(`${tier}/setup`);
				timing = `${tier}: making the table`;
				const made = performance.now();
				await makeTable(name, tierRows);
				const madeMs = performance.now() - made;
				const previous = table;
				timing = `${tier}: first draw`;
				xCol = 'uniform';
				yCol = 'normal';
				table = name;
				tableRows = tierRows;
				await tick();
				const mounted = performance.now();
				let drawn = false;
				for (let f = 0; f < 1200 && !drawn; f++) {
					await frame();
					drawn = onGpu('uniform') && onGpu('normal');
				}
				if (!drawn) throw new Error(`${name}: its columns never reached the GPU`);
				const firstDrawMs = performance.now() - mounted;
				// The entrance, and the axes' first ticks.
				await sleep(1000);
				// The chart before is gone: its table can go too.
				await queryEngine.exec(`DROP TABLE IF EXISTS ${previous}`);
				const chartId = chartEl?.querySelector('canvas[data-chart-id]')?.dataset.chartId ?? null;
				tiers.push({ tier, rows: tierRows, table: name, chartId, madeMs, firstDrawMs });
				for (let i = 0; i < TIMED.length; i++) {
					const change = TIMED[i];
					const phase = `${tier}/${i}`;
					timing = `${tier}: ${Object.entries(change)
						.map(([a, c]) => `${a} → ${c}`)
						.join(', ')}`;
					await frame();
					probe.setPhase(phase);
					const t = performance.now();
					if (change.x) xCol = change.x;
					if (change.y) yCol = change.y;
					const wanted = [change.x, change.y].filter(Boolean);
					// Polled each frame until there: when the morph has somewhere to go.
					let onGpuAt = null;
					const end = t + SWITCH_MS;
					while (performance.now() < end) {
						await frame();
						if (onGpuAt === null && wanted.every(onGpu)) onGpuAt = performance.now();
					}
					switches.push({
						tier,
						rows: tierRows,
						index: i,
						phase,
						chartId,
						change,
						t,
						onGpuMs: onGpuAt === null ? null : onGpuAt - t
					});
				}
				await sleep(300);
				timing = `${tier}: pan`;
				await panAndZoom(probe, tier);
				probe.setPhase(`${tier}/end`);
			}
			// The GPU's timings resolve a few frames after their submit.
			timing = 'collecting';
			await sleep(600);
			probe.stop();
			const blob = new Blob(
				[
					JSON.stringify({
						page: 'column-morph',
						run: 'switch-timing',
						switchMs: SWITCH_MS,
						traced,
						culled,
						cullFrom: gpuCoordinator.cullFrom,
						cullK: gpuCoordinator.cullK,
						cullCell: gpuCoordinator.cullCell,
						panImage,
						canSliceDraws: gpuCoordinator.canSliceDraws,
						cullLadder: gpuCoordinator.cullLadder,
						color: COLOR,
						viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
						userAgent: navigator.userAgent,
						tiers,
						switches,
						probe: probe.toJSON()
					})
				],
				{ type: 'application/json' }
			);
			const a = document.createElement('a');
			a.href = URL.createObjectURL(blob);
			a.download = timingFile;
			a.click();
			URL.revokeObjectURL(a.href);
			timingDone = true;
		} catch (error) {
			console.error(error);
			timingFailed = error.message;
		} finally {
			probe?.destroy();
			document.body.style.pointerEvents = pointerEvents;
			timing = '';
		}
	}
</script>

<div class="page">
	<h2>Column switch on a resident scatter</h2>
	<p>
		{tableRows.toLocaleString()} rows of <code>{table}</code>. Switch x or y: the dots travel.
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
			<label>
				x type
				<select value={xType ?? ''} onchange={(e) => (xType = e.currentTarget.value || null)}>
					<option value="">inferred</option>
					{#each TYPES as t (t)}<option value={t}>{t}</option>{/each}
				</select>
			</label>
			<label>
				y type
				<select value={yType ?? ''} onchange={(e) => (yType = e.currentTarget.value || null)}>
					<option value="">inferred</option>
					{#each TYPES as t (t)}<option value={t}>{t}</option>{/each}
				</select>
			</label>
			<button disabled={busy} onclick={record}>Record switches (~7 s)</button>
			<button disabled={busy} onclick={recordTypes}>Record scale toggles (~10 s)</button>
			<button disabled={busy} onclick={rapid}>Rapid switches (~4 s)</button>
			<button disabled={busy} onclick={timeSwitches}>Time switches (~45 s)</button>
			<button disabled={busy} onclick={recordByHand}>Record by hand (10 s)</button>
			{#if CAPTURE}
				<button disabled={busy} onclick={imageVsLive}>Image vs live (~45 s)</button>
			{/if}
			<button disabled={!!recording || !!timing} onclick={() => setCulled(!culled)}>
				Cull: {culled ? 'on' : 'every row'}
			</button>
		</p>
		<!-- One line of fixed height: a label that changes length must not move the chart. -->
		<p class="status">
			{recording
				? `running: ${recording}…`
				: timing
					? `timing: ${timing}…`
					: timingFailed
						? `Time switches failed: ${timingFailed}`
						: capturesDone
							? 'done: saved captures-panimage-live.json, -live-again.json and -image.json (reload to rerun)'
							: timingDone
								? `done: saved ${timingFile} (reload to rerun)`
								: done
									? `done: saved ${done} (reload to rerun)`
									: rapidDone
										? `done: saved rapid-column-morph-${rows}.json (reload to rerun)`
										: ''}
		</p>
		<div class="chart-wrapper" bind:this={chartEl}>
			<!-- A new table or a change of culling is a new chart: both are read as it sets up. -->
			{#key `${table}|${culled}`}
				<ChartContainer xLabel={xCol} yLabel={yCol}>
					<AxisLeft />
					<AxisBottom />
					<DotsMark
						{table}
						x={xCol}
						y={yCol}
						fill={COLOR ? 'cat' : undefined}
						preferredXScaleType={xType}
						preferredYScaleType={yType}
						r={1.5}
						opacity={0.3}
						tooltip={false}
					/>
				</ChartContainer>
			{/key}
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
