<script>
	/**
	 * Deep time the way a user reaches it: two brushes in a cascade.
	 *
	 * Ten years of data. The default zoom limit keeps a wheel from any depth
	 * where an f32 shows; depth comes from brushing. The overview's brush (b1)
	 * drives the range chart, whose brush (b2) drives the detail charts:
	 * minutes at a pixel's width are two brushes away.
	 *
	 *   overview   a binned count line, <IntervalX selection="b1">
	 *   range      useXSelection="b1", the same line, <IntervalX selection="b2">
	 *   details    useXSelection="b2", each on a scale of its own:
	 *     dots     every row (unculled), rules and labels from an events table
	 *     count    a binned count line
	 *     lines    a rolling average of a dense series (a window avg over
	 *              time) and an aggregated unbinned line (avg of two sensors
	 *              grouped by timestamp)
	 *     heatmap  a rect on bin(ts) and bin(y), a count each
	 *
	 * No mark reads b1 or b2: the brushes move views and filter nothing, so
	 * every re-query is a view's, not a filter's.
	 *
	 * Data (DuckDB, at load): `dt`, rows at random over ten years; `dt_dense`,
	 * two sensors, one row a minute over the last month and one a second over
	 * the last day and over a day a month in (so the lines have something to
	 * draw at depth at either end); `dt_events`, instants for the rules and
	 * labels, a few hundred over the ten years and a hundred in the last day.
	 *
	 *   ?rows=N      the rows at random (default 200000)
	 *   ?only=dots   the overview, the range and the dots chart alone
	 *   ?gputime=0   no GPU timing in the frame probe (it allocates per submit)
	 *   ?hide=a,b    leave out these marks (by _markId): what a chart costs without
	 *                them, as pass times cannot be split by mark
	 *   ?xfade=MS    a rebin crossfade (the heatmap's) about MS long to 95%;
	 *                0: none, the cells snap as before
	 *
	 * Two runs, two questions. The default (200k, every chart) is for what an
	 * origin move costs and how its results land: those depend on depth, not
	 * on rows, and at 200k a frame has room to show a re-query's cost or a
	 * snap. `?rows=2000000&only=dots` is for what a 2M timestamp scatter costs
	 * at depth, unculled, with no other chart's queries or draws in its
	 * frames: GPU draw or query.
	 *
	 * Run session: real pointer events, one run per page load, hands off.
	 * Brushes are placed through each chart's scale (an instant to its pixel),
	 * so they land where the dense data is. Phases:
	 *   idle      nothing, at home
	 *   brush     brush 1 over the last 30 days, brush 2 over 4 hours in the last day
	 *   sweep     brush 2's body dragged 18 days left over 4 s (100+ detail widths)
	 *   zoom      8 wheel steps in over the dots, 8 out
	 *   jump      brush 1's body moved to a month in, in one pointer move (it
	 *             clears brush 2), then brush 2 over 4 hours in the dense day there
	 *   clear     both brushes cleared, the range's first: back to ten years
	 *   idle-end  nothing: that it settles
	 *
	 * Save log writes deeptime-<variant>.json to ~/Downloads: the statement log,
	 * the frame probe (/test/dashboard-30), each change of a time scale's query
	 * or GPU origin (read once a frame, recorded on a change), each landing at
	 * a new origin (the transition log's `origin` part), the heatmap's colour
	 * domain on each change (`colorDomains`), the session's marks.
	 * `scripts/measure/deeptime.py` tabulates it (docs/measuring.md).
	 */
	import { initFjader } from '$lib';
	import {
		crossfadeTuning,
		seamFadeStiffnessFor
	} from '$lib/components/rendering/BaseGPURenderer.svelte';
	import {
		ChartContainer,
		AxisLeft,
		AxisBottom,
		DotsMark,
		LineMark,
		RectMark,
		RuleMarkX,
		TextMark,
		IntervalX
	} from '$lib/components';
	import { Grid } from '$lib/components/guides';
	import { bin } from '$lib/sql/bin';
	import { resolveFieldSpec } from '$lib/spec/ExpressionParser';
	import { avg, count } from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';
	import { attachQueryLog } from '$lib/query-engine/debug/query-log';
	import { observeTransitions } from '$lib/animation/transition-log';
	import { FrameProbe } from '../dashboard-30/frame-probe';

	const { queryEngine, scaleRegistry, gpuCoordinator } = initFjader();
	const search = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
	const rows = Math.max(1, Math.round(Number(search?.get('rows') ?? 200_000)) || 200_000);
	/** The dots chart alone with the two brushes' charts (?only=dots). */
	const dotsOnly = search?.get('only') === 'dots';
	/**
	 * ?hide=line-avg,line-rolling: marks left out, by id, for what a chart's
	 * passes cost without them (pass times overlap on Apple GPUs and cannot be
	 * split by mark: docs/measuring.md). Hiding a brush chart's line leaves the
	 * brush, and the session runs as it does.
	 */
	const hidden = new Set(
		(search?.get('hide') ?? '')
			.split(',')
			.map((id) => id.trim())
			.filter(Boolean)
	);
	const shown = (id) => !hidden.has(id);
	/** ?xfade=MS: the rebin crossfade's length, for tuning by eye; 0 snaps. */
	const xfade = search?.get('xfade');
	if (xfade != null && Number.isFinite(Number(xfade))) {
		const ms = Number(xfade);
		crossfadeTuning.enabled = ms > 0;
		if (ms > 0) crossfadeTuning.stiffness = seamFadeStiffnessFor(ms);
	}

	const BASE = '2015-01-01';
	const YEARS = 10;
	const DAY = 86400;
	const SPAN = YEARS * 365 * DAY;
	const MONTH = 30 * DAY;
	/** Zoom far enough for the wheel to work at a brushed depth (time-precision's limit). */
	const DEEP = 1e9;

	/** A centered rolling average of the dense series, a minute each side at one row a second. */
	const rolling = resolveFieldSpec({
		window: 'avg',
		field: 'y',
		orderBy: 'ts',
		partitionBy: 'sensor',
		frame: [-60, 60]
	});

	let loaded = $state(false);
	let failed = $state('');
	let origins = $state(null);

	onMount(async () => {
		try {
			const b = `epoch_us(TIMESTAMP '${BASE}')`;
			const at = (seconds) => `make_timestamp(${b} + CAST(${seconds} AS BIGINT) * 1000000)`;
			const wave = (t, s) => `50 + 25 * sin(${t}) + 8 * sin(${t} * 7.3 + ${s}) + ${s} * 6`;
			// Microsecond instants: BIGINT arithmetic, an INTERVAL's count is 32 bits.
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE dt AS
				SELECT make_timestamp(${b} + CAST((hash(i * 7 + 1) % 1000000) / 1000000.0 * ${SPAN} * 1e6 AS BIGINT)) AS ts,
					CAST((hash(i * 7 + 2) % 1000000) / 10000.0 AS REAL) AS y
				FROM range(0, ${rows}) r(i)
			`);
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE dt_dense AS
				SELECT ${at(`${SPAN - MONTH} + i * 60`)} AS ts, s AS sensor,
					CAST(${wave('i / 1440.0 * 6.283', 's')} AS REAL) AS y
				FROM range(${MONTH / 60}) r(i), range(2) q(s)
				UNION ALL
				SELECT ${at(`${SPAN - DAY} + i`)}, s, CAST(${wave('i / 600.0', 's')} AS REAL)
				FROM range(${DAY}) r(i), range(2) q(s)
				UNION ALL
				SELECT ${at(`${MONTH} + i`)}, s, CAST(${wave('i / 600.0', 's')} AS REAL)
				FROM range(${DAY}) r(i), range(2) q(s)
			`);
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE dt_events AS
				SELECT make_timestamp(${b} + CAST((hash(i * 11 + 3) % 1000000) / 1000000.0 * ${SPAN} * 1e6 AS BIGINT)) AS ts,
					'e' || i AS label, 96.0 AS y
				FROM range(300) r(i)
				UNION ALL
				SELECT make_timestamp(${b} + (CAST(${SPAN - DAY} AS BIGINT) + CAST(hash(i * 13 + 5) % ${DAY} AS BIGINT)) * 1000000),
					'd' || i, 96.0
				FROM range(100) r(i)
			`);
			loaded = true;
		} catch (error) {
			failed = String(error?.message ?? error);
		}
	});

	/** The page's time scales that have an origin. */
	function timeScales() {
		const out = [];
		for (const [scale] of scaleRegistry.scaleUsage) {
			if (scale.scaleType === 'time' && scale.t0) out.push(scale);
		}
		return out;
	}

	/** Each time scale's query and GPU origin (seconds from its t0), and the steps taken. */
	function readOrigins() {
		origins = {
			scales: timeScales().map((s) => ({
				name: s.name,
				queryOrigin: s.queryOriginNow,
				gpuOrigin: s.gpuOriginNow,
				width: s.domain.current[1] - s.domain.current[0]
			})),
			steps: gpuCoordinator.timeOriginSteps
		};
	}

	const fmt = (seconds) =>
		seconds >= DAY
			? `${(seconds / DAY).toFixed(1)} d`
			: seconds >= 60
				? `${(seconds / 60).toFixed(1)} min`
				: `${seconds.toFixed(2)} s`;

	// --- The scripted session (docs/measuring.md, Scripted interactions) -----

	/** ?gputime=0: no GPU timing (it allocates per submit); the counts stay. */
	const GPU_TIME = search?.get('gputime') !== '0';
	const VARIANT = `${rows >= 1e6 ? `${rows / 1e6}M` : `${Math.round(rows / 1e3)}k`}${dotsOnly ? '-dots' : ''}${hidden.size ? `-hide-${[...hidden].sort().join('+')}` : ''}`;
	const BASE_MS = Date.parse(`${BASE}T00:00:00Z`);
	const HOUR = 3600;

	const statementLog = attachQueryLog(queryEngine);
	let probe = null;
	let running = $state(false);
	let done = $state(false);
	let summary = $state(null);
	const events = [];
	/** Each `origin` record of the transition log: a mark's result landing at a new origin. */
	const landings = [];
	/** Every other record of the transition log (rebin, morph, path, slots), but the scales' own. */
	const transitions = [];
	/** Each change of a time scale's query or GPU origin, read once a frame while the session runs. */
	const originMoves = [];
	/** The heatmap's colour domain each time it changed while the session ran. */
	const colorDomains = [];
	let currentPhase = 'load';

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = () => new Promise((r) => requestAnimationFrame(r));
	const moveType =
		typeof window !== 'undefined' && window === window.top && 'onpointerrawupdate' in window
			? 'pointerrawupdate'
			: 'pointermove';

	const chartEl = (name) => document.querySelector(`[data-chart="${name}"]`);
	const foreground = (name) => chartEl(name)?.querySelector('svg.svg-foreground');
	const plotRect = (name) =>
		chartEl(name).querySelector('rect.interaction-target').getBoundingClientRect();
	/** The chart's id (a canvas's `data-chart-id`), what scales and records name. */
	const chartIdOf = (name) => chartEl(name)?.querySelector('canvas')?.dataset.chartId ?? null;
	const CHARTS = ['overview', 'range', 'dots', 'count', 'lines', 'heatmap'];
	/**
	 * Each mark's id (`_markId`, fixed here so logs compare across runs and
	 * builds) and its chart: what statements (their caller) and renderers'
	 * records (their `mark`) are tied to a chart by.
	 */
	const MARKS = Object.fromEntries(
		Object.entries({
			'line-overview': 'overview',
			'line-range': 'range',
			'dot-dots': 'dots',
			'rulex-events': 'dots',
			'text-events': 'dots',
			'line-count': 'count',
			'line-rolling': 'lines',
			'line-avg': 'lines',
			'rect-heatmap': 'heatmap'
		}).filter(([id]) => shown(id))
	);
	/** Chart id to the page's name for it. */
	function pageNames() {
		const out = {};
		for (const name of CHARTS) {
			const id = chartIdOf(name);
			if (id) out[id] = name;
		}
		return out;
	}

	/** The time scale a page chart draws x through. */
	function scaleOf(name) {
		const id = chartIdOf(name);
		for (const [scale] of scaleRegistry.scaleUsage) {
			if (scale.scaleType === 'time' && scaleRegistry.chartsUsing(scale).includes(id)) return scale;
		}
		return null;
	}

	/** The client x of an instant (seconds from BASE) on a chart, through its domain as drawn. */
	function xAt(name, seconds) {
		const scale = scaleOf(name);
		const offset = scale.dateToOffset(new Date(BASE_MS + seconds * 1000));
		const [a, b] = scale.domain.current;
		const r = plotRect(name);
		return r.left + ((offset - a) / (b - a)) * r.width;
	}

	function mark(kind, label, extra = {}) {
		events.push({ kind, label, t: performance.now(), ...extra });
		performance.mark(`fjader:${kind}:${label}`);
	}

	function phase(name) {
		currentPhase = name;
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
	function enter(name, x, y) {
		leave();
		hovered = name;
		const svg = foreground(name);
		pointer(svg.closest('.chart-cell'), 'pointerenter', x, y);
		pointer(svg, 'pointerenter', x, y);
	}

	/** A drag from x0 to x1 at the plot's middle height over `ms`, one move a frame. */
	async function drag(name, x0, x1, ms, pressOn = null) {
		const svg = foreground(name);
		const y = plotRect(name).top + plotRect(name).height / 2;
		enter(name, x0, y);
		pointer(pressOn ?? svg, 'pointerdown', x0, y, 1);
		const start = performance.now();
		for (;;) {
			await frame();
			const t = Math.min(1, (performance.now() - start) / ms);
			pointer(svg, moveType, x0 + (x1 - x0) * t, y, 1);
			if (t >= 1) break;
		}
		pointer(svg, 'pointerup', x1, y, 0);
		leave();
	}

	/** A brush's body on a chart: the element a press moves it by, and its centre. */
	function brushBody(name) {
		const el = chartEl(name)?.querySelector('[data-brush-handle="move"]');
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { el, x: r.left + r.width / 2 };
	}

	/** Draw a brush over [from, to] (seconds from BASE) on a chart. */
	async function brush(name, from, to, ms = 600) {
		const x0 = xAt(name, from);
		const x1 = xAt(name, to);
		mark('brush', name, { from, to, px: x1 - x0 });
		await drag(name, x0, x1, ms);
	}

	/** A press and release with no move on the plot at fraction `f` of its width: clears a brush. */
	function click(name, f) {
		const r = plotRect(name);
		const x = r.left + r.width * f;
		const y = r.top + r.height / 2;
		enter(name, x, y);
		pointer(foreground(name), 'pointerdown', x, y, 1);
		pointer(foreground(name), 'pointerup', x, y, 0);
		leave();
		mark('click', name, { f });
	}

	function wheel(name, x, y, deltaY) {
		foreground(name).dispatchEvent(
			new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: x, clientY: y, deltaY })
		);
	}

	/** Until a chart's x domain as drawn reaches its target (capped); logged with how long it took. */
	async function settle(name, cap = 4000) {
		const scale = scaleOf(name);
		const t0 = performance.now();
		for (;;) {
			await frame();
			const [a, b] = scale.domain.current;
			const [ta, tb] = scale.domain.target;
			const tol = Math.abs(tb - ta) * 1e-9;
			if (Math.abs(a - ta) <= tol && Math.abs(b - tb) <= tol) break;
			if (performance.now() - t0 > cap) break;
		}
		mark('settle', name, {
			ms: performance.now() - t0,
			width: scale.domain.target[1] - scale.domain.target[0]
		});
	}

	/**
	 * Read each time scale's query and GPU origin once a frame while the
	 * session runs; record a change only. The scales are taken once, at the
	 * start: a frame allocates nothing unless an origin moved.
	 */
	function watchOrigins(scales) {
		const query = new Float64Array(scales.length);
		const gpu = new Float64Array(scales.length);
		for (let i = 0; i < scales.length; i++) {
			query[i] = scales[i].scale.queryOriginNow;
			gpu[i] = scales[i].scale.gpuOriginNow;
		}
		const tick = () => {
			if (!running) return;
			for (let i = 0; i < scales.length; i++) {
				const s = scales[i].scale;
				const q = s.queryOriginNow;
				const g = s.gpuOriginNow;
				if (q !== query[i] || g !== gpu[i]) {
					originMoves.push({
						t: performance.now(),
						phase: currentPhase,
						scale: scales[i].name,
						query: q,
						queryFrom: query[i],
						gpu: g,
						gpuFrom: gpu[i],
						width: s.domain.current[1] - s.domain.current[0],
						targetWidth: s.domain.target[1] - s.domain.target[0]
					});
					query[i] = q;
					gpu[i] = g;
				}
			}
			requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
	}

	/**
	 * Record the heatmap chart's continuous colour domain once a frame while
	 * the session runs, a change only: with the statements' times, which
	 * result set it and at which bins.
	 */
	function watchColor() {
		const id = chartIdOf('heatmap');
		const use = id ? scaleRegistry.colorScalesOf(id).find((u) => !u.scale.isOrdinal) : null;
		if (!use) return;
		const scale = use.scale;
		let lo = NaN;
		let hi = NaN;
		const tick = () => {
			if (!running) return;
			const [a, b] = scale.domain;
			if (a !== lo || b !== hi) {
				colorDomains.push({ t: performance.now(), phase: currentPhase, domain: [a, b] });
				lo = a;
				hi = b;
			}
			requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
	}

	async function runSession() {
		running = true;
		const capture = Element.prototype.setPointerCapture;
		const release = Element.prototype.releasePointerCapture;
		// A synthetic pointer id has no active pointer: capture throws.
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
		const names = pageNames();
		const scales = timeScales().map((scale) => ({
			scale,
			name: scale.name,
			charts: scaleRegistry.chartsUsing(scale).map((id) => names[id] ?? id)
		}));
		const stopLandings = observeTransitions((record) => {
			if (record.part === 'domain') return;
			const entry = {
				t: record.time,
				phase: currentPhase,
				label: record.label,
				detail: record.detail ?? null,
				mark: record.mark ?? null,
				charts: record.charts.map((id) => names[id] ?? id)
			};
			if (record.part === 'origin') landings.push(entry);
			else transitions.push({ part: record.part, snap: record.snap, ...entry });
		});
		probe = new FrameProbe({ mutationRoot: null, device: GPU_TIME ? gpuCoordinator.device : null });
		const steps0 = gpuCoordinator.timeOriginSteps;
		try {
			probe.start();
			watchOrigins(scales);
			watchColor();
			// Whether each chart is wholly in the viewport: one outside it draws
			// nothing, and its renderer applies no commit until it does.
			const visible = Object.fromEntries(
				CHARTS.flatMap((name) => {
					const r = chartEl(name)?.getBoundingClientRect();
					return r ? [[name, r.top >= 0 && r.bottom <= innerHeight]] : [];
				})
			);
			mark('session', VARIANT, {
				scales: scales.map(({ name, charts }) => ({ name, charts })),
				steps: steps0,
				visible
			});

			phase('idle');
			await sleep(2000);

			// The first deep view: 30 days near the end, then 4 hours in its last day.
			phase('brush');
			await brush('overview', SPAN - 30 * DAY, SPAN - 0.2 * DAY);
			await settle('range');
			await brush('range', SPAN - 22 * HOUR, SPAN - 18 * HOUR);
			await settle('dots');
			await sleep(1500);

			// Brush 2 dragged left along the range, about 18 days (100+ detail widths), in 4 s.
			phase('sweep');
			{
				const body = brushBody('range');
				const dx = xAt('range', SPAN - 19 * DAY) - xAt('range', SPAN - 1 * DAY);
				mark('sweep', 'range', { found: !!body, dx });
				if (body) await drag('range', body.x, body.x + dx, 4000, body.el);
				await settle('dots');
				await sleep(1500);
			}

			// Wheel over the dots: 8 steps in, then 8 out.
			phase('zoom');
			{
				const r = plotRect('dots');
				const x = r.left + r.width / 2;
				const y = r.top + r.height / 2;
				enter('dots', x, y);
				await sleep(400);
				for (let i = 0; i < 8; i++) {
					wheel('dots', x, y, -100);
					await sleep(60);
				}
				await sleep(800);
				for (let i = 0; i < 8; i++) {
					wheel('dots', x, y, 100);
					await sleep(60);
				}
				await sleep(1200);
				leave();
			}

			// Brush 1 moved to a month in, in one pointer move: that clears brush 2
			// (the range no longer holds it) and the details go back to ten years.
			// Then brush 2 again, 4 hours in the dense day a month in.
			phase('jump');
			{
				const body = brushBody('overview');
				const range = scaleOf('range');
				const [a] = range.domain.target;
				const from = (range.offsetToDate(a).getTime() - BASE_MS) / 1000;
				const dx = xAt('overview', MONTH - 14.5 * DAY) - xAt('overview', from);
				mark('jump', 'brush 1', { found: !!body, dx });
				if (body) {
					const y = plotRect('overview').top + plotRect('overview').height / 2;
					enter('overview', body.x, y);
					pointer(body.el, 'pointerdown', body.x, y, 1);
					await frame();
					pointer(foreground('overview'), moveType, body.x + dx, y, 1);
					pointer(foreground('overview'), 'pointerup', body.x + dx, y, 0);
					leave();
				}
				await settle('range');
				mark('jump', 'brush 2 cleared', { cleared: !scaleOf('range')?.selectionExtent });
				await settle('dots');
				await sleep(1000);
				await brush('range', MONTH + 10 * HOUR, MONTH + 14 * HOUR);
				await settle('dots');
				await sleep(1500);
			}

			// Both brushes cleared, the range's first: back to ten years.
			phase('clear');
			click('range', 0.97);
			await sleep(300);
			click('overview', 0.97);
			await settle('range');
			await settle('dots');
			await sleep(1500);

			phase('idle-end');
			await sleep(2000);
			mark('end', 'session', { steps: gpuCoordinator.timeOriginSteps - steps0 });
		} finally {
			running = false;
			probe.stop();
			stopLandings();
			Element.prototype.setPointerCapture = capture;
			Element.prototype.releasePointerCapture = release;
			summary = probe.summarize('idle');
			done = true;
		}
	}

	/** Phase windows from the session's marks, for the analysis. */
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
		statementLog.download(`deeptime-${VARIANT}.json`, {
			page: 'deep-time',
			variant: VARIANT,
			rows,
			dotsOnly,
			params: Object.fromEntries(search ?? []),
			chartIds: pageNames(),
			marks: MARKS,
			windows: phaseWindows(),
			events,
			originMoves,
			colorDomains,
			landings,
			transitions,
			viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
			userAgent: navigator.userAgent,
			summary,
			probe: probe?.toJSON() ?? null
		});
	}
</script>

<div class="page">
	<h2>Deep time: two brushes in a cascade</h2>
	{#if failed}
		<p>Failed: {failed}</p>
	{:else if !loaded}
		<p>Making {rows.toLocaleString()} rows over {YEARS} years…</p>
	{:else}
		<p class="note">
			Run session, or by hand: brush the overview over a few days near the end, then the range over
			a few minutes. Look at: the rolling average and the aggregated line smooth at minutes; the
			heatmap's cells sharp; rules and labels on their instants; dots in their own places, not on a
			32 s grid. Then move the overview's brush to the first year: the range's brush clears and the
			details go back to ten years, with no loop.
		</p>
		{#if dotsOnly}
			<p class="note">
				Dots alone: {rows.toLocaleString()} rows, no rules, labels or other detail charts.
			</p>
		{/if}
		<p class="controls">
			<button onclick={runSession} disabled={running || done}>
				{running
					? 'Running… hands off'
					: done
						? 'Session done (reload to run again)'
						: 'Run session'}
			</button>
			<button onclick={save} disabled={!done}>Save log</button>
			{#if done}<span>deeptime-{VARIANT}.json</span>{/if}
			<button onclick={readOrigins}>GPU origins</button>
			{#if origins}
				<span>
					{#each origins.scales as o, i (i)}
						{o.name}: view {fmt(o.width)}, query origin {o.queryOrigin} s, GPU origin {o.gpuOrigin}
						s;
					{/each}
					steps {origins.steps}
				</span>
			{/if}
		</p>
		{#if summary}
			<table class="summary">
				<thead>
					<tr>
						<th>phase</th><th>frames</th><th>dropped %</th><th>work p50</th><th>work p95</th>
						<th>GPU p50</th><th>GPU p95</th>
					</tr>
				</thead>
				<tbody>
					{#each summary.phases as p (p.phase)}
						<tr>
							<td>{p.phase}</td><td>{p.frames}</td><td>{p.droppedPct.toFixed(1)}</td>
							<td>{p.workP50.toFixed(2)}</td><td>{p.workP95.toFixed(2)}</td>
							<td>{p.gpuP50?.toFixed(2) ?? ''}</td><td>{p.gpuP95?.toFixed(2) ?? ''}</td>
						</tr>
					{/each}
				</tbody>
			</table>
			<p class="note">
				Origin moves {originMoves.length}, landings at a new origin {landings.length}. Save the log
				and run <code>uv run scripts/measure/deeptime.py ~/Downloads/deeptime-{VARIANT}.json</code>.
			</p>
		{/if}
		<div class="charts">
			<div class="chart wide" data-chart="overview">
				<ChartContainer xLabel="ts" yLabel="rows (overview, b1)">
					<AxisLeft />
					<AxisBottom />
					{#if shown('line-overview')}
						<LineMark _markId="line-overview" table="dt" x={bin('ts')} y={count()} />
					{/if}
					<IntervalX selection="b1" />
				</ChartContainer>
			</div>
			<div class="chart wide" data-chart="range">
				<ChartContainer xLabel="ts" yLabel="rows (range, b2)" useXSelection="b1" xZoomLimit={DEEP}>
					<AxisLeft />
					<AxisBottom />
					{#if shown('line-range')}
						<LineMark _markId="line-range" table="dt" x={bin('ts')} y={count()} />
					{/if}
					<IntervalX selection="b2" />
				</ChartContainer>
			</div>
			<div class="chart" class:full={dotsOnly} data-chart="dots">
				<ChartContainer xLabel="ts" yLabel="y (every row)" useXSelection="b2" xZoomLimit={DEEP}>
					<Grid />
					<AxisLeft />
					<AxisBottom />
					{#if shown('dot-dots')}
						<DotsMark
							_markId="dot-dots"
							table="dt"
							x="ts"
							y="y"
							r={2}
							opacity={0.5}
							tooltip={false}
						/>
					{/if}
					{#if !dotsOnly && shown('rulex-events')}
						<RuleMarkX _markId="rulex-events" table="dt_events" x="ts" stroke="#dc2626" />
					{/if}
					{#if !dotsOnly && shown('text-events')}
						<TextMark
							_markId="text-events"
							table="dt_events"
							x="ts"
							y="y"
							text="label"
							dy={-6}
							fontSize={10}
						/>
					{/if}
				</ChartContainer>
			</div>
			{#if !dotsOnly}
				<div class="chart" data-chart="count">
					<ChartContainer xLabel="ts" yLabel="rows a bin" useXSelection="b2" xZoomLimit={DEEP}>
						<AxisLeft />
						<AxisBottom />
						{#if shown('line-count')}
							<LineMark _markId="line-count" table="dt" x={bin('ts')} y={count()} />
						{/if}
					</ChartContainer>
				</div>
				<div class="chart" data-chart="lines">
					<ChartContainer
						xLabel="ts"
						yLabel="rolling avg (by sensor), avg of sensors (black)"
						useXSelection="b2"
						xZoomLimit={DEEP}
					>
						<Grid />
						<AxisLeft />
						<AxisBottom />
						{#if shown('line-rolling')}
							<LineMark
								_markId="line-rolling"
								table="dt_dense"
								x="ts"
								y={rolling}
								stroke="sensor"
								strokeWidth={1.5}
							/>
						{/if}
						{#if shown('line-avg')}
							<LineMark
								_markId="line-avg"
								table="dt_dense"
								x="ts"
								y={avg('y')}
								stroke="#111"
								strokeWidth={1}
							/>
						{/if}
					</ChartContainer>
				</div>
				<div class="chart" data-chart="heatmap">
					<ChartContainer xLabel="ts" yLabel="y (heatmap)" useXSelection="b2" xZoomLimit={DEEP}>
						<AxisLeft />
						<AxisBottom />
						{#if shown('rect-heatmap')}
							<RectMark
								_markId="rect-heatmap"
								table="dt"
								x={bin('ts')}
								y={bin('y')}
								fill={count()}
							/>
						{/if}
					</ChartContainer>
				</div>
			{/if}
		</div>
	{/if}
</div>

<style>
	.page {
		padding: 20px;
	}
	.controls {
		display: flex;
		gap: 10px;
		align-items: center;
		flex-wrap: wrap;
	}
	/* Every chart on screen: a chart outside the viewport draws nothing, and a
	   renderer's staged commits wait for a frame its chart draws. */
	.charts {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 16px;
	}
	.chart {
		width: 100%;
		height: 250px;
	}
	.chart.wide,
	.chart.full {
		grid-column: 1 / -1;
	}
	.chart.wide {
		height: 120px;
	}
	.summary {
		border-collapse: collapse;
		font-size: 12px;
	}
	.summary th,
	.summary td {
		padding: 2px 8px;
		text-align: right;
	}
</style>
