<script>
	/**
	 * Decimated lines: 100K points in three series, drawn decimating, raw, and
	 * by the default.
	 *
	 * Run session measures what a frame costs while the first chart (decimating)
	 * is hovered, panned and zoomed, with the dashboard's frame probe
	 * (../dashboard-30/frame-probe.ts): per frame the interval, the main-thread
	 * work, the GPU time per submit and the WebGPU objects made. Saves
	 * m4-session.json to Downloads when it ends, in the shape
	 * scripts/measure/dash30.py reads. One run per page load; don't move the
	 * mouse while it runs; same window for runs you compare.
	 *
	 * The session, in phases:
	 *   idle      1.5 s, nothing happening: the display's cadence
	 *   hover     3 s, the pointer crossing the plot: the chart may redraw, x
	 *             does not move
	 *   pan       3 s, a drag in the x axis margin, there and back
	 *   zoom      wheel in and out in the same margin
	 *   pan-y     3 s, a drag in the y axis margin, there and back: the chart
	 *             redraws on every frame and x does not move, so the
	 *             decimator has nothing new to bin
	 *   idle-end  1 s
	 *
	 * Options, for what a raw line's density counts cost (DensityHost sends a
	 * COUNT(*) over the view 150 ms after x moves):
	 *   ?chart=auto  the default chart alone (its density decides decimation
	 *                and auto-dots), driven by the session; without it the
	 *                three charts, the first driven, as before
	 *   ?rows=N      the table's rows, in three series (default 100000; 2e6
	 *                is read too). The rows are made by range(), and their
	 *                noise by hash(): the same rows on every load. 10M may run
	 *                out of WASM memory: a raw line holds every row.
	 *   ?m4split=1   each M4 dispatch in a compute pass of its own
	 *                (GPUCoordinator.m4SplitPasses), labelled m4:init, m4:bin,
	 *                m4:minmax, m4:plan, m4:scan, m4:emit, m4:pass-xy,
	 *                m4:pass-sc, so
	 *                the probe's pass timestamps time them apart
	 *                (scripts/measure/m4passes.py). The pass boundaries cost
	 *                something of their own: compare the total with a run
	 *                without it. The log is saved with -split in its name.
	 *   ?deep=1      (implies ?chart=auto) the session runs zoomed in past the
	 *                decimation threshold:
	 *                before it starts (and before the probe does), x is zoomed
	 *                in at the plot's middle until a series' rows in view are
	 *                no more than four a bin (the GPU's rule: passthrough),
	 *                then four notches further, so
	 *                the zoom phase's way back stays under the threshold. The
	 *                phases are the same, there. The log's `deep` says how many
	 *                notches it took and whether passthrough was reached; saved
	 *                with -deep in its name.
	 *   ?curve=NAME  the default chart drawn with that curve (monotone,
	 *                catmull-rom, …): with ?capture=1, a curve's tangents at
	 *                the view's edges are in the net. Saved with -NAME in the
	 *                captures' name.
	 *   ?decimate=true|false  the default chart forced to decimate, or raw:
	 *                with ?capture=1, whether the two draw the same pixels
	 *   ?capture=1   adds "Save captures": the capture net (../capture-net.js)
	 *                under the decimator; implies ?chart=auto. The line at
	 *                rest in five states: load (whole extent), zoom-9x,
	 *                panned, zoom-80x (meant to be deep enough that 100K rows
	 *                pass through undecimated while 2M stay decimated),
	 *                zoom-deep (about 780×: 2M rows pass through too). The
	 *                saved `states` say whether each should pass through by
	 *                the GPU's rule, from the drawn x domain; `domains` hold
	 *                each state's drawn domains. Saved
	 *                as captures-m4-auto-<rows>.json, for
	 *                scripts/measure/captures.py to compare two builds with:
	 *                a decimator change that should draw the same pixels.
	 * The log then also holds every statement the engine sent during the
	 * session (`statements`, with each count query's caller: the mark),
	 * the phases' spans (`windows`, for qlog.py --window), and each density
	 * decision that flipped dots (`lod` events: dot radius, rows and density
	 * in view; lod.onLODChange fires on a flip only; M4's decision is the
	 * GPU's, per frame, and not reported). A count's own decision lands as its statement ends: the count
	 * is applied as it returns. Saved as m4-session-<chart>-<rows>[-split].json.
	 *
	 * The zoom phase zooms about 9× and back: at 2M rows it stays in the
	 * dense regime, so decimation and dots do not flip; each settle still
	 * counts, which is what is measured.
	 */
	import { initFjader } from '$lib';
	import { onDestroy, onMount, tick } from 'svelte';
	import MainView from './MainView.svelte';
	import { FrameProbe } from '../dashboard-30/frame-probe';
	import { attachQueryLog } from '$lib/query-engine/debug/query-log';
	import { captureCases, saveCaptures, scaleDomains } from '../capture-net.js';
	const { queryEngine, gpuCoordinator, scaleRegistry } = initFjader();
	const qlog = attachQueryLog(queryEngine);

	const search = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
	/** ?capture=1: the capture net; the canvases must read back, set before any chart mounts. */
	const CAPTURE = search?.get('capture') === '1';
	if (CAPTURE) gpuCoordinator.readbackEnabled = true;
	/** ?deep=1: the session past the decimation threshold. */
	const deep = search?.get('deep') === '1';
	/**
	 * ?chart=auto: the default chart alone. The capture net and ?deep=1 imply it: they drive the
	 * first chart and read the default chart's decisions, the same chart only when it is the only
	 * one.
	 */
	const only = CAPTURE || deep || search?.get('chart') === 'auto' ? 'auto' : null;
	/** ?rows=N: the table's rows, in three series. */
	const rows = Math.max(3, Math.round(Number(search?.get('rows') ?? 100_000)) || 100_000);
	const perSeries = Math.ceil(rows / 3);
	/** ?m4split=1: each M4 dispatch timed apart, set before any chart mounts. */
	const m4split = search?.get('m4split') === '1';
	/** ?curve=NAME: the default chart's curve (monotone, catmull-rom, …). */
	const curve = search?.get('curve') ?? undefined;
	/**
	 * ?decimate=true|false: the default chart forced to decimate, or drawn
	 * raw (no decimator): with ?capture=1, a capture of each says whether
	 * the two draw the same pixels, which M4 choosing between them per frame
	 * relies on. Saved with -decimate-<value> in the captures' name.
	 */
	const decimateParam = search?.get('decimate');
	const decimate = decimateParam === 'true' ? true : decimateParam === 'false' ? false : undefined;
	gpuCoordinator.m4SplitPasses = m4split;
	/** The rows the table holds: three whole series, so up to two more than asked. */
	const tableRows = perSeries * 3;
	let isLoaded = $state(false);
	let loadError = $state(null);

	/** @type {FrameProbe | null} */
	let probe = null;
	let probeReady = $state(false);
	let running = $state(false);
	let done = $state(false);
	const events = [];

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
	const chart = () => document.querySelector('.chart-wrapper');
	const foreground = () => chart().querySelector('svg.svg-foreground');
	const plotRect = () => chart().querySelector('rect.interaction-target').getBoundingClientRect();
	const moveType =
		typeof window !== 'undefined' && 'onpointerrawupdate' in window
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

	/** Each density decision of the default chart while the session runs (lod.onLODChange). */
	function onLODChange(state) {
		if (!running) return;
		events.push({
			kind: 'lod',
			t: performance.now(),
			dotRadius: state.dotRadius,
			visibleCount: state.visibleCount,
			density: state.density
		});
	}

	function phase(name) {
		probe.setPhase(name);
		performance.mark(`fjader:phase:${name}`);
		events.push({ kind: 'phase', label: name, t: performance.now() });
	}

	/** Moves along `path(t)` → [x, y] for `ms`, one per frame, with `buttons` held. */
	async function sweep(path, ms, buttons) {
		const svg = foreground();
		const start = performance.now();
		for (;;) {
			await frame();
			const t = Math.min(1, (performance.now() - start) / ms);
			const [x, y] = path(t);
			pointer(svg, moveType, x, y, buttons);
			if (t >= 1) break;
		}
	}

	async function runSession() {
		running = true;
		// A synthetic pointer id has no active pointer: capture throws.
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
		// The real pointer out of it: a hover of its own would redraw the charts.
		const pointerEvents = document.body.style.pointerEvents;
		document.body.style.pointerEvents = 'none';
		try {
			chart().scrollIntoView({ block: 'center' });
			await sleep(500);
			const r = plotRect();
			const at = (f) => r.left + r.width * f;
			const there = (t) => (t < 0.5 ? t * 2 : 2 - t * 2);
			const svg = foreground();
			const margin = r.bottom + 10;
			const middle = r.top + r.height / 2;

			if (deep) deepResult = await zoomPastThreshold(svg, at(0.5), margin, r);

			// The session's statements only, from here.
			qlog.reset();
			probe.start();
			performance.mark('fjader:session:m4');
			phase('idle');
			await sleep(1500);

			pointer(svg.closest('.chart-cell') ?? svg, 'pointerenter', at(0.2), middle);
			pointer(svg, 'pointerenter', at(0.2), middle);
			phase('hover');
			await sweep((t) => [at(0.2 + 0.6 * there(t)), middle], 3000, 0);
			await sleep(300);

			phase('pan');
			pointer(svg, moveType, at(0.3), margin, 0);
			// The handlers act on a pointer that has dwelt.
			await sleep(400);
			pointer(svg, 'pointerdown', at(0.3), margin, 1);
			await sweep((t) => [at(0.3 + 0.4 * there(t)), margin], 3000, 1);
			pointer(svg, 'pointerup', at(0.3), margin, 0);
			await sleep(500);

			phase('zoom');
			for (const deltaY of [-100, 100]) {
				for (let i = 0; i < 10; i++) {
					svg.dispatchEvent(
						new WheelEvent('wheel', {
							bubbles: true,
							cancelable: true,
							clientX: at(0.5),
							clientY: margin,
							deltaY
						})
					);
					await sleep(60);
				}
				await sleep(700);
			}
			phase('pan-y');
			const left = r.left - 10;
			const up = (f) => r.top + r.height * f;
			pointer(svg, moveType, left, up(0.4), 0);
			await sleep(400);
			pointer(svg, 'pointerdown', left, up(0.4), 1);
			await sweep((t) => [left, up(0.4 + 0.2 * there(t))], 3000, 1);
			pointer(svg, 'pointerup', left, up(0.4), 0);
			await sleep(500);

			pointer(svg, 'pointerleave', r.right + 1, r.top - 1);
			pointer(svg.closest('.chart-cell') ?? svg, 'pointerleave', r.right + 1, r.top - 1);

			phase('idle-end');
			await sleep(1000);
			performance.mark('fjader:end:m4');
			events.push({ kind: 'end', t: performance.now() });
		} finally {
			probe.stop();
			Element.prototype.setPointerCapture = capture;
			Element.prototype.releasePointerCapture = release;
			document.body.style.pointerEvents = pointerEvents;
			running = false;
			done = true;
		}
		const blob = new Blob(
			[
				JSON.stringify({
					variant: 'm4',
					params: { chart: only ?? 'all', rows, tableRows, m4split, deep },
					deep: deepResult,
					statements: qlog.statements,
					windows: phaseWindows(),
					viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
					userAgent: navigator.userAgent,
					events,
					summary: probe.summarize('idle'),
					probe: probe.toJSON()
				})
			],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = savedAs;
		a.click();
		URL.revokeObjectURL(a.href);
	}

	const savedAs = `m4-session-${only ?? 'all'}-${rows}${m4split ? '-split' : ''}${deep ? '-deep' : ''}.json`;

	/** ?deep=1: what the zoom past the threshold took, saved with the log. */
	let deepResult = null;

	/**
	 * Zoom x in at `x` in the x axis margin, a batch of notches at a time, until
	 * the default chart's density decision says passthrough (its count lands
	 * 150 ms after x settles), then `extra` notches further. Gives up after
	 * `maxNotches`: the log then says passthrough was not reached.
	 */
	async function zoomPastThreshold(svg, x, y, r, extra = 4, maxNotches = 80) {
		const wheel = async (n) => {
			for (let i = 0; i < n; i++) {
				svg.dispatchEvent(
					new WheelEvent('wheel', {
						bubbles: true,
						cancelable: true,
						clientX: x,
						clientY: y,
						deltaY: -100
					})
				);
				await sleep(60);
			}
		};
		pointer(svg.closest('.chart-cell') ?? svg, 'pointerenter', x, y);
		pointer(svg, 'pointerenter', x, y);
		// The wheel handler zooms only after the pointer has dwelt.
		await sleep(400);
		let notches = 0;
		while (!passThrough().passes && notches < maxNotches) {
			await wheel(5);
			notches += 5;
			await sleep(800);
		}
		const reached = passThrough().passes;
		if (reached) {
			await wheel(extra);
			notches += extra;
			await sleep(1000);
		}
		pointer(svg, 'pointerleave', r.right + 1, r.top - 1);
		pointer(svg.closest('.chart-cell') ?? svg, 'pointerleave', r.right + 1, r.top - 1);
		await sleep(300);
		return { notches, reached, ...passThrough() };
	}

	/**
	 * Whether the default chart should pass its rows through, by the GPU's
	 * rule (a series' rows in view no more than four a bin, a bin a device
	 * pixel), estimated from the x domain as drawn: the rows are even in x,
	 * over 0 to 33.333. An estimate near the threshold: the GPU's decision is
	 * not read back.
	 */
	function passThrough() {
		const x = scaleDomains(scaleRegistry, '').find((d) => d.name === '"dense_timeseries"."x"');
		if (!x) return { passes: false, seriesRowsInView: null, bins: null };
		const width = Math.abs(x.current[1] - x.current[0]);
		const seriesRowsInView = Math.round((perSeries * width) / 33.333);
		const bins = Math.ceil(plotRect().width * devicePixelRatio);
		return { passes: seriesRowsInView <= 4 * bins, seriesRowsInView, bins };
	}

	// --- Captures (?capture=1) -------------------------------------------------

	/** The state being captured, for the button; '' when not capturing. */
	let capturing = $state('');
	const capturedAs = `captures-m4-${only ?? 'all'}-${rows}${curve ? `-${curve}` : ''}${decimate === undefined ? '' : `-decimate-${decimate}`}.json`;

	/**
	 * Run `fn` with dispatched pointer events taking the place of the real one:
	 * a synthetic id has no active pointer (capture throws), and the real
	 * pointer is kept out (a hover of its own would redraw the charts).
	 */
	async function withSyntheticPointer(fn) {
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
		const pointerEvents = document.body.style.pointerEvents;
		document.body.style.pointerEvents = 'none';
		try {
			await fn();
		} finally {
			Element.prototype.setPointerCapture = capture;
			Element.prototype.releasePointerCapture = release;
			document.body.style.pointerEvents = pointerEvents;
		}
	}

	async function captureSession() {
		running = true;
		const out = [];
		const states = [];
		/** Each state's continuous domains at rest, beside the pixels. */
		const domains = [];
		const cases = () => [...document.querySelectorAll('.chart-wrapper')];
		const shoot = async (state) => {
			capturing = state;
			// The decimation and the travel to the new view, at rest.
			await sleep(1500);
			await captureCases(gpuCoordinator, state, cases(), out);
			states.push({ state, ...passThrough() });
			domains.push(...scaleDomains(scaleRegistry, state));
		};
		try {
			await withSyntheticPointer(async () => {
				chart().scrollIntoView({ block: 'center' });
				await sleep(500);
				await shoot('load');
				const r = plotRect();
				const at = (f) => r.left + r.width * f;
				const svg = foreground();
				const margin = r.bottom + 10;
				pointer(svg.closest('.chart-cell') ?? svg, 'pointerenter', at(0.5), margin);
				pointer(svg, 'pointerenter', at(0.5), margin);
				// The wheel handler zooms only after the pointer has dwelt.
				await sleep(400);
				const zoom = async (notches) => {
					for (let i = 0; i < notches; i++) {
						svg.dispatchEvent(
							new WheelEvent('wheel', {
								bubbles: true,
								cancelable: true,
								clientX: at(0.5),
								clientY: margin,
								deltaY: -100
							})
						);
						await sleep(60);
					}
				};
				await zoom(10);
				await shoot('zoom-9x');
				// A drag in the x margin, a fifth of the plot to the left.
				pointer(svg, moveType, at(0.5), margin, 0);
				await sleep(400);
				pointer(svg, 'pointerdown', at(0.5), margin, 1);
				await sweep((t) => [at(0.5 - 0.2 * t), margin], 600, 1);
				pointer(svg, 'pointerup', at(0.3), margin, 0);
				await shoot('panned');
				await zoom(10);
				await shoot('zoom-80x');
				// About 780×: past the threshold at 2M rows too (near 300×), so a
				// run at each size covers passthrough as well.
				await zoom(10);
				await shoot('zoom-deep');
				pointer(svg, 'pointerleave', r.right + 1, r.top - 1);
				pointer(svg.closest('.chart-cell') ?? svg, 'pointerleave', r.right + 1, r.top - 1);
			});
			saveCaptures('m4-decimation', capturedAs, out, {
				params: { chart: only ?? 'all', rows, tableRows, curve: curve ?? null },
				states,
				domains
			});
		} finally {
			capturing = '';
			running = false;
			done = true;
		}
	}

	/**
	 * Each phase's span, { start, end } in performance.now() ms, as the other
	 * pages write it (qlog.py --window): the next phase's start ends it.
	 */
	function phaseWindows() {
		const marks = events.filter((e) => e.kind === 'phase' || e.kind === 'end');
		const windows = {};
		for (let i = 0; i < marks.length - 1; i++) {
			if (marks[i].kind === 'phase') {
				windows[marks[i].label] = { start: marks[i].t, end: marks[i + 1].t };
			}
		}
		return windows;
	}

	onDestroy(() => {
		probe?.destroy();
		qlog.detach();
	});

	onMount(async () => {
		try {
			// A dense time series in three series, made by range() (vectorised:
			// WITH RECURSIVE stalls at millions of rows), its noise by hash(),
			// so every load has the same rows. x spans 0 to 33.3 whatever the
			// rows, so the waves keep their shape as the rows grow.
			const step = 33.333 / perSeries;
			await queryEngine.exec(`
				CREATE TABLE dense_timeseries AS
				WITH series AS (
					SELECT * FROM (VALUES ('Series A', 0, 0.0), ('Series B', 1, 2.094), ('Series C', 2, 4.189))
						AS t(name, series_id, phase)
				)
				SELECT
					s.name AS series,
					p.idx * ${step} AS x,
					s.series_id * 2.0
						+ sin(p.idx * ${step} * 10 + s.phase)
						+ 0.5 * sin(p.idx * ${step} * 50)
						+ 0.1 * ((hash(p.idx * 3 + s.series_id) % 1000000) / 1000000.0) AS y
				FROM range(0, ${perSeries}) p(idx)
				CROSS JOIN series s
			`);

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
</script>

<div class="app-container">
	{#if loadError}
		<div class="status">Error: {loadError}</div>
	{:else if !isLoaded}
		<div class="status">Generating {tableRows.toLocaleString()} points...</div>
	{:else}
		<p class="session">
			<button disabled={!probeReady || running || done} onclick={runSession}>
				{running
					? 'running…'
					: done
						? `done: saved ${savedAs} (reload to rerun)`
						: 'Run session (16 s)'}
			</button>
			{#if CAPTURE}
				<button disabled={!probeReady || running || done} onclick={captureSession}>
					{capturing
						? `capturing ${capturing}…`
						: done
							? `done: saved ${capturedAs} (reload to rerun)`
							: 'Save captures (~20 s)'}
				</button>
			{/if}
			{#if running}<strong>don't move the mouse</strong>{/if}
		</p>
		<MainView {only} rows={tableRows} {onLODChange} {curve} {decimate} />
	{/if}
</div>

<style>
	.app-container {
		width: 100%;
		min-height: 100vh;
		display: flex;
		flex-direction: column;
	}
	.session {
		padding: 12px 20px 0;
	}
	.status {
		display: flex;
		justify-content: center;
		align-items: center;
		min-height: 200px;
		padding: 2rem;
	}
</style>
