<script>
	/**
	 * A hover over a large scatter, whose dot is picked on the GPU (gpu/Picks),
	 * against the lookup it replaced (`tooltipLookup.pick`: a search of the table
	 * around the pointer). One build measures both.
	 *
	 * Run session (one click, about two minutes; keep the tab in front
	 * and the mouse still) does the same at 1M and at 4M rows, and saves
	 * pick-hover.json, also when it fails (`error`):
	 * - `picked`, `looked-up`: 40 places, each from the pointer's move to the
	 *   tooltip showing the dot there, through the chart's own handlers. Each
	 *   picked answer is checked against SQL's: the highest row whose dot the
	 *   place is in, else the one with the nearest edge.
	 * - `moving-picked`, `moving-looked-up`: the pointer moving on in every frame
	 *   for two seconds: in how many the hover ring moved, and how far it was from
	 *   the pointer. What a hand sees, which one hover at a time does not say.
	 * - `zoomed`: zoomed in by wheel at two depths, then reset, the pointer still:
	 *   how long after the last wheel step, and after the reset, the tooltip is
	 *   back; and at each, five places hovered.
	 * - `slices-picked`, `slices-none`: the pan image a resting pointer has drawn
	 *   ahead, eight times, the pointer moving on in every frame meanwhile: with
	 *   the tooltip, and with none. What a pick costs beside the image's slices.
	 *
	 *   ?rows=N   one tier of N rows, in place of both (to try the page)
	 *
	 * Without a session: a scatter of 1M rows to hover by hand, `id` its row.
	 */
	import { initFjader } from '$lib';
	import { onDestroy, onMount, tick } from 'svelte';
	import { ChartContainer, AxisLeft, AxisBottom, DotsMark } from '$lib/components';
	import { tooltipLookup } from '$lib/components/marks/lifecycle/tooltip-source';
	import { FrameProbe } from '../dashboard-30/frame-probe';

	const FILE = 'pick-hover.json';
	const X = 'uniform';
	const Y = 'normal';
	const RADIUS = 1.5;
	const REACH = 30;
	const PLACES = 40;
	const IMAGES = 8;

	const search = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
	const only = Math.round(Number(search?.get('rows') ?? 0)) || 0;
	const TIERS = only ? [only] : [1_000_000, 4_000_000];

	const { queryEngine, gpuCoordinator } = initFjader();
	// The library's own again for the next page.
	onDestroy(() => (tooltipLookup.pick = true));

	let table = $state(null);
	let tableRows = $state(0);
	/** Moves to mount the chart again: how a hover finds its row is read as it sets up. */
	let mount = $state(0);
	let tooltip = $state(true);
	let status = $state('Making the table…');
	let started = $state(false);
	let failed = $state(false);
	let chartEl = $state(null);

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = () => new Promise((r) => requestAnimationFrame((t) => r(t)));

	/** As /test/column-morph makes it, with `id` the row's number, as text: a number is rounded to show. */
	async function makeTable(n) {
		const name = `pick_${n}`;
		const u = (k) => `((hash(i * 7 + ${k}) % 1000000) / 1000000.0)`;
		await queryEngine.exec(`
			CREATE OR REPLACE TABLE ${name} AS
			SELECT
				CAST(${u(1)} AS REAL) AS uniform,
				CAST(50 + 10 * (${u(2)} + ${u(3)} + ${u(4)} - 1.5) AS REAL) AS normal,
				'c' || CAST(hash(i * 7 + 8) % 6 AS VARCHAR) AS cat,
				'r' || i AS id
			FROM range(0, ${n}) r(i)
		`);
		return name;
	}

	/** The chart drawn, its columns on the GPU, entered and at rest. */
	async function drawn() {
		const there = () => {
			let landed = 0;
			for (const column of gpuCoordinator.tableColumns.held()) {
				if (column.key.table === table && column.buffer) landed++;
			}
			// x, y and the colour.
			return landed >= 3;
		};
		for (let f = 0; f < 2400 && !there(); f++) await frame();
		if (!there()) throw new Error(`${table}: its columns never reached the GPU`);
		await sleep(1500);
	}

	/** Another table, or the same chart again. */
	async function show(name, rows, options) {
		tooltipLookup.pick = options.pick;
		tooltip = options.tooltip;
		table = name;
		tableRows = rows;
		mount++;
		await tick();
		await drawn();
	}

	onMount(async () => {
		try {
			const rows = TIERS[0];
			const name = await makeTable(rows);
			await show(name, rows, { pick: true, tooltip: true });
			if (!started) status = 'Ready.';
		} catch (error) {
			failed = true;
			status = `Failed: ${error.message}`;
		}
	});

	// --- The pointer, as dashboard-30 sends it: the chart's own handlers ---

	const moveType =
		typeof window !== 'undefined' && 'onpointerrawupdate' in window && window.self === window.top
			? 'pointerrawupdate'
			: 'pointermove';
	const svgOf = () => chartEl.querySelector('svg.svg-foreground');
	const plotOf = () => chartEl.querySelector('rect.interaction-target');
	function pointer(target, type, x, y) {
		target.dispatchEvent(
			new PointerEvent(type, {
				bubbles: type !== 'pointerenter' && type !== 'pointerleave',
				cancelable: true,
				composed: true,
				pointerId: 1,
				pointerType: 'mouse',
				isPrimary: true,
				clientX: x,
				clientY: y
			})
		);
	}
	/** Where (fx, fy) of the plot is, in the viewport. */
	function at(fx, fy) {
		const r = plotOf().getBoundingClientRect();
		return [r.left + r.width * fx, r.top + r.height * fy];
	}
	function enter(x, y) {
		pointer(svgOf().closest('.chart-cell'), 'pointerenter', x, y);
		pointer(svgOf(), 'pointerenter', x, y);
	}
	function leave() {
		pointer(svgOf(), 'pointerleave', 0, 0);
		pointer(svgOf().closest('.chart-cell'), 'pointerleave', 0, 0);
	}

	/** The `id` the tooltip shows now, or null: none is shown. */
	function shownId() {
		for (const row of document.querySelectorAll('.tooltip.visible .row')) {
			if (row.querySelector('.key')?.textContent.trim() === 'id')
				return row.querySelector('.value').textContent.trim();
		}
		return null;
	}

	/**
	 * The `id` the tooltip shows once it is another than `before`, or `before`
	 * after a second. Told by the DOM's change: asking in a loop would keep the
	 * browser from drawing the frames that are timed.
	 */
	function changedFrom(before) {
		return new Promise((resolve) => {
			const end = (id) => {
				observer.disconnect();
				clearTimeout(timer);
				resolve(id);
			};
			const observer = new MutationObserver(() => {
				const id = shownId();
				if (id !== null && id !== before) end(id);
			});
			observer.observe(document.body, {
				subtree: true,
				childList: true,
				characterData: true,
				attributes: true,
				attributeFilter: ['class']
			});
			const timer = setTimeout(() => end(before), 1000);
		});
	}

	/** Evenly spread over the unit square, the same on every run (Halton, bases 2 and 3). */
	function place(i) {
		const radical = (n, base) => {
			let out = 0;
			for (let f = 1 / base; n > 0; n = Math.floor(n / base), f /= base) out += f * (n % base);
			return out;
		};
		return [0.03 + 0.94 * radical(i + 1, 2), 0.03 + 0.94 * radical(i + 1, 3)];
	}

	/** The dot a pick should find at (px, py): on top of those it is in, else the nearest edge. */
	async function expected(px, py) {
		const { width, height } = plotOf().getBoundingClientRect();
		const params = new Float32Array(8);
		const [chart] = gpuCoordinator.debugChartScales();
		gpuCoordinator.writeScaleParams(chart.xScaleId, params, 0);
		gpuCoordinator.writeScaleParams(chart.yScaleId, params, 4);
		const kx = params[2] * width;
		const ky = params[6] * height;
		const x = `(CAST(${X} AS DOUBLE) - ${params[0]}) * ${kx}`;
		const y = `${height} - (CAST(${Y} AS DOUBLE) - ${params[4]}) * ${ky}`;
		const far = REACH + RADIUS;
		const x0 = params[0] + px / kx;
		const y0 = params[4] + (height - py) / ky;
		const result = await queryEngine.query(
			`SELECT id, greatest(sqrt(pow(${x} - ${px}, 2) + pow(${y} - ${py}, 2)) - ${RADIUS}, 0) AS d
			FROM ${table}
			WHERE ${X} BETWEEN ${x0 - far / kx} AND ${x0 + far / kx}
				AND ${Y} BETWEEN ${y0 - far / ky} AND ${y0 + far / ky}
			ORDER BY d, rowid DESC LIMIT 1`,
			{ cache: false }
		);
		const row = result.get(0);
		return row && row.d <= REACH ? { id: row.id, d: row.d } : null;
	}

	/** Each place hovered in turn: from the pointer's move to the tooltip naming another dot. */
	async function hovers(probe, phase, check) {
		const out = [];
		const [x0, y0] = at(0.5, 0.5);
		enter(x0, y0);
		await sleep(300);
		probe.setPhase(phase);
		for (let i = 0; i < PLACES; i++) {
			status = `${tableRows.toLocaleString()} rows, ${phase}: ${i + 1} of ${PLACES}`;
			const [x, y] = at(...place(i));
			// Any time in a frame.
			await frame();
			await sleep(20 + (i % 9));
			const before = shownId();
			const changed = changedFrom(before);
			const moved = performance.now();
			pointer(svgOf(), moveType, x, y);
			const id = await changed;
			const ms = performance.now() - moved;
			out.push({ place: i, ms: id === before ? null : ms, id, x, y });
		}
		probe.setPhase('between');
		if (check) {
			const r = plotOf().getBoundingClientRect();
			for (const hover of out) hover.want = await expected(hover.x - r.left, hover.y - r.top);
		}
		leave();
		await sleep(200);
		return out;
	}

	/** Where the hover ring is, CSS px of the plot, or null: none is shown. */
	function ringAt() {
		const ring = chartEl.querySelector('circle.hover-indicator');
		return ring ? [ring.cx.baseVal.value, ring.cy.baseVal.value] : null;
	}

	/**
	 * The pointer round the plot, about 4 px a frame. Each frame: where it was
	 * put, and where the ring was then, which is what the frame before showed.
	 */
	async function moving(probe, phase) {
		status = `${tableRows.toLocaleString()} rows, ${phase}`;
		const out = [];
		const plot = plotOf().getBoundingClientRect();
		const path = (t) => [0.5 + 0.3 * Math.cos(t / 450), 0.5 + 0.3 * Math.sin(t / 450)];
		enter(...at(...path(0)));
		pointer(svgOf(), moveType, ...at(...path(0)));
		await sleep(400);
		probe.setPhase(phase);
		const start = performance.now();
		for (let t = 0; t < 2000; t = performance.now() - start) {
			await frame();
			const ring = ringAt();
			const [x, y] = at(...path(performance.now() - start));
			pointer(svgOf(), moveType, x, y);
			out.push({ t: performance.now() - start, x: x - plot.left, y: y - plot.top, ring });
		}
		probe.setPhase('between');
		leave();
		await sleep(300);
		return out;
	}

	/** Until the tooltip shows a dot, or `most` ms have passed: how long it took, or null. */
	async function untilShown(most) {
		const start = performance.now();
		// It hides as the chart sets off.
		await frame();
		await frame();
		while (shownId() === null) {
			if (performance.now() - start > most) return null;
			await frame();
		}
		return performance.now() - start;
	}

	async function zoomed(probe, phase) {
		const out = [];
		const [x, y] = at(0.45, 0.5);
		enter(x, y);
		pointer(svgOf(), moveType, x, y);
		await sleep(600);
		probe.setPhase(phase);
		const look = async (what) => {
			status = `${tableRows.toLocaleString()} rows, ${phase}: ${what}`;
			const backMs = await untilShown(4000);
			const shown = [];
			for (let i = 0; i < 5; i++) {
				await sleep(50);
				const before = shownId();
				const changed = changedFrom(before);
				const moved = performance.now();
				const to = at(0.42 + 0.03 * i, 0.46 + 0.02 * i);
				pointer(svgOf(), moveType, ...to);
				const id = await changed;
				shown.push({ id: shownId(), ms: id === before ? null : performance.now() - moved });
			}
			pointer(svgOf(), moveType, x, y);
			await sleep(100);
			out.push({ what, backMs, shown });
		};
		const event = (type, more) =>
			svgOf().dispatchEvent(
				new (type === 'wheel' ? WheelEvent : MouseEvent)(type, {
					bubbles: true,
					cancelable: true,
					clientX: x,
					clientY: y,
					...more
				})
			);
		for (const [what, steps] of [
			['a bit', 3],
			['further', 8]
		]) {
			for (let i = 0; i < steps; i++) {
				event('wheel', { deltaY: -100 });
				await sleep(40);
			}
			await look(what);
		}
		event('dblclick', {});
		await look('reset');
		probe.setPhase('between');
		leave();
		await sleep(300);
		return out;
	}

	/** The pan image drawn ahead, again and again, the pointer moving in every frame of it. */
	async function slices(probe, phase) {
		const stats = gpuCoordinator.panImageStats;
		const count = (what) => stats[what] ?? 0;
		const out = [];
		for (let n = 0; n < IMAGES; n++) {
			status = `${tableRows.toLocaleString()} rows, ${phase}: ${n + 1} of ${IMAGES}`;
			const begun = count('prep');
			const done = count('prep:done');
			const stopped = count('prep:stopped');
			const [x, y] = at(0.3 + 0.05 * n, 0.4);
			enter(x, y);
			pointer(svgOf(), moveType, x, y);
			// It starts once the pointer has rested.
			for (let f = 0; f < 120 && count('prep') === begun; f++) await frame();
			if (count('prep') === begun) throw new Error('no pan image was drawn ahead');
			probe.setPhase(phase);
			let frames = 0;
			while (count('prep:done') === done && count('prep:stopped') === stopped && frames < 400) {
				frames++;
				pointer(svgOf(), moveType, x + 2 * frames, y + Math.sin(frames) * 20);
				await frame();
			}
			probe.setPhase('between');
			out.push({
				frames,
				done: count('prep:done') - done,
				stopped: count('prep:stopped') - stopped
			});
			// The pointer gone, the image is too.
			leave();
			await sleep(250);
		}
		return out;
	}

	async function runTier(probe, rows, log) {
		const label = rows % 1_000_000 ? String(rows) : `${rows / 1_000_000}m`;
		probe.setPhase('setup');
		status = `${rows.toLocaleString()} rows: making the table`;
		const previous = table;
		const name = await makeTable(rows);
		await show(name, rows, { pick: true, tooltip: true });
		if (previous && previous !== name) await queryEngine.exec(`DROP TABLE IF EXISTS ${previous}`);
		const tier = { label, rows };
		log.tiers.push(tier);
		probe.setPhase(`${label}/idle`);
		await sleep(1000);
		tier.picked = await hovers(probe, `${label}/picked`, true);
		tier.wrong = tier.picked.filter((h) => h.id !== (h.want?.id ?? null)).length;
		tier.movingPicked = await moving(probe, `${label}/moving-picked`);
		tier.zoomed = await zoomed(probe, `${label}/zoomed`);
		tier.slicesPicked = await slices(probe, `${label}/slices-picked`);
		probe.setPhase('setup');
		await show(name, rows, { pick: true, tooltip: false });
		tier.slicesNone = await slices(probe, `${label}/slices-none`);
		probe.setPhase('setup');
		await show(name, rows, { pick: false, tooltip: true });
		tier.lookedUp = await hovers(probe, `${label}/looked-up`, false);
		tier.movingLookedUp = await moving(probe, `${label}/moving-looked-up`);
	}

	async function runSession() {
		started = true;
		const log = {
			page: 'pick-hover',
			viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
			userAgent: navigator.userAgent,
			tiers: [],
			gpuErrors: [],
			error: null
		};
		// The real pointer out of it.
		const pointerEvents = document.body.style.pointerEvents;
		document.body.style.pointerEvents = 'none';
		const onError = (e) => {
			if (log.gpuErrors.length < 20) log.gpuErrors.push(e.error.message);
		};
		let hidden = false;
		const onHide = () => (hidden ||= document.hidden);
		document.addEventListener('visibilitychange', onHide);
		let probe = null;
		let device = null;
		try {
			if (!(await gpuCoordinator.ready)) throw new Error('no WebGPU device');
			device = gpuCoordinator.device;
			device.addEventListener('uncapturederror', onError);
			probe = new FrameProbe({ mutationRoot: null, device });
			probe.start();
			for (const rows of TIERS) await runTier(probe, rows, log);
			await sleep(600);
			if (hidden) throw new Error('the tab was hidden during the session: run it again');
		} catch (error) {
			console.error(error);
			log.error = error.message;
		} finally {
			device?.removeEventListener('uncapturederror', onError);
			document.removeEventListener('visibilitychange', onHide);
			document.body.style.pointerEvents = pointerEvents;
			if (probe) {
				probe.stop();
				log.summary = probe.summarize(log.tiers[0] ? `${log.tiers[0].label}/idle` : 'idle');
				log.probe = probe.toJSON();
				probe.destroy();
			}
		}
		const a = document.createElement('a');
		a.href = URL.createObjectURL(new Blob([JSON.stringify(log)], { type: 'application/json' }));
		a.download = FILE;
		a.click();
		URL.revokeObjectURL(a.href);
		status = log.error
			? `Failed: ${log.error} (saved ${FILE} with what there is)`
			: `Done: saved ${FILE} (reload to run again)`;
	}
</script>

<div class="page">
	<h2>Hovering a large scatter</h2>
	<p>
		<button disabled={started || failed || !table} onclick={runSession}>
			Run session (~2 min)
		</button>
		Keep this tab in front and the mouse still until it says Done.
	</p>
	<!-- One line of fixed height: a label that changes length must not move the chart. -->
	<p class="status">{status}</p>
	<div class="chart-wrapper" bind:this={chartEl}>
		{#if table}
			{#key mount}
				<ChartContainer xLabel={X} yLabel={Y}>
					<AxisLeft />
					<AxisBottom />
					<DotsMark
						{table}
						x={X}
						y={Y}
						fill="cat"
						r={RADIUS}
						opacity={0.3}
						{tooltip}
						tip={['id', '*']}
					/>
				</ChartContainer>
			{/key}
		{/if}
	</div>
</div>

<style>
	.page {
		padding: 20px;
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
