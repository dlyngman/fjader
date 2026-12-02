<script>
	/**
	 * A stacked area over a time bin, zoomed fast: it disappears while the wheel
	 * turns and comes back about a second after it stops (on main too). A
	 * stacked area over time of raw rows, and a binned area over a number, do
	 * not. The session is scripted so every run is the same: three rounds of a
	 * fast zoom in and out (a wheel notch a frame) and a rest.
	 *
	 * Run session, wait for Done, then Save log (timearea.json in Downloads):
	 *   reads        every read of the area's query: sent, landed, rows, in flight
	 *   transitions  every transition record (`path`: the area's shape travelling:
	 *                arm, start, restart, a start snapped, land, disarm)
	 *   frames       every frame while the session runs: the x domain, and the
	 *                area layer's instance count (debugCharts)
	 *   events       the script's steps
	 *
	 *   ?x=raw       group by the raw month column instead of a monthly bin: an
	 *                area of runs, not a grid (it drew polygons per month while
	 *                its object fill was no series)
	 */
	import { count } from '@uwdata/mosaic-sql';
	import { initFjader, stackY } from '$lib';
	import { onMount } from 'svelte';
	import { ChartContainer, Frame, AxisLeft, AxisBottom, AreaMarkY } from '$lib/components';
	import { bin } from '$lib/sql/bin';
	import { attachQueryLog } from '$lib/query-engine/debug/query-log';
	import { page } from '$app/state';

	const { queryEngine, gpuCoordinator } = initFjader();
	const qlog = attachQueryLog(queryEngine);
	const t0 = performance.now();
	const now = () => Math.round((performance.now() - t0) * 10) / 10;

	/** Built once: a new array or bin would rebuild the mark. */
	const EXPAND = [stackY({ offset: 'expand' })];
	const RAW_X = page.url.searchParams.get('x') === 'raw';
	const MONTHS = RAW_X ? 'month' : bin('month', { interval: 'month' });
	const LEVELS = ['0', '1–4', '5–10', '11+'];
	const SHADES = ['#deebf7', '#9ecae1', '#4292c6', '#08519c'];
	const FILL = { field: 'level', domain: LEVELS, range: SHADES };

	let isLoaded = $state(false);
	let loadError = $state(null);
	let running = $state(false);
	let done = $state(false);
	let chartEl = $state();

	const events = [];
	const reads = [];
	const transitions = [];
	const frames = [];
	let recording = false;
	let inFlight = 0;

	// --- Reads of the area's query ----------------------------------------------
	const query = queryEngine.query.bind(queryEngine);
	queryEngine.query = async (sql, opts) => {
		const id = opts?.callerId ?? '';
		const area = id.startsWith('area') && !id.includes(':');
		if (!area) return query(sql, opts);
		const read = { sent: now(), landed: null, rows: null, inFlight: ++inFlight };
		if (recording) reads.push(read);
		try {
			const table = await query(sql, opts);
			read.rows = table.numRows;
			return table;
		} finally {
			read.landed = now();
			inFlight--;
		}
	};

	// --- Per frame ----------------------------------------------------------------
	function onFrame() {
		if (!recording) return;
		const charts = gpuCoordinator.debugCharts();
		const chart = charts.find((c) => c.layers.some((l) => String(l.markType).startsWith('areas')));
		const layer = chart?.layers.find((l) => String(l.markType).startsWith('areas'));
		const x = gpuCoordinator.debugScales().find((s) => s.type === 'time' && s.domain);
		frames.push({
			t: now(),
			x: x?.domain ?? null,
			canDraw: layer?.canDraw ?? null,
			instances: layer?.instances ?? null
		});
	}

	// --- Scripted wheel -------------------------------------------------------------
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = () => new Promise((r) => requestAnimationFrame(r));
	const foreground = () => chartEl.querySelector('svg.svg-foreground');
	const plot = () => chartEl.querySelector('rect.interaction-target').getBoundingClientRect();

	function mark(kind, label) {
		events.push({ kind, label, t: now() });
		performance.mark(`fjader:${kind}:${label}`);
	}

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

	function centre() {
		const r = plot();
		return [r.left + r.width / 2, r.top + r.height / 2];
	}

	function wheel(deltaY) {
		const [x, y] = centre();
		foreground().dispatchEvent(
			new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: x, clientY: y, deltaY })
		);
	}

	/** Enter the chart and dwell, as the wheel handler requires before it zooms. */
	async function enter() {
		const [x, y] = centre();
		pointer(foreground().closest('.chart-cell'), 'pointerenter', x, y);
		pointer(foreground(), 'pointerenter', x, y);
		await sleep(400);
	}

	/** Wheel notches, one per frame. In: deltaY < 0. */
	async function zoom(label, notches, deltaY) {
		mark('gesture', label);
		for (let i = 0; i < notches; i++) {
			wheel(deltaY);
			await frame();
		}
	}

	async function runSession() {
		running = true;
		recording = true;
		mark('start', 'session');
		await enter();
		for (let round = 1; round <= 3; round++) {
			await zoom(`in ${round}`, 12, -100);
			await zoom(`out ${round}`, 12, 100);
			mark('rest', `round ${round}`);
			await sleep(1500);
		}
		mark('end', 'session');
		recording = false;
		running = false;
		done = true;
	}

	function save() {
		qlog.download('timearea.json', { events, reads, transitions, frames });
	}

	onMount(() => {
		const offTransitions = gpuCoordinator.observeTransitions((rec) => {
			if (!recording) return;
			transitions.push({
				t: now(),
				part: rec.part,
				label: rec.label,
				snap: rec.snap,
				detail: rec.detail
			});
		});
		gpuCoordinator.addFrameCallback(onFrame);

		(async () => {
			try {
				// The /examples/frequency-bands table: stores' monthly incident counts
				// as levels, over 36 months.
				await queryEngine.exec(`
					CREATE TABLE store_months AS
					WITH stores AS (
						SELECT s AS store,
							0.15 + 14 * pow((hash(s, 'risk') % 1000000) / 1000000.0, 3) AS risk
						FROM range(1500) t(s)
					),
					months AS (
						SELECT m, (DATE '2022-01-01' + to_months(m::INT)) AS month FROM range(36) t(m)
					),
					counts AS (
						SELECT st.store, mo.month, mo.m,
							floor(
								st.risk * (1 + 0.45 * sin(2 * pi() * (mo.m + 3) / 12) - 0.012 * mo.m)
								* 2 * ((hash(st.store, mo.m, 'n') % 1000000) / 1000000.0)
							)::INT AS incidents
						FROM stores st CROSS JOIN months mo
					)
					SELECT month, store, incidents,
						CASE
							WHEN incidents = 0 THEN '0'
							WHEN incidents <= 4 THEN '1–4'
							WHEN incidents <= 10 THEN '5–10'
							ELSE '11+'
						END AS level
					FROM counts
				`);
				isLoaded = true;
			} catch (error) {
				console.error('Initialization error:', error);
				loadError = error.message;
			}
		})();

		return () => {
			offTransitions();
			gpuCoordinator.removeFrameCallback?.(onFrame);
		};
	});
</script>

{#if loadError}
	<p class="status">Error loading data: {loadError}</p>
{:else if !isLoaded}
	<p class="status">Loading...</p>
{:else}
	<div class="page">
		<p class="controls">
			<button onclick={runSession} disabled={running || done}>Run session</button>
			<button onclick={save} disabled={!done}>Save log</button>
			{#if running}<strong>Running: don't move the mouse.</strong>{/if}
			{#if done}<strong>Done: Save log, then reload for the next run.</strong>{/if}
		</p>
		<div class="panel" bind:this={chartEl}>
			<ChartContainer xLabel="month" yLabel="share of stores">
				<Frame />
				<AxisLeft tickFormat=".0%" />
				<AxisBottom />
				<AreaMarkY table="store_months" x={MONTHS} y={count()} fill={FILL} transforms={EXPAND} />
			</ChartContainer>
		</div>
	</div>
{/if}

<style>
	.page {
		padding: 16px;
		font-family:
			system-ui,
			-apple-system,
			sans-serif;
	}
	.controls {
		display: flex;
		gap: 12px;
		align-items: center;
	}
	.panel {
		height: 420px;
		max-width: 1000px;
	}
	.status {
		padding: 24px;
	}
</style>
