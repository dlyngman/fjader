<script>
	/**
	 * Raw rows on the GPU, a spike (spike.ts): the columns generated once on the
	 * GPU, a brush as a compute pass writing one bit per row, a pan or zoom as a
	 * uniform. A scripted session measures what a frame costs per phase.
	 *
	 *   ?rows=N      rows (default 1000000; 10000000 is the other case of interest)
	 *   ?mode=       full     every row a blended dot, as Dots draws today (default)
	 *                density  rows counted per grid cell, one fullscreen draw
	 *                rep      one row per grid cell (the highest index), a dot each
	 *                cull     the rows that can show, each its own dot (spike.ts)
	 *   ?k=N         cull: rows kept a cell (default 3)
	 *   ?cell=N      grid cell edge in device pixels (default 1 for density, 2 for
	 *                rep, one CSS pixel for cull)
	 *   ?r=N         dot radius in CSS pixels (default 1.5)
	 *   ?alpha=N     dot opacity (default 0.5)
	 *   ?msaa=1      no multisampling (default 4, as the library draws)
	 *   ?color=      one (default), cat (12 categories), value (a ramp)
	 *   ?select=     dim (default: unselected rows grey), filter (not drawn)
	 *   ?data=       clustered (default: six clusters), uniform
	 *   ?compare=1   cull against every row, the same rows and state: flip
	 *                between them and their difference, and count the pixels
	 *                that differ (Compare, Save comparison). No session.
	 *
	 * Run session, wait for the table, Save log (rawrows-<variant>.json in
	 * Downloads). One run per page load. Keep the window as it is between runs
	 * you compare.
	 *
	 * The session, in phases, every frame drawn:
	 *   draw     2 s, nothing changes: the cost of a redraw
	 *   pan      3 s, the view slides: the grid is rebuilt per frame (density, rep)
	 *   zoom     3 s, in to 8x and back
	 *   brush    3 s, a 1D brush sweeps another column: the mask is rewritten per frame
	 *   brush2d  3 s, a rectangle on x and y sweeps, with 6 of 12 categories kept
	 *   end      1 s
	 *
	 * Per frame: the interval, the main-thread time to encode and submit, and
	 * the GPU time of each pass (timestamp queries).
	 */
	import { onMount, onDestroy } from 'svelte';
	import { page } from '$app/state';
	import { Spike } from './spike';

	const params = page.url.searchParams;
	const ROWS = Math.max(1000, Math.round(Number(params.get('rows')) || 1_000_000));
	const MODES = ['full', 'density', 'rep', 'cull'];
	const COMPARE = params.get('compare') === '1';
	const MODE = COMPARE ? 'cull' : MODES.includes(params.get('mode')) ? params.get('mode') : 'full';
	const K = Math.max(1, Math.min(8, Math.round(Number(params.get('k')) || 3)));
	const DPR = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1;
	const CELL = Math.max(
		1,
		Math.round(Number(params.get('cell')) || (MODE === 'rep' ? 2 : MODE === 'cull' ? DPR : 1))
	);
	const RADIUS = Number(params.get('r')) || 1.5;
	const ALPHA = Number(params.get('alpha')) || 0.5;
	const MSAA = params.get('msaa') === '1' ? 1 : 4;
	const COLOR = ['cat', 'value'].includes(params.get('color')) ? params.get('color') : 'one';
	const SELECT = params.get('select') === 'filter' ? 'filter' : 'dim';
	const DATA = params.get('data') === 'uniform' ? 'uniform' : 'clustered';
	const VARIANT = `${ROWS >= 1e6 ? `${ROWS / 1e6}m` : ROWS}-${COMPARE ? `compare-${MODE}` : MODE}${
		MODE === 'cull' ? `-k${K}` : ''
	}${
		params.has('cell') ? `-cell${CELL}` : ''
	}${MSAA === 1 ? '-msaa1' : ''}${COLOR !== 'one' ? `-${COLOR}` : ''}${
		SELECT === 'filter' ? '-filter' : ''
	}${DATA === 'uniform' ? '-uniform' : ''}`;

	const WIDTH = 1200;
	const HEIGHT = 750;

	/** @type {HTMLCanvasElement} */
	let canvas = $state();
	// ?compare=1: every row on its own canvas and device, and their difference.
	/** @type {HTMLCanvasElement} */
	let fullCanvas = $state();
	/** @type {HTMLCanvasElement} */
	let diffCanvas = $state();
	/** @type {Spike | null} */
	let fullSpike = $state.raw(null);
	let shown = $state('cull');
	let comparing = $state(false);
	let comparison = $state(null);
	let viewing = $state('draw');
	/** @type {Spike | null} */
	let spike = $state.raw(null);
	let ready = $state(false);
	let running = $state(false);
	let done = $state(false);
	let error = $state('');
	let summary = $state(null);
	let adapterInfo = $state('');
	let raf = 0;

	const SESSION = [
		['draw', 2000],
		['pan', 3000],
		['zoom', 3000],
		['brush', 3000],
		['brush2d', 3000],
		['end', 1000]
	];

	// One state object, rewritten per frame: the session allocates nothing.
	const frameState = { view: [0, 1, 0, 1], brush: null, rect: null, categories: null };
	const brush = [0, 1];
	const rect = [0, 1, 0, 1];

	/** The phase at `t` ms into the session and its state, or null past the end. */
	function at(t) {
		let start = 0;
		for (const [name, length] of SESSION) {
			if (t < start + length) {
				const u = (t - start) / length;
				frameState.view[0] = 0;
				frameState.view[1] = 1;
				frameState.view[2] = 0;
				frameState.view[3] = 1;
				frameState.brush = null;
				frameState.rect = null;
				frameState.categories = null;
				if (name === 'pan') {
					// Slightly zoomed, so there is somewhere to slide to.
					const s = 1.25;
					frameState.view[0] = 0.1 + 0.1 * Math.sin(2 * Math.PI * u);
					frameState.view[1] = s;
					frameState.view[2] = 0.1;
					frameState.view[3] = s;
				} else if (name === 'zoom') {
					const s = Math.exp(Math.sin(Math.PI * u) * Math.log(8));
					frameState.view[0] = 0.5 - 0.5 / s;
					frameState.view[1] = s;
					frameState.view[2] = 0.5 - 0.5 / s;
					frameState.view[3] = s;
				} else if (name === 'brush') {
					brush[0] = 0.8 * u;
					brush[1] = brush[0] + 0.2;
					frameState.brush = brush;
				} else if (name === 'brush2d') {
					rect[0] = 0.7 * u;
					rect[1] = rect[0] + 0.3;
					rect[2] = 0.2;
					rect[3] = 0.8;
					frameState.rect = rect;
					frameState.categories = 0x555;
				}
				return name;
			}
			start += length;
		}
		return null;
	}

	/** The display's frame interval: the median of 60 frames in which nothing is drawn. */
	function measureCadence() {
		return new Promise((resolve) => {
			const dts = [];
			let last = 0;
			const tick = (ts) => {
				if (last) dts.push(ts - last);
				last = ts;
				if (dts.length < 60) raf = requestAnimationFrame(tick);
				else resolve(dts.sort((a, b) => a - b)[30]);
			};
			raf = requestAnimationFrame(tick);
		});
	}

	// --- ?compare=1 --------------------------------------------------------------

	const COMPARE_STATES = ['draw', 'pan', 'zoom', 'brush', 'brush2d'];

	/** `frameState` at the middle of a session phase. */
	function stateAt(name) {
		let start = 0;
		for (const [phase, length] of SESSION) {
			if (phase === name) {
				at(start + length / 2);
				return;
			}
			start += length;
		}
	}

	/**
	 * How two snapshots differ, by each pixel's largest channel difference
	 * (colour channels: the fourth byte is opacity, the same for both).
	 */
	function diffStats(a, b) {
		const pixels = a.length / 4;
		let over2 = 0;
		let over16 = 0;
		let over64 = 0;
		let max = 0;
		let sum = 0;
		for (let i = 0; i < a.length; i += 4) {
			const d = Math.max(
				Math.abs(a[i] - b[i]),
				Math.abs(a[i + 1] - b[i + 1]),
				Math.abs(a[i + 2] - b[i + 2])
			);
			if (d > 2) over2++;
			if (d > 16) over16++;
			if (d > 64) over64++;
			if (d > max) max = d;
			sum += d;
		}
		const pct = (n) => +((100 * n) / pixels).toFixed(4);
		return {
			pixels,
			over2Pct: pct(over2),
			over16Pct: pct(over16),
			over64Pct: pct(over64),
			max,
			mean: +(sum / pixels).toFixed(4)
		};
	}

	/** The difference as an image: every row in light grey, differing pixels in red by how much. */
	function drawDiff(a, b) {
		const w = diffCanvas.width;
		const h = diffCanvas.height;
		const image = new ImageData(w, h);
		const out = image.data;
		const bgra = fullSpike.format.startsWith('bgra');
		for (let i = 0; i < a.length; i += 4) {
			const d = Math.max(
				Math.abs(a[i] - b[i]),
				Math.abs(a[i + 1] - b[i + 1]),
				Math.abs(a[i + 2] - b[i + 2])
			);
			if (d > 2) {
				const k = Math.max(0, 255 - d * 4);
				out[i] = 255;
				out[i + 1] = k;
				out[i + 2] = k;
			} else {
				const r = a[bgra ? i + 2 : i];
				const g = a[i + 1];
				const bl = a[bgra ? i : i + 2];
				const l = 192 + (0.299 * r + 0.587 * g + 0.114 * bl) / 4;
				out[i] = l;
				out[i + 1] = l;
				out[i + 2] = l;
			}
			out[i + 3] = 255;
		}
		diffCanvas.getContext('2d').putImageData(image, 0, 0);
	}

	/** Both canvases and the difference at a state's middle. */
	async function view(name) {
		viewing = name;
		stateAt(name);
		const a = await fullSpike.snapshot(frameState);
		const b = await spike.snapshot(frameState);
		drawDiff(a, b);
		const ts = performance.now();
		fullSpike.frame(ts, 'view', frameState);
		spike.frame(ts, 'view', frameState);
	}

	async function compare() {
		comparing = true;
		const rows = [];
		for (const name of COMPARE_STATES) {
			stateAt(name);
			const a = await fullSpike.snapshot(frameState);
			const b = await spike.snapshot(frameState, true);
			// The same state binned again: whether cull draws one image.
			const again = await spike.snapshot(frameState, true);
			rows.push({
				state: name,
				vsEveryRow: diffStats(a, b),
				binnedAgain: diffStats(b, again)
			});
			comparison = { rows: [...rows] };
		}
		comparing = false;
		await view(viewing);
	}

	function saveComparison() {
		const blob = new Blob(
			[
				JSON.stringify({
					variant: VARIANT,
					params: Object.fromEntries(params),
					options: spike.options,
					grid: { w: spike.gridW, h: spike.gridH },
					bytes: spike.bytes,
					canvas: { w: canvas.width, h: canvas.height },
					viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
					userAgent: navigator.userAgent,
					adapter: adapterInfo,
					comparison
				})
			],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = `rawrows-${VARIANT}.json`;
		a.click();
		URL.revokeObjectURL(a.href);
	}

	async function runSession() {
		running = true;
		const cadence = await measureCadence();
		spike.reset();
		let t0 = 0;
		let last = '';
		const tick = (ts) => {
			if (!t0) {
				t0 = ts;
				performance.mark(`fjader:session:${VARIANT}`);
			}
			const name = at(ts - t0);
			if (name === null) {
				performance.mark(`fjader:end:${VARIANT}`);
				summary = spike.summarize(cadence);
				running = false;
				done = true;
				return;
			}
			if (name !== last) {
				performance.mark(`fjader:phase:${name}`);
				last = name;
			}
			spike.frame(ts, name, frameState);
			raf = requestAnimationFrame(tick);
		};
		raf = requestAnimationFrame(tick);
	}

	function save() {
		const blob = new Blob(
			[
				JSON.stringify({
					variant: VARIANT,
					params: Object.fromEntries(params),
					options: spike.options,
					grid: { w: spike.gridW, h: spike.gridH },
					bytes: spike.bytes,
					canvas: { w: canvas.width, h: canvas.height },
					viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
					userAgent: navigator.userAgent,
					adapter: adapterInfo,
					timed: spike.timed,
					summary,
					frames: spike.toJSON()
				})
			],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = `rawrows-${VARIANT}.json`;
		a.click();
		URL.revokeObjectURL(a.href);
	}

	onMount(async () => {
		try {
			const dpr = devicePixelRatio || 1;
			const options = {
				rows: ROWS,
				mode: MODE,
				cell: CELL,
				radius: RADIUS * dpr,
				alpha: ALPHA,
				msaa: MSAA,
				color: COLOR,
				select: SELECT,
				data: DATA,
				k: K
			};
			for (const c of COMPARE ? [canvas, fullCanvas, diffCanvas] : [canvas]) {
				c.width = Math.round(WIDTH * dpr);
				c.height = Math.round(HEIGHT * dpr);
			}
			spike = await Spike.create(canvas, options);
			// The same rows (the generator is seeded by the row's index) drawn every row.
			if (COMPARE) fullSpike = await Spike.create(fullCanvas, { ...options, mode: 'full' });
			const info = spike.device.adapterInfo;
			adapterInfo = info ? `${info.vendor} ${info.architecture} ${info.description}`.trim() : '';
			// One frame, so the page shows the data before the session.
			at(0);
			if (COMPARE) await view('draw');
			else requestAnimationFrame((ts) => spike.frame(ts, 'draw', frameState));
			ready = true;
		} catch (e) {
			error = e.message;
		}
	});

	onDestroy(() => {
		// Runs on the server too, where there is no frame to cancel.
		if (raf) cancelAnimationFrame(raf);
		spike?.destroy();
		fullSpike?.destroy();
	});

	const fmt = (v, d = 2) => (v == null || Number.isNaN(v) ? '–' : v.toFixed(d));
	const mb = (bytes) => (bytes / 1e6).toFixed(1);
</script>

<svelte:head><title>Raw rows on the GPU</title></svelte:head>

<div class="page">
	<header>
		<strong>Raw rows on the GPU</strong>
		<span class="variant">{VARIANT}</span>
		{#if COMPARE}
			<button disabled={!ready || comparing} onclick={compare}>
				{comparing ? 'comparing…' : 'Compare'}
			</button>
			<button disabled={!comparison || comparing} onclick={saveComparison}>Save comparison</button>
		{:else}
			<button disabled={!ready || running || done} onclick={runSession}>
				{running ? 'running…' : done ? 'done (reload to rerun)' : 'Run session'}
			</button>
			<button disabled={!done} onclick={save}>Save log</button>
		{/if}
		{#if error}<span class="error">{error}</span>{/if}
		{#if !ready && !error}<span class="note">generating {ROWS.toLocaleString()} rows…</span>{/if}
	</header>

	{#if COMPARE}
		<div class="flip">
			<span>Show:</span>
			<button class:on={shown === 'full'} onclick={() => (shown = 'full')}>every row</button>
			<button class:on={shown === 'cull'} onclick={() => (shown = 'cull')}>{MODE}</button>
			<button class:on={shown === 'diff'} onclick={() => (shown = 'diff')}>difference</button>
			<span>at:</span>
			{#each COMPARE_STATES as name (name)}
				<button
					class:on={viewing === name}
					disabled={!ready || comparing}
					onclick={() => view(name)}>{name}</button
				>
			{/each}
		</div>
		<div class="stack" style:width="{WIDTH}px" style:height="{HEIGHT}px">
			<canvas bind:this={fullCanvas} class:front={shown === 'full'}></canvas>
			<canvas bind:this={canvas} class:front={shown === 'cull'}></canvas>
			<canvas bind:this={diffCanvas} class:front={shown === 'diff'}></canvas>
		</div>
	{:else}
		<canvas bind:this={canvas} style:width="{WIDTH}px" style:height="{HEIGHT}px"></canvas>
	{/if}

	{#if ready && spike}
		<p class="note">
			{ROWS.toLocaleString()} rows, mode {MODE}, canvas {canvas.width}×{canvas.height}
			{#if MODE !== 'full'}, grid {spike.gridW}×{spike.gridH} (cell {CELL} px){/if}. On the GPU:
			columns {mb(spike.bytes.columns)} MB, mask {mb(spike.bytes.mask)} MB, grid {mb(
				spike.bytes.grid
			)} MB, multisample target {mb(spike.bytes.msaa)} MB.
			{#if !spike.timed}No timestamp queries on this device: GPU times are missing.{/if}
		</p>
	{/if}

	{#if comparison}
		<table>
			<thead>
				<tr>
					<th>state</th>
					<th>differ &gt;2</th>
					<th>&gt;16</th>
					<th>&gt;64</th>
					<th>max</th>
					<th>mean</th>
					<th>binned again: differ &gt;2</th>
					<th>max</th>
				</tr>
			</thead>
			<tbody>
				{#each comparison.rows as row (row.state)}
					<tr>
						<td>{row.state}</td>
						<td>{fmt(row.vsEveryRow.over2Pct, 3)}%</td>
						<td>{fmt(row.vsEveryRow.over16Pct, 3)}%</td>
						<td>{fmt(row.vsEveryRow.over64Pct, 3)}%</td>
						<td>{row.vsEveryRow.max}</td>
						<td>{fmt(row.vsEveryRow.mean, 3)}</td>
						<td>{fmt(row.binnedAgain.over2Pct, 3)}%</td>
						<td>{row.binnedAgain.max}</td>
					</tr>
				{/each}
			</tbody>
		</table>
		<p class="note">
			Pixels of the canvas whose largest colour channel differs from every row's by more than 2, 16,
			64 (of 255), at the middle of each session phase. "Binned again": cull drawn twice in the same
			state, binned each time: it draws kept rows in row order, so the two should be the same.
		</p>
	{/if}

	{#if summary}
		<table>
			<thead>
				<tr>
					<th>phase</th>
					<th>frames</th>
					<th>dt p50</th>
					<th>dt p95</th>
					<th>dt max</th>
					<th>dropped</th>
					<th>encode p50</th>
					<th>encode p95</th>
					<th>mask p50</th>
					<th>bin p50</th>
					<th>render p50</th>
					<th>GPU total p50</th>
					<th>GPU total p95</th>
					<th>GPU total max</th>
				</tr>
			</thead>
			<tbody>
				{#each summary.phases as p (p.phase)}
					<tr>
						<td>{p.phase}</td>
						<td>{p.frames}</td>
						<td>{fmt(p.dtP50, 1)}</td>
						<td>{fmt(p.dtP95, 1)}</td>
						<td>{fmt(p.dtMax, 1)}</td>
						<td class:bad={p.droppedPct > 5}>{fmt(p.droppedPct, 0)}%</td>
						<td>{fmt(p.encodeP50)}</td>
						<td>{fmt(p.encodeP95)}</td>
						<td>{fmt(p.gpu?.mask.p50)}</td>
						<td>{fmt(p.gpu?.bin.p50)}</td>
						<td>{fmt(p.gpu?.render.p50)}</td>
						<td>{fmt(p.gpu?.total.p50)}</td>
						<td>{fmt(p.gpu?.total.p95)}</td>
						<td>{fmt(p.gpu?.total.max)}</td>
					</tr>
				{/each}
			</tbody>
		</table>
		<p class="note">
			ms. Cadence {fmt(summary.cadence)} ms (the display's, measured before the session with nothing
			drawn). encode = main thread, one frame's commands and submit. mask, bin, render = GPU time of
			each pass (timestamp queries); a pass that did not run counts 0.
		</p>
	{/if}
</div>

<style>
	.page {
		padding: 12px;
		font:
			13px/1.4 system-ui,
			sans-serif;
	}
	header {
		display: flex;
		gap: 12px;
		align-items: center;
		margin-bottom: 8px;
	}
	.variant {
		font-family: ui-monospace, monospace;
		color: #666;
	}
	canvas {
		display: block;
		border: 1px solid #ccc;
	}
	.flip {
		display: flex;
		gap: 6px;
		align-items: center;
		margin-bottom: 6px;
	}
	.flip .on {
		font-weight: 600;
		outline: 2px solid #4e79a7;
	}
	.stack {
		position: relative;
	}
	.stack canvas {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		opacity: 0;
	}
	.stack canvas.front {
		opacity: 1;
	}
	table {
		border-collapse: collapse;
		margin-top: 10px;
		font-variant-numeric: tabular-nums;
	}
	th,
	td {
		padding: 2px 8px;
		text-align: right;
		border-bottom: 1px solid #eee;
	}
	th:first-child,
	td:first-child {
		text-align: left;
	}
	.note {
		color: #666;
		max-width: 1200px;
	}
	.error,
	.bad {
		color: #b00;
	}
</style>
