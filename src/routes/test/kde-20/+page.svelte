<script>
	/**
	 * Twenty linked KDE charts under a brush: the cost of kde() and the JS stack
	 * after it when every chart gets a result every frame (KDE step 4b, the
	 * baseline for the stack and normalize stride paths).
	 *
	 * Each chart is stacked density areas, kde() then a JS stack, of
	 * one of three measures by a category of 4 to 8 values, on one selection.
	 * A distance histogram below carries the brush.
	 *
	 * Run session: idle 2 s, brush-wait (the hover's preagg builds), brush (a 3 s
	 * drag, one move a frame), unbrush, idle-end. Save log: dash30-kde20-*.json,
	 * read by scripts/measure/dash30.py as dashboard-30's are (docs/measuring.md).
	 *
	 *   ?charts=N   fewer KDE charts (default 20)
	 */
	import { count } from '@uwdata/mosaic-sql';
	import { page } from '$app/state';
	import { onMount, onDestroy, tick } from 'svelte';
	import { initFjader, kde, stackY } from '$lib';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		AreaMarkY,
		RectYMark,
		IntervalX
	} from '$lib/components';
	import { bin } from '$lib/sql/bin';
	import { attachQueryLog } from '$lib/query-engine/debug/query-log';
	import { FrameProbe } from '../dashboard-30/frame-probe';

	const params = page.url.searchParams;
	const CHART_COUNT = Math.min(20, Math.max(1, Number(params.get('charts')) || 20));
	const VARIANT = `kde20${CHART_COUNT < 20 ? `-c${CHART_COUNT}` : ''}`;

	const MEASURES = [
		{ x: 'delay', title: 'Delay' },
		{ x: 'distance', title: 'Distance' },
		{ x: 'time', title: 'Departure time' }
	];
	const CATEGORIES = [
		{ field: 'block', title: 'time of day' },
		{ field: 'dist_band', title: 'distance band' },
		{ field: 'carrier', title: 'carrier' },
		{ field: 'weekday', title: 'weekday' }
	];
	const BRUSH = 0;
	const charts = Array.from({ length: CHART_COUNT }, (_, i) => {
		const m = MEASURES[i % MEASURES.length];
		const c = CATEGORIES[Math.floor(i / MEASURES.length) % CATEGORIES.length];
		return { id: i + 1, x: m.x, fill: c.field, title: `${m.title} by ${c.title}` };
	});

	/** Runs of kde() so far, over every chart: one a chart a result. */
	let kdeApplies = 0;
	/** One transforms array per chart, built once: a new array rebuilds the mark. */
	const transforms = new Map(
		charts.map((c) => {
			const t = kde();
			return [c.id, [{ ...t, apply: (...args) => (kdeApplies++, t.apply(...args)) }, stackY()]];
		})
	);

	const { queryEngine, gpuCoordinator } = initFjader();
	const log = attachQueryLog(queryEngine);

	let activations = [];
	const activate = queryEngine.activate.bind(queryEngine);
	queryEngine.activate = (group, source) => {
		const p = activate(group, source);
		activations.push(p);
		return p;
	};
	const BUILD_WAIT_CAP_MS = 15_000;

	let isLoaded = $state(false);
	let loadError = $state(null);
	let running = $state(false);
	let done = $state(false);
	let summary = $state(null);
	/** @type {FrameProbe | null} */
	let probe = null;
	let probeReady = $state(false);
	const events = [];
	let mountedAt = 0;

	// --- Scripted pointer (as /test/dashboard-30) ------------------------------

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = () => new Promise((r) => requestAnimationFrame(r));
	const moveType =
		typeof window !== 'undefined' && 'onpointerrawupdate' in window && window.self === window.top
			? 'pointerrawupdate'
			: 'pointermove';
	const chartEl = (id) => document.querySelector(`[data-chart="${id}"]`);
	const foreground = (id) => chartEl(id)?.querySelector('svg.svg-foreground');
	const plotRect = (id) =>
		chartEl(id).querySelector('rect.interaction-target').getBoundingClientRect();

	function mark(kind, label, extra = {}) {
		events.push({ kind, label, t: performance.now(), kdeApplies, ...extra });
		performance.mark(`fjader:${kind}:${label}`);
	}
	function phase(name) {
		probe?.setPhase(name);
		mark('phase', name);
	}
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
	let hovered = null;
	function leave() {
		if (hovered == null) return;
		const svg = foreground(hovered);
		const r = svg.getBoundingClientRect();
		pointer(svg, 'pointerleave', r.right + 1, r.top - 1);
		pointer(svg.closest('.chart-cell'), 'pointerleave', r.right + 1, r.top - 1);
		hovered = null;
	}
	function enter(id, x, y) {
		leave();
		hovered = id;
		activations = [];
		const svg = foreground(id);
		pointer(svg.closest('.chart-cell'), 'pointerenter', x, y);
		pointer(svg, 'pointerenter', x, y);
	}
	async function drag(id, path, ms) {
		const svg = foreground(id);
		const [x0, y0] = path(0);
		pointer(svg, 'pointerdown', x0, y0, 1);
		const start = performance.now();
		for (;;) {
			await frame();
			const t = Math.min(1, (performance.now() - start) / ms);
			const [x, y] = path(t);
			pointer(svg, moveType, x, y, 1);
			if (t >= 1) break;
		}
		const [x1, y1] = path(1);
		pointer(svg, 'pointerup', x1, y1, 0);
	}
	async function builds(label) {
		await frame();
		const started = activations;
		const t0 = performance.now();
		const timedOut = await Promise.race([
			Promise.allSettled(started).then(() => false),
			sleep(BUILD_WAIT_CAP_MS).then(() => true)
		]);
		mark('builds', label, { activations: started.length, ms: performance.now() - t0, timedOut });
		await sleep(300);
	}

	// --- The session -------------------------------------------------------------

	async function runSession() {
		running = true;
		const capture = Element.prototype.setPointerCapture;
		const release = Element.prototype.releasePointerCapture;
		Element.prototype.setPointerCapture = function (id) {
			try {
				capture.call(this, id);
			} catch {
				// NotFoundError for the synthetic pointer.
			}
		};
		Element.prototype.releasePointerCapture = function (id) {
			try {
				release.call(this, id);
			} catch {
				// As above.
			}
		};
		try {
			probe.start();
			mark('session', VARIANT);
			phase('idle');
			await sleep(2000);

			const r = plotRect(BRUSH);
			const y = r.top + r.height * 0.5;
			const at = (f) => r.left + r.width * f;
			phase('brush-wait');
			enter(BRUSH, at(0.5), y);
			await builds('distance hover');
			phase('brush');
			await drag(
				BRUSH,
				(t) => [at(0.25 + 0.35 * (t < 0.5 ? t * 2 : 2 - t * 2) + 0.15 * t), y],
				3000
			);
			await sleep(800);
			phase('unbrush');
			pointer(foreground(BRUSH), 'pointerdown', at(0.9), y, 1);
			pointer(foreground(BRUSH), 'pointerup', at(0.9), y, 0);
			await sleep(1200);
			leave();

			phase('idle-end');
			await sleep(1000);
			mark('end', VARIANT);
		} finally {
			probe.stop();
			Element.prototype.setPointerCapture = capture;
			Element.prototype.releasePointerCapture = release;
			summary = probe.summarize('idle');
			running = false;
			done = true;
		}
	}

	function phaseWindows() {
		const starts = events.filter((e) => e.kind === 'phase' || e.kind === 'end');
		const windows = {};
		for (let i = 0; i + 1 < starts.length; i++) {
			if (starts[i].kind !== 'phase') continue;
			windows[starts[i].label] = { start: starts[i].t, end: starts[i + 1].t };
		}
		return windows;
	}

	function save() {
		log.download(`dash30-${VARIANT}.json`, {
			variant: VARIANT,
			params: Object.fromEntries(params),
			windows: phaseWindows(),
			charts: [BRUSH, ...charts.map((c) => c.id)],
			viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
			userAgent: navigator.userAgent,
			mountedAt,
			events,
			summary,
			probe: probe?.toJSON() ?? null
		});
	}

	// --- Data ----------------------------------------------------------------------

	onMount(async () => {
		try {
			const url = `${location.origin}/data/flights-200k.parquet`;
			const h = (salt) => `((hash(rid, ${salt}) % 1000000) / 1e6)`;
			await queryEngine.exec(`
				CREATE TABLE kde20 AS
				SELECT delay, distance, "time",
					CASE WHEN "time" < 6 THEN 'night' WHEN "time" < 12 THEN 'morning'
						WHEN "time" < 18 THEN 'afternoon' ELSE 'evening' END AS block,
					CASE WHEN distance < 500 THEN 'short' WHEN distance < 1000 THEN 'medium'
						WHEN distance < 2000 THEN 'long' ELSE 'very long' END AS dist_band,
					['AA', 'DL', 'UA', 'WN', 'B6', 'AS', 'NK', 'F9'][1 + floor(8 * pow(${h(1)}, 1.5))::INT] AS carrier,
					['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][1 + floor(7 * ${h(2)})::INT] AS weekday
				FROM (SELECT f.*, row_number() OVER () AS rid FROM read_parquet('${url}') f)
				WHERE delay BETWEEN -30 AND 120
			`);
			mountedAt = performance.now();
			isLoaded = true;
			await gpuCoordinator.ready;
			await tick();
			probe = new FrameProbe({ mutationRoot: null, device: gpuCoordinator.device });
			probeReady = true;
		} catch (error) {
			console.error('Initialization error:', error);
			loadError = error.message;
		}
	});

	onDestroy(() => probe?.destroy());

	const fmt = (v, d = 1) => (v == null || Number.isNaN(v) ? '–' : v.toFixed(d));
</script>

<svelte:head><title>KDE 20</title></svelte:head>

{#if loadError}
	<p class="status error">Error: {loadError}</p>
{:else if !isLoaded}
	<p class="status">Loading flights…</p>
{:else}
	<div class="page">
		<header>
			<strong>{charts.length} KDE charts under a brush</strong>
			<span class="variant">{VARIANT}</span>
			<button disabled={running || done || !probeReady} onclick={runSession}>
				{running ? 'running…' : done ? 'done (reload to rerun)' : 'Run session'}
			</button>
			<button disabled={!done} onclick={save}>Save log</button>
			{#if !probeReady}<span class="warn">waiting for the GPU…</span>{/if}
			{#if running}<span class="warn">don't move the mouse</span>{/if}
		</header>

		{#if summary}
			<table class="summary">
				<thead>
					<tr>
						<th>phase</th><th>frames</th><th>dt p50</th><th>dt p95</th><th>dt max</th>
						<th>dropped</th><th>work p50</th><th>work p95</th><th>work max</th>
					</tr>
				</thead>
				<tbody>
					{#each summary.phases as p (p.phase)}
						<tr>
							<td>{p.phase}</td>
							<td>{p.frames}</td>
							<td>{fmt(p.dtP50)}</td>
							<td>{fmt(p.dtP95)}</td>
							<td>{fmt(p.dtMax)}</td>
							<td class:bad={p.droppedPct > 5}>{p.dropped} ({fmt(p.droppedPct, 0)}%)</td>
							<td>{fmt(p.workP50)}</td>
							<td>{fmt(p.workP95)}</td>
							<td>{fmt(p.workMax)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		{/if}

		<div class="dash">
			{#each charts as c (c.id)}
				<section data-chart={c.id}>
					<h3>{c.id}. {c.title}</h3>
					<div class="chart">
						<ChartContainer xLabel={`${c.x} #${c.id}`} yLabel={`density #${c.id}`}>
							<Frame />
							<AxisLeft ticksNumber={3} />
							<AxisBottom ticksNumber={4} />
							<AreaMarkY
								table="kde20"
								x={bin(c.x, { steps: 120 })}
								y={count()}
								fill={c.fill}
								transforms={transforms.get(c.id)}
								selection="brush"
							/>
						</ChartContainer>
					</div>
				</section>
			{/each}
		</div>
		<section class="brush" data-chart={BRUSH}>
			<h3>Distance: the brush</h3>
			<div class="chart">
				<ChartContainer xLabel="distance #0" yLabel="flights #0">
					<Frame />
					<AxisLeft ticksNumber={3} />
					<AxisBottom />
					<RectYMark
						table="kde20"
						x={bin('distance', { steps: 60 })}
						y={count()}
						selection="brush"
					/>
					<IntervalX selection="brush" />
				</ChartContainer>
			</div>
		</section>
	</div>
{/if}

<style>
	.page {
		height: 100vh;
		display: flex;
		flex-direction: column;
		padding: 8px 12px;
		box-sizing: border-box;
		font-family: system-ui, sans-serif;
	}
	header {
		display: flex;
		gap: 12px;
		align-items: center;
		font-size: 13px;
		margin-bottom: 6px;
	}
	.variant {
		font-family: ui-monospace, monospace;
		color: #666;
	}
	.warn {
		color: #b45309;
	}
	.summary {
		font-size: 11px;
		font-variant-numeric: tabular-nums;
		border-collapse: collapse;
		margin-bottom: 4px;
	}
	.summary th,
	.summary td {
		padding: 1px 8px;
		text-align: right;
		border-bottom: 1px solid #eee;
	}
	.summary th:first-child,
	.summary td:first-child {
		text-align: left;
	}
	.bad {
		color: #b00020;
		font-weight: 600;
	}
	/* Every chart on screen at once: a chart scrolled out of view would not draw. */
	.dash {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: repeat(5, minmax(0, 1fr));
		grid-auto-rows: minmax(0, 1fr);
		gap: 6px;
	}
	section {
		display: flex;
		flex-direction: column;
		min-height: 0;
	}
	section.brush {
		height: 160px;
		flex: none;
		margin-top: 6px;
	}
	h3 {
		font-size: 11px;
		font-weight: 600;
		margin: 0 0 2px;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.chart {
		flex: 1;
		min-height: 0;
	}
	.status {
		padding: 1rem;
	}
	.status.error {
		color: #b00020;
	}
</style>
