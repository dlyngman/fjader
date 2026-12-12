<script>
	/**
	 * Time far from a scale's origin: what is drawn, and the checks behind it.
	 *
	 * One f32 of seconds from the origin steps by 32 s ten years out. Marks
	 * on a time axis draw from exact values instead once a view goes deep
	 * (gpu/TimeColumns, gpu/bin-edges), counted from a GPU origin that steps
	 * to stay near the view.
	 *
	 * Data: ten years. Rows at random over all of it, and a wave sampled
	 * densely in four places (an hour one month in and one year in at 0.1 s,
	 * the last hour at 1 s, the last minute at 10 ms), plus rows bunched in
	 * three waves in the last minute so its histogram has a shape.
	 *
	 * Charts: a scatter of every row with a brush; a histogram on the
	 * scatter's own scale (a mark there that did not follow the origin would
	 * hold the scatter coarse; the checkbox mounts it late); a histogram on
	 * a time scale of its own, behind a checkbox (nothing on that scale
	 * derives a column: its origin steps for the edges alone); the bins'
	 * counts as dots on the scatter's scale (aligned on the binned axis: the
	 * dots are matched by their exact edges, and hold still through an origin
	 * step); rules and labels from data on three of the scatter's dots
	 * (drawn from derived columns: each sits exactly on its dot at any depth);
	 * the wave as a line and as an area. They may be zoomed a billion times, so the wheel
	 * works at the views the buttons set.
	 *
	 * Buttons, each saving a JSON file where it says:
	 *   a view          sets every time scale's domain
	 *   Save log        time-precision.json: origins, the marks' transition
	 *                   records, the binned statements' SQL
	 *   GPU origins     each time scale's origin, its guard, the steps taken
	 *   Mount check     a histogram mounting on a stepped scale keeps the origin
	 *   Reset check     a line that aggregates, joining a stepped scale mid-rebin,
	 *                   puts the origin back (the held bars land with it)
	 *   Derive at 2M    time-derive.json: the kernel against its JS reference
	 *                   on this device, and what a step costs (?derive=N)
	 *   SQL exact       time-exact-sql.json: the exact value from THIS DuckDB,
	 *                   the batch's type, a TIMESTAMPTZ
	 *   Exact cost      time-exact-cost.json: a row query with and without
	 *                   the exact value, and its parts
	 *   Brush cost      time-brush-cost.json: a brush's predicate, four ways
	 *
	 *   ?rows=N   the rows at random (default 200000)
	 */
	import { initFjader } from '$lib';
	import { attachQueryLog } from '$lib/query-engine/debug/query-log';
	import { observeTransitions } from '$lib/animation/transition-log';
	import {
		ChartContainer,
		AxisLeft,
		AxisBottom,
		DotsMark,
		LineMark,
		AreaMarkY,
		RectYMark,
		IntervalX,
		RuleMarkX,
		TextMark
	} from '$lib/components';
	import { bin } from '$lib/sql/bin';
	import { count, sql } from '@uwdata/mosaic-sql';
	import { filter } from '$lib/transforms';
	import { onMount } from 'svelte';
	import {
		TIME_DERIVE_WGSL,
		TIME_DERIVE_PARAMS_BYTES,
		TIME_DERIVE_WORKGROUP,
		deriveReference,
		TIME_NULL_MICROS,
		originFor
	} from '$lib/gpu/time-derive';
	import { timeMicrosSql } from '$lib/sql/time-micros';

	const { queryEngine, scaleRegistry, gpuCoordinator } = initFjader();
	// Every statement sent: the saved log keeps the binned ones' SQL (their
	// bins' interval and the window they are padded over are in the text).
	const statementLog = attachQueryLog(queryEngine);
	// Every transition a mark starts (transition-log.ts): a rebin's decision
	// (hold, forward and why, swap), a morph, a path's steps. The saved log
	// keeps the last of them, so a rebin that snapped says what it was given.
	const transitions = [];
	/**
	 * The `origin` records (transition-log.ts), counted: every step, soft or
	 * hard, and each scale's guard (turned off, a moved origin put back, and
	 * what turned it off last).
	 */
	const originTally = { steps: 0, hardSteps: 0, scales: new Map(), stale: 0, staleLast: '' };
	function guardOf(name) {
		let guard = originTally.scales.get(name);
		if (!guard) originTally.scales.set(name, (guard = { offs: 0, resets: 0, last: '' }));
		return guard;
	}
	function tallyOrigin(record) {
		const detail = record.detail ?? '';
		if (detail.startsWith('step ')) {
			originTally.steps++;
			if (detail === 'step hard') originTally.hardSteps++;
		} else if (detail.startsWith('guard off: ')) {
			const guard = guardOf(record.label);
			guard.offs++;
			guard.last = detail.slice('guard off: '.length);
		} else if (detail.startsWith('reset: ')) guardOf(record.label).resets++;
		else if (detail.startsWith('drawn at another origin')) {
			// A frame a mark was drawn through params at another origin than its
			// positions were committed for: should never be (BaseGPURenderer).
			originTally.stale++;
			originTally.staleLast = `${record.label}: ${detail}`;
		}
	}
	if (typeof window !== 'undefined') {
		observeTransitions((record) => {
			if (record.part === 'origin') tallyOrigin(record);
			transitions.push({
				t: Math.round(record.time),
				part: record.part,
				snap: record.snap,
				label: record.label,
				detail: record.detail ?? null
			});
			if (transitions.length > 400) transitions.splice(0, 200);
		});
	}
	const search = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
	const rows = Math.max(1, Math.round(Number(search?.get('rows') ?? 200_000)) || 200_000);

	const BASE = '2015-01-01';
	const YEARS = 10;
	const SPAN = YEARS * 365 * 86400;
	/**
	 * Three rows of `tp` in the last minute (its wave, at 15, 30 and 45 s): the
	 * scatter's rules and labels, which sit exactly on their dots at any
	 * depth; and the Reset check's line, whose query aggregates (a mark that
	 * does not follow the origin). From `tp` itself: a mark on another table
	 * would make the axis another scale (its key is the tables and the
	 * column), not join this one.
	 */
	const RULES = [
		filter(
			sql`epoch_us(ts) - epoch_us(TIMESTAMP '${BASE}') IN (${[45, 30, 15].map((s) => `${(SPAN - s) * 1e6}`).join(', ')})`
		)
	];
	const MONTH = 30 * 86400;
	const YEAR = 365 * 86400;
	/** Each view: its name, its start in seconds from BASE and its length. */
	const VIEWS = [
		['ten years (home)', 0, SPAN],
		['an hour, one month in', MONTH, 3600],
		['an hour, one year in', YEAR, 3600],
		['the last hour', SPAN - 3600, 3600],
		['a minute, one year in', YEAR, 60],
		['the last minute', SPAN - 60, 60]
	];

	let loaded = $state(false);
	let failed = $state('');
	let view = $state(VIEWS[0][0]);
	let chartEl = $state(null);
	let saved = $state(false);

	onMount(async () => {
		try {
			const b = `epoch_us(TIMESTAMP '${BASE}')`;
			const wave = (t) => `50 + 30 * sin(${t})`;
			// Microsecond instants: BIGINT arithmetic, an INTERVAL's count is 32 bits.
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE tp AS
				SELECT make_timestamp(${b} + CAST((hash(i * 7 + 1) % 1000000) / 1000000.0 * ${SPAN} * 1e6 AS BIGINT)) AS ts,
					CAST((hash(i * 7 + 2) % 1000000) / 10000.0 AS REAL) AS y
				FROM range(0, ${rows}) r(i)
				UNION ALL SELECT TIMESTAMP '${BASE}', 50
				UNION ALL SELECT make_timestamp(${b} + CAST(${MONTH} AS BIGINT) * 1000000 + i * 100000), ${wave('i / 600.0')} FROM range(36000) r(i)
				UNION ALL SELECT make_timestamp(${b} + CAST(${YEAR} AS BIGINT) * 1000000 + i * 100000), ${wave('i / 600.0')} FROM range(36000) r(i)
				UNION ALL SELECT make_timestamp(${b} + (CAST(${SPAN} AS BIGINT) - 3600 + i) * 1000000), ${wave('i / 60.0')} FROM range(3540) r(i)
				UNION ALL SELECT make_timestamp(${b} + CAST(${SPAN} AS BIGINT) * 1000000 - 60000000 + i * 10000), ${wave('i / 100.0')} FROM range(6000) r(i)
				UNION ALL SELECT make_timestamp(${b} + CAST(${SPAN} AS BIGINT) * 1000000 - 60000000
					+ CAST(least(59.99, greatest(0, 60 * (i / 12000.0 + 0.045 * sin(18.85 * i / 12000.0)))) * 1000000 AS BIGINT)), ${RUG}
				FROM range(12000) r(i)
			`);
			// The wave alone, in time order, for the line.
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE tp_wave AS
				SELECT ts, y FROM tp
				WHERE y <> ${RUG} AND ((epoch(ts) - epoch(TIMESTAMP '${BASE}') BETWEEN ${MONTH} AND ${MONTH + 3600})
					OR (epoch(ts) - epoch(TIMESTAMP '${BASE}') BETWEEN ${YEAR} AND ${YEAR + 3600})
					OR (epoch(ts) - epoch(TIMESTAMP '${BASE}') >= ${SPAN - 3600}))
				ORDER BY ts
			`);
			loaded = true;
		} catch (error) {
			failed = String(error?.message ?? error);
		}
	});

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

	/** The page's time scales (the two charts share one, by table column or not). */
	function timeScales() {
		const out = [];
		for (const [scale] of scaleRegistry.scaleUsage) {
			if (scale.scaleType === 'time' && scale.t0) out.push(scale);
		}
		return out;
	}

	/**
	 * Where each time scale's GPU origin is (seconds from its t0), whether it
	 * may move (every mark on it draws a derived column) and is due to; the
	 * steps taken on the page, and what the time column store holds.
	 */
	let origins = $state(null);
	/** The histogram on the scatter's scale: off and on again mounts it on a scale that may have stepped. */
	let histogram = $state(true);
	/** A histogram on a time scale of its own (xScale={false}): nothing on it derives a column. */
	let histogramAlone = $state(false);
	/**
	 * How far the charts may be zoomed into the data's extent: the default
	 * (100 times) stops at about 36 days of these ten years, long before an
	 * f32 shows. A billion times is a third of a second, so the wheel works
	 * at the views the buttons set.
	 */
	const DEEP = 1e9;
	/**
	 * The y of the rows that give the last minute's histogram a shape: twelve
	 * thousand more rows there, bunched in three waves (four times as dense
	 * at a crest as in a trough), drawn by the scatter as a line of dots along
	 * its foot. Without them every bin of the minute counts the same, and a
	 * rebin that morphs looks like one that does not.
	 */
	const RUG = 2;
	function readOrigins() {
		origins = {
			scales: timeScales().map((s) => ({
				name: s.name,
				gpuOrigin: s.gpuOriginNow,
				allDerived: s.allDerived,
				exactWanted: s.exactWanted,
				due: s.gpuOriginDue(),
				domain: Array.from(s.domain.current),
				guard: { ...guardOf(s.name) }
			})),
			hardSteps: originTally.hardSteps,
			steps: originTally.steps,
			stale: originTally.stale,
			staleLast: originTally.staleLast,
			held: gpuCoordinator.timeColumns.stats()
		};
		return origins;
	}

	/**
	 * Mount check, scripted: does a histogram that mounts on the scatter's
	 * scale AFTER the scale's GPU origin has stepped leave the origin where it
	 * is? (It says it follows the origin as it mounts; said too late, its
	 * extent would put the origin back to 0 until its result came.)
	 *
	 * The histogram is taken off, the view goes to the last minute, the
	 * script waits for the scatter's scale to be derived with an origin, notes
	 * the origin and how often the guard put it back, mounts the histogram,
	 * waits for its bars, and compares.
	 */
	let mountResult = $state('');
	let mountRunning = $state(false);
	async function mountCheck() {
		mountRunning = true;
		mountResult = 'running…';
		const scatter = () => timeScales().find((s) => s.name.includes('"tp"."ts"'));
		const until = async (test, ms) => {
			const end = performance.now() + ms;
			while (performance.now() < end) {
				if (test()) return true;
				await sleep(50);
			}
			return test();
		};
		try {
			histogram = false;
			show('ten years (home)');
			await sleep(1200);
			show('the last minute');
			const stepped = await until(() => {
				const s = scatter();
				return !!s && s.allDerived && s.gpuOriginNow !== 0 && s.gpuOriginDue() === 'no';
			}, 8000);
			if (!stepped) throw new Error('the scatter’s scale did not step (not derived, or still due)');
			await sleep(600);
			const before = { origin: scatter().gpuOriginNow, guard: { ...guardOf(scatter().name) } };
			histogram = true;
			// Its query, its result, its bars: the scale all derived again.
			await sleep(400);
			const settled = await until(() => scatter().allDerived, 8000);
			await sleep(800);
			const after = { origin: scatter().gpuOriginNow, guard: { ...guardOf(scatter().name) } };
			const kept = after.origin === before.origin && after.guard.resets === before.guard.resets;
			mountResult =
				(kept && settled ? 'PASS' : 'FAIL') +
				`: origin ${before.origin} → ${after.origin} s; guard resets ${before.guard.resets} → ${after.guard.resets}, off ${before.guard.offs} → ${after.guard.offs}` +
				(after.guard.last ? ` (last: ${after.guard.last})` : '') +
				(settled ? '' : '; the scale was not derived again within 8 s');
			readOrigins();
		} catch (error) {
			mountResult = `FAIL: ${String(error?.message ?? error)}`;
		} finally {
			mountRunning = false;
		}
	}

	/**
	 * Reset check, scripted: a mark that does not follow the origin (a line
	 * whose query aggregates, so it has no exact values) joins the scatter's
	 * scale after it has stepped, while the
	 * histogram on it holds a rebin. The scale's guard puts the origin back to
	 * 0, and the histogram commits its edges again for it: its renderer ends
	 * the held layout and lands that commit, so the bars are not drawn under
	 * the new params from values at the old one.
	 *
	 * The line is taken off, the view goes to the last minute, the script
	 * waits for the step, halves the view (a rebin: the histogram holds its
	 * layout), and mounts the line a frame later. Watch the histogram: the
	 * bars land where they belong, with no slide or jump sideways.
	 */
	let pinned = $state(false);
	let resetResult = $state('');
	let resetRunning = $state(false);
	async function resetCheck() {
		resetRunning = true;
		resetResult = 'running…';
		const scatter = () => timeScales().find((s) => s.name.includes('"tp"."ts"'));
		const until = async (test, ms) => {
			const end = performance.now() + ms;
			while (performance.now() < end) {
				if (test()) return true;
				await sleep(50);
			}
			return test();
		};
		try {
			pinned = false;
			histogram = true;
			show('ten years (home)');
			await sleep(1200);
			show('the last minute');
			const stepped = await until(() => {
				const s = scatter();
				return !!s && s.allDerived && s.gpuOriginNow !== 0 && s.gpuOriginDue() === 'no';
			}, 8000);
			if (!stepped) throw new Error('the scatter’s scale did not step (not derived, or still due)');
			await sleep(800);
			const s = scatter();
			const before = {
				origin: s.gpuOriginNow,
				resets: guardOf(s.name).resets,
				stale: originTally.stale
			};
			// Half the view, about its middle: the histogram rebins and holds.
			const [a, b] = s.domain.current;
			const q = (b - a) / 4;
			s.domain.set([a + q, b - q]);
			await new Promise((r) => requestAnimationFrame(() => r()));
			pinned = true;
			const reset = await until(() => s.gpuOriginNow === 0, 4000);
			await sleep(1200);
			const after = {
				origin: s.gpuOriginNow,
				resets: guardOf(s.name).resets,
				stale: originTally.stale
			};
			const ok =
				reset &&
				after.origin === 0 &&
				after.resets === before.resets + 1 &&
				after.stale === before.stale;
			resetResult =
				(ok ? 'PASS' : 'FAIL') +
				`: origin ${before.origin} → ${after.origin} s; guard resets ${before.resets} → ${after.resets}; frames drawn at another origin ${after.stale - before.stale}` +
				(guardOf(s.name).last ? ` (last: ${guardOf(s.name).last})` : '') +
				'. Watch the histogram: no slide or jump as the red line appears.';
			readOrigins();
		} catch (error) {
			resetResult = `FAIL: ${String(error?.message ?? error)}`;
		} finally {
			resetRunning = false;
		}
	}

	function show(name) {
		const v = VIEWS.find((x) => x[0] === name);
		if (!v) return;
		view = name;
		const from = new Date(Date.parse(`${BASE}T00:00:00Z`) + v[1] * 1000);
		const to = new Date(from.getTime() + v[2] * 1000);
		for (const scale of timeScales()) {
			scale.domain.set([scale.dateToOffset(from), scale.dateToOffset(to)]);
		}
	}

	/** The plot's width in device px: what a step is measured against. */
	function plotWidth() {
		const svg = chartEl?.querySelector('svg.svg-foreground');
		return svg ? svg.getBoundingClientRect().width * devicePixelRatio : 2000;
	}

	async function save() {
		const scale = timeScales()[0];
		const blob = new Blob(
			[
				JSON.stringify({
					page: 'time-precision',
					origins: readOrigins(),
					transitions: transitions.filter((r) => r.part !== 'domain').slice(-80),
					// The last binned statements, oldest first: when sent (ms), and the SQL.
					binStatements: statementLog.statements
						.filter((st) => st.sql.includes('time_bucket'))
						.slice(-16)
						.map((st) => ({ start: Math.round(st.start), sql: st.sql.slice(0, 2400) })),
					rows,
					years: YEARS,
					t0: scale?.t0?.toISOString() ?? null,
					plotWidthPx: plotWidth(),
					viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
					userAgent: navigator.userAgent
				})
			],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = 'time-precision.json';
		a.click();
		URL.revokeObjectURL(a.href);
		saved = true;
	}

	const fmt = (v, digits = 2) => (v == null ? '' : Number(v).toFixed(digits));

	async function readBuffer(buffer) {
		await buffer.mapAsync(GPUMapMode.READ);
		const copy = new Float32Array(buffer.getMappedRange().slice(0));
		buffer.unmap();
		return copy;
	}

	// --- The derive kernel at 2M rows --------------------------------------

	const DERIVE_ROWS = Math.max(
		1,
		Math.round(Number(search?.get('derive') ?? 2_000_000)) || 2_000_000
	);
	let deriveResult = $state(null);
	let deriveRunning = $state(false);
	let deriveFailed = $state('');
	const median = (xs) => {
		const s = [...xs].sort((a, b) => a - b);
		return s.length ? s[s.length >> 1] : null;
	};

	async function deriveCheck() {
		deriveRunning = true;
		deriveFailed = '';
		try {
			if (!(await gpuCoordinator.ready)) throw new Error('no WebGPU device');
			const device = gpuCoordinator.device;
			device.pushErrorScope('validation');
			const n = DERIVE_ROWS;
			// The column: instants over ten years, at microseconds, as the
			// database holds a timestamp; every thousandth a NULL. A probe's
			// own rows, made here; the library reads a column from the database.
			const micros = new BigInt64Array(n);
			const t0us = BigInt(Date.parse(`${BASE}T00:00:00Z`)) * 1000n;
			let seed = 12345;
			const rand = () => {
				seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
				return (seed >>> 0) / 4294967296;
			};
			for (let i = 0; i < n; i++) {
				micros[i] =
					i % 1000 === 999
						? TIME_NULL_MICROS
						: t0us +
							BigInt(Math.floor(rand() * SPAN)) * 1_000_000n +
							BigInt(Math.floor(rand() * 1e6));
			}
			const source = device.createBuffer({
				size: n * 8,
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
			});
			device.queue.writeBuffer(source, 0, micros);
			const derived = device.createBuffer({
				size: n * 4,
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
			});
			const params = device.createBuffer({
				size: TIME_DERIVE_PARAMS_BYTES,
				usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
			});
			const read = device.createBuffer({
				size: n * 4,
				usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
			});
			const pipeline = device.createComputePipeline({
				layout: 'auto',
				compute: { module: device.createShaderModule({ code: TIME_DERIVE_WGSL }) }
			});
			const group = device.createBindGroup({
				layout: pipeline.getBindGroupLayout(0),
				entries: [
					{ binding: 0, resource: { buffer: source } },
					{ binding: 1, resource: { buffer: derived } },
					{ binding: 2, resource: { buffer: params } }
				]
			});
			const timed = device.features.has('timestamp-query');
			const querySet = timed ? device.createQuerySet({ type: 'timestamp', count: 2 }) : null;
			const resolved = timed
				? device.createBuffer({
						size: 16,
						usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
					})
				: null;
			const stamps = timed
				? device.createBuffer({
						size: 16,
						usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
					})
				: null;
			const groups = Math.ceil(n / TIME_DERIVE_WORKGROUP);
			const p = new Uint32Array(4);
			const wall = [];
			// Rows within 2^32 µs of g (71 minutes) are one conversion of one
			// word: bit for bit. Further out two floats are added, and a device
			// that fuses the multiply may differ in the last bit.
			let wrongNear = 0;
			let checkedNear = 0;
			const NEAR = 2n ** 32n;
			const gpu = [];
			let wrong = 0;
			let worstShare = 0;
			let checked = 0;
			// Twenty views, each with its own g: an hour, at places across the ten years.
			for (let run = 0; run < 20; run++) {
				const g = originFor(((run + 0.5) / 20) * SPAN, 3600);
				// g as its instant, in microseconds since the epoch: two words.
				const gMicros = t0us + BigInt(g) * 1_000_000n;
				p[0] = Number(gMicros & 0xffffffffn);
				p[1] = Number(BigInt.asUintN(64, gMicros) >> 32n);
				p[2] = n;
				device.queue.writeBuffer(params, 0, p);
				const encoder = device.createCommandEncoder();
				const pass = encoder.beginComputePass(
					timed
						? {
								timestampWrites: {
									querySet,
									beginningOfPassWriteIndex: 0,
									endOfPassWriteIndex: 1
								}
							}
						: undefined
				);
				pass.setPipeline(pipeline);
				pass.setBindGroup(0, group);
				pass.dispatchWorkgroups(groups);
				pass.end();
				if (timed) {
					encoder.resolveQuerySet(querySet, 0, 2, resolved, 0);
					encoder.copyBufferToBuffer(resolved, 0, stamps, 0, 16);
				}
				const last = run === 19 || run === 0;
				if (last) encoder.copyBufferToBuffer(derived, 0, read, 0, n * 4);
				const start = performance.now();
				device.queue.submit([encoder.finish()]);
				await device.queue.onSubmittedWorkDone();
				// The first run compiles and warms: not a step's cost.
				if (run > 0) wall.push(performance.now() - start);
				if (timed) {
					await stamps.mapAsync(GPUMapMode.READ);
					const t = new BigUint64Array(stamps.getMappedRange().slice(0));
					stamps.unmap();
					if (run > 0) gpu.push(Number(t[1] - t[0]) / 1e6);
				}
				if (last) {
					const got = await readBuffer(read);
					for (let i = 0; i < n; i++) {
						const want = deriveReference(micros[i], gMicros);
						const d = micros[i] - gMicros;
						const near = micros[i] !== TIME_NULL_MICROS && d < NEAR && d > -NEAR;
						if (near) checkedNear++;
						if (Object.is(got[i], want)) continue;
						wrong++;
						if (near) wrongNear++;
						// A fused multiply-add is a last bit: how far, as a share of the value.
						const share = Math.abs(got[i] - want) / Math.max(Math.abs(want), 1e-30);
						if (share > worstShare) worstShare = share;
					}
					checked += n;
				}
			}
			const error = await device.popErrorScope();
			if (error) throw new Error(error.message);
			for (const b of [source, derived, params, read, resolved, stamps]) b?.destroy();
			querySet?.destroy();
			const info = device.adapterInfo;
			deriveResult = {
				rows: n,
				runs: wall.length,
				checked,
				differFromReference: wrong,
				checkedNear,
				differNear: wrongNear,
				largestDifferenceShare: worstShare,
				gpuMsMedian: median(gpu),
				gpuMsMax: gpu.length ? Math.max(...gpu) : null,
				submitToDoneMsMedian: median(wall),
				submitToDoneMsMax: Math.max(...wall),
				timestampQueries: timed
			};
			const blob = new Blob(
				[
					JSON.stringify({
						page: 'time-precision',
						check: 'derive kernel',
						userAgent: navigator.userAgent,
						adapter: info ? { vendor: info.vendor, architecture: info.architecture } : null,
						...deriveResult,
						gpuMs: gpu,
						submitToDoneMs: wall
					})
				],
				{ type: 'application/json' }
			);
			const a = document.createElement('a');
			a.href = URL.createObjectURL(blob);
			a.download = 'time-derive.json';
			a.click();
			URL.revokeObjectURL(a.href);
		} catch (error) {
			deriveFailed = String(error?.message ?? error);
		} finally {
			deriveRunning = false;
		}
	}

	// --- The exact value from this DuckDB ---------------------------------

	let exactResult = $state('');

	// --- What the exact value costs a row query ---------------------------

	let costResult = $state('');
	/**
	 * A mark's row query with and without its time channel's exact value, on
	 * this DuckDB, and what its parts cost (the variants below): the same
	 * rows, in turn, seven times each at 200K and at 2M rows, from submit to
	 * the Arrow result in JS. Each statement differs
	 * by a comment, so none is answered from the engine's cache. Saved as
	 * time-exact-cost.json.
	 */
	async function exactCost() {
		costResult = 'running…';
		try {
			const origin = Date.parse(`${BASE}T00:00:00Z`) / 1000;
			const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
			const out = [];
			let nonce = 0;
			for (const n of [200_000, 2_000_000]) {
				await queryEngine.exec(`
					CREATE OR REPLACE TABLE tp_cost AS
					SELECT make_timestamp(epoch_us(TIMESTAMP '${BASE}') + CAST((hash(i * 7 + 1) % 1000000) / 1000000.0 * ${SPAN} * 1e6 AS BIGINT)) AS ts,
						CAST((hash(i * 7 + 2) % 1000000) / 10000.0 AS REAL) AS y
					FROM range(0, ${n}) r(i)
				`);
				const x = `CAST((epoch(ts) - ${origin}) AS REAL) AS x, y`;
				const us = `(epoch_us(ts) - CAST(${origin} AS BIGINT) * 1000000)`;
				const variants = {
					// The mark's query on main.
					float: `SELECT ${x} FROM tp_cost`,
					// With the exact value as the library selects it (sql/time-micros.ts): one BIGINT, a NULL its sentinel.
					exact: `SELECT ${x}, ${timeMicrosSql('ts')} AS u FROM tp_cost`,
					// The same without the sentinel: what the COALESCE costs.
					raw: `SELECT ${x}, epoch_us(ts) AS u FROM tp_cost`,
					// A connected mark's query: ordered by the channel, as on main.
					floatOrdered: `SELECT ${x} FROM tp_cost ORDER BY x`,
					// The same with the exact value, and ordered by it after the channel (where the f32 ties).
					exactOrdered: `SELECT ${x}, ${timeMicrosSql('ts')} AS u FROM tp_cost ORDER BY x, u`,
					// Ordered by the exact value ALONE (it orders as the channel does): one key, not two.
					exactAlone: `SELECT ${x}, ${timeMicrosSql('ts')} AS u FROM tp_cost ORDER BY u`,
					// The exact value carried but the order the f32's alone: what the longer key costs, apart from the column.
					exactByFloat: `SELECT ${x}, ${timeMicrosSql('ts')} AS u FROM tp_cost ORDER BY x`,
					// Two INTEGER columns that cost nothing to compute: what carrying 8 more bytes a row costs alone.
					carry: `SELECT ${x}, CAST(y AS INTEGER) AS s, CAST(y AS INTEGER) AS n FROM tp_cost`,
					// Split into whole seconds and nanoseconds in SQL, as it was first built: a 64-bit division a row.
					split: `SELECT ${x}, CAST(${us} // 1000000 AS INTEGER) AS s, CAST((${us} % 1000000) * 1000 AS INTEGER) AS n FROM tp_cost`
				};
				const kinds = Object.keys(variants);
				const ms = Object.fromEntries(kinds.map((k) => [k, []]));
				for (let run = 0; run < 8; run++) {
					// Each in turn, the order turned each run.
					for (let i = 0; i < kinds.length; i++) {
						const kind = kinds[(i + run) % kinds.length];
						const sql = `${variants[kind]} /* ${nonce++} */`;
						const t = performance.now();
						const table = await queryEngine.query(sql);
						const took = performance.now() - t;
						if (table.numRows !== n) throw new Error(`${table.numRows} rows of ${n}`);
						// The first of each is a warm-up.
						if (run > 0) ms[kind].push(took);
					}
				}
				out.push({
					rows: n,
					medians: Object.fromEntries(kinds.map((k) => [k, median(ms[k])])),
					runs: ms
				});
			}
			await queryEngine.exec(`DROP TABLE IF EXISTS tp_cost`);
			const version = (await queryEngine.query(`SELECT version() AS v`)).toArray()[0].v;
			costResult = out
				.map(
					(r) =>
						`${r.rows / 1000}K rows: ` +
						Object.entries(r.medians)
							.map(([k, v]) => `${k} ${fmt(v, 1)} ms`)
							.join(', ')
				)
				.join('; ');
			const blob = new Blob(
				[
					JSON.stringify({
						page: 'time-precision',
						check: 'exact cost',
						duckdb: String(version),
						userAgent: navigator.userAgent,
						results: out
					})
				],
				{ type: 'application/json' }
			);
			const a = document.createElement('a');
			a.href = URL.createObjectURL(blob);
			a.download = 'time-exact-cost.json';
			a.click();
			URL.revokeObjectURL(a.href);
		} catch (error) {
			costResult = `Exact cost failed: ${String(error?.message ?? error)}`;
		}
	}

	// --- What a brush's predicate on a time axis costs --------------------

	let brushResult = $state('');
	/**
	 * A brush on a time axis filters the other charts' rows by a range of the
	 * time column. Four ways to write it, over 2M rows, each a count of the
	 * rows in a brush a tenth of the extent wide and in one a thousandth
	 * wide, nine times in turn (the first a warm-up):
	 *
	 *   float    as on main: the column as an f32 of seconds from the origin
	 *   double   the same as a DOUBLE, from integer microseconds: exact
	 *   micros   the column's microseconds against integer bounds: exact
	 *   column   the column itself against timestamp bounds: exact, and the
	 *            only one the database can answer from its min/max statistics
	 *
	 * Rows are counted too: the three exact forms must agree; the float may
	 * differ by the rows within its rounding of a bound. Saved as
	 * time-brush-cost.json.
	 */
	async function brushCost() {
		brushResult = 'running…';
		try {
			const origin = Date.parse(`${BASE}T00:00:00Z`) / 1000;
			const originUs = BigInt(origin) * 1_000_000n;
			const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
			const n = 2_000_000;
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE tp_cost AS
				SELECT make_timestamp(epoch_us(TIMESTAMP '${BASE}') + CAST((hash(i * 7 + 1) % 1000000) / 1000000.0 * ${SPAN} * 1e6 AS BIGINT)) AS ts,
					CAST((hash(i * 7 + 2) % 1000000) / 10000.0 AS REAL) AS y
				FROM range(0, ${n}) r(i)
			`);
			const out = [];
			let nonce = 0;
			for (const [name, share] of [
				['a tenth', 0.1],
				['a thousandth', 0.001]
			]) {
				// In the last year, ten years out: where the f32 is coarsest.
				const lo = SPAN * 0.95;
				const hi = lo + SPAN * share;
				const loUs = originUs + BigInt(Math.ceil(lo * 1e6));
				const hiUs = originUs + BigInt(Math.floor(hi * 1e6));
				const variants = {
					float: `CAST((epoch(ts) - ${origin}) AS REAL) BETWEEN ${Math.fround(lo)} AND ${Math.fround(hi)}`,
					double: `CAST(epoch_us(ts) - ${originUs} AS DOUBLE) / 1000000 BETWEEN ${lo} AND ${hi}`,
					micros: `epoch_us(ts) BETWEEN ${loUs} AND ${hiUs}`,
					column: `ts BETWEEN make_timestamp(${loUs}) AND make_timestamp(${hiUs})`
				};
				const kinds = Object.keys(variants);
				const ms = Object.fromEntries(kinds.map((k) => [k, []]));
				const rows = {};
				for (let run = 0; run < 10; run++) {
					for (let i = 0; i < kinds.length; i++) {
						const kind = kinds[(i + run) % kinds.length];
						const sql = `SELECT count(*) AS c FROM tp_cost WHERE ${variants[kind]} /* ${nonce++} */`;
						const t = performance.now();
						const table = await queryEngine.query(sql);
						const took = performance.now() - t;
						rows[kind] = Number(table.toArray()[0].c);
						if (run > 0) ms[kind].push(took);
					}
				}
				out.push({
					brush: name,
					rows,
					medians: Object.fromEntries(kinds.map((k) => [k, median(ms[k])])),
					runs: ms
				});
			}
			await queryEngine.exec(`DROP TABLE IF EXISTS tp_cost`);
			const version = (await queryEngine.query(`SELECT version() AS v`)).toArray()[0].v;
			brushResult = out
				.map(
					(r) =>
						`${r.brush}: ` +
						Object.entries(r.medians)
							.map(([k, v]) => `${k} ${fmt(v, 1)} ms (${r.rows[k]} rows)`)
							.join(', ')
				)
				.join('; ');
			const blob = new Blob(
				[
					JSON.stringify({
						page: 'time-precision',
						check: 'brush cost',
						duckdb: String(version),
						userAgent: navigator.userAgent,
						sourceRows: n,
						results: out
					})
				],
				{ type: 'application/json' }
			);
			const a = document.createElement('a');
			a.href = URL.createObjectURL(blob);
			a.download = 'time-brush-cost.json';
			a.click();
			URL.revokeObjectURL(a.href);
		} catch (error) {
			brushResult = `Brush cost failed: ${String(error?.message ?? error)}`;
		}
	}

	async function sqlExact() {
		exactResult = 'running…';
		try {
			const origin = BigInt(Date.parse(`${BASE}T00:00:00Z`)) * 1000n;
			const far = 150n * 365n * 86400n * 1_000_000n;
			// Microseconds since the epoch: around an instant, far either side (past 32 bits of seconds), before 1970.
			const cases = [
				0n,
				1n,
				-1n,
				origin,
				origin + 1n,
				origin + 999_999n,
				origin + 1_000_001n,
				origin - 1n,
				origin - 1_000_001n,
				origin + 123_456_789_012n,
				origin + far + 250_001n,
				origin - far - 250_001n
			];
			const values = cases.map((us, i) => `(${i}, make_timestamp(${us}))`).join(', ');
			await queryEngine.exec(
				`CREATE OR REPLACE TABLE tp_split AS SELECT * FROM (VALUES ${values}, (${cases.length}, NULL)) v(i, ts)`
			);
			const m = timeMicrosSql('ts');
			const table = await queryEngine.query(
				`SELECT i::INTEGER AS i, ${m} AS m, CAST(${m} AS VARCHAR) AS text, typeof(${m}) AS type FROM tp_split ORDER BY i`
			);
			// What the store uploads: the batch's own values, which must be an i64 array.
			const batch = table.getChild('m')?.data?.[0]?.values;
			const arrow = batch?.constructor?.name ?? 'none';
			const version = (await queryEngine.query(`SELECT version() AS v`)).toArray()[0].v;
			// By column, and never the i64 column as JS numbers: Arrow's reader
			// refuses one past 2^53, which the NULL's sentinel is.
			const texts = table.getChild('text').toArray();
			const types = table.getChild('type').toArray();
			const out = Array.from(texts, (text, i) => {
				const r = { text, type: types[i] };
				const want = String(i < cases.length ? cases[i] : TIME_NULL_MICROS);
				return {
					want,
					got: String(r.text),
					fromBatch: batch instanceof BigInt64Array ? String(batch[i]) : null,
					type: r.type,
					ok:
						String(r.text) === want &&
						r.type === 'BIGINT' &&
						batch instanceof BigInt64Array &&
						String(batch[i]) === want
				};
			});
			// A TIMESTAMPTZ is its own instant whatever the session's zone (no cast to TIMESTAMP on the way).
			// Under the session's zone as it is, not one set here: the browser's
			// own reads back as an offset ('UTC+0100') that neither SET nor RESET
			// takes, so a zone set for the check could not be put back. Any zone
			// but UTC shows a shift (a cast to TIMESTAMP on the way would be one).
			let zone = 'not run';
			try {
				const session = String(
					(await queryEngine.query(`SELECT current_setting('TimeZone') AS z`)).toArray()[0].z
				);
				const tz = timeMicrosSql(`TIMESTAMPTZ '${BASE} 00:00:00.000001+00'`);
				const got = String(
					(await queryEngine.query(`SELECT CAST(${tz} AS VARCHAR) AS t`)).toArray()[0].t
				);
				zone = `${got === String(origin + 1n) ? 'right' : `wrong: ${got}`} (session ${session})`;
			} catch (error) {
				zone = `failed: ${String(error?.message ?? error)}`;
			}
			const wrong = out.filter((r) => !r.ok).length;
			exactResult = `DuckDB ${version}: ${out.length - wrong} of ${out.length} right, batches ${arrow}, TIMESTAMPTZ ${zone}`;
			const w = { micros: m, arrow, zone };
			const blob = new Blob(
				[
					JSON.stringify({
						page: 'time-precision',
						check: 'sql split',
						duckdb: String(version),
						userAgent: navigator.userAgent,
						sql: w,
						wrong,
						rows: out
					})
				],
				{ type: 'application/json' }
			);
			const a = document.createElement('a');
			a.href = URL.createObjectURL(blob);
			a.download = 'time-exact-sql.json';
			a.click();
			URL.revokeObjectURL(a.href);
		} catch (error) {
			exactResult = `SQL exact failed: ${String(error?.message ?? error)}`;
		}
	}
</script>

<div class="page">
	<h2>Time precision: ten years, exact at any zoom</h2>
	{#if failed}
		<p>Failed: {failed}</p>
	{:else if !loaded}
		<p>Making {rows.toLocaleString()} rows over {YEARS} years…</p>
	{:else}
		<p class="controls">
			{#each VIEWS as v (v[0])}
				<button class:on={view === v[0]} onclick={() => show(v[0])}>{v[0]}</button>
			{/each}
			<button onclick={save}>Save log</button>
			{#if saved}<span>saved time-precision.json</span>{/if}
			<button disabled={deriveRunning} onclick={deriveCheck}>
				Derive at {(DERIVE_ROWS / 1e6).toFixed(1)}M
			</button>
			{#if deriveFailed}<span>Derive failed: {deriveFailed}</span>{/if}
			<button onclick={readOrigins}>GPU origins</button>
			<label><input type="checkbox" bind:checked={histogram} /> histogram</label>
			<label><input type="checkbox" bind:checked={histogramAlone} /> histogram alone</label>
			<button disabled={mountRunning} onclick={mountCheck}>Mount check</button>
			{#if mountResult}<span>{mountResult}</span>{/if}
			<button disabled={resetRunning} onclick={resetCheck}>Reset check</button>
			{#if resetResult}<span>{resetResult}</span>{/if}
			<button onclick={sqlExact}>SQL exact</button>
			<button onclick={exactCost}>Exact cost</button>
			{#if costResult}<span>{costResult}</span>{/if}
			<button onclick={brushCost}>Brush cost</button>
			{#if brushResult}<span>{brushResult}</span>{/if}
			{#if exactResult}<span>{exactResult}</span>{/if}
			{#if deriveResult}
				<span>
					{deriveResult.differFromReference} of {deriveResult.checked} differ ({deriveResult.differNear}
					of {deriveResult.checkedNear} near g, largest share {deriveResult.largestDifferenceShare.toExponential(
						1
					)}); GPU
					{fmt(deriveResult.gpuMsMedian, 3)} ms; submit to done
					{fmt(deriveResult.submitToDoneMsMedian, 2)} ms
				</span>
			{/if}
		</p>
		{#if origins}
			<p class="note">
				{#each origins.scales as o, i (i)}
					<span
						>{o.name}: origin {o.gpuOrigin} s, {o.exactWanted ? 'exact wanted' : 'floats'}, {o.allDerived
							? 'derived'
							: 'not derived'}, due {o.due};
					</span>
				{/each}
				{#each origins.scales as o, i (i)}
					<span>guard off {o.guard.offs}×, reset {o.guard.resets}×, last “{o.guard.last}”; </span>
				{/each}
				steps {origins.steps} ({origins.hardSteps} hard); frames drawn at another origin {origins.stale}{origins.staleLast
					? ` (last: ${origins.staleLast})`
					: ''}; held {origins.held.sources} sources, {origins.held.derived} derived,
				{origins.held.bytes} bytes
			</p>
		{/if}
		<div class="charts" bind:this={chartEl}>
			<div class="chart">
				<ChartContainer xZoomLimit={DEEP} xLabel="ts" yLabel="y (every row)">
					<AxisLeft />
					<AxisBottom />
					<DotsMark table="tp" x="ts" y="y" r={2} opacity={0.5} tooltip={false} />
					<IntervalX />
					<RuleMarkX table="tp" x="ts" transforms={RULES} stroke="#16a34a" />
					<TextMark table="tp" x="ts" y="y" text="y" transforms={RULES} dy={-8} />
					{#if pinned}
						<LineMark table="tp" x="ts" y={count()} transforms={RULES} stroke="#dc2626" />
					{/if}
				</ChartContainer>
			</div>
			{#if histogram}
				<div class="chart">
					<ChartContainer
						xZoomLimit={DEEP}
						xLabel="ts"
						yLabel="rows a bin (on the scatter's scale)"
					>
						<AxisLeft />
						<AxisBottom />
						<RectYMark table="tp" x={bin('ts')} y={count()} inset={0.5} />
					</ChartContainer>
				</div>
			{/if}
			<div class="chart">
				<ChartContainer xZoomLimit={DEEP} xLabel="ts" yLabel="rows a bin, as dots">
					<AxisLeft />
					<AxisBottom />
					<DotsMark table="tp" x={bin('ts')} y={count()} r={3} tooltip={false} />
				</ChartContainer>
			</div>
			{#if histogramAlone}
				<div class="chart">
					<ChartContainer
						xScale={false}
						xZoomLimit={DEEP}
						xLabel="ts"
						yLabel="rows a bin (a time scale of its own)"
					>
						<AxisLeft />
						<AxisBottom />
						<RectYMark table="tp" x={bin('ts')} y={count()} inset={0.5} />
					</ChartContainer>
				</div>
			{/if}
			<div class="chart">
				<ChartContainer xZoomLimit={DEEP} xLabel="ts" yLabel="y (the wave)">
					<AxisLeft />
					<AxisBottom />
					<LineMark table="tp_wave" x="ts" y="y" strokeWidth={1.5} />
				</ChartContainer>
			</div>
			<div class="chart">
				<ChartContainer xZoomLimit={DEEP} xLabel="ts" yLabel="y (the wave, an area)">
					<AxisLeft />
					<AxisBottom />
					<AreaMarkY table="tp_wave" x="ts" y="y" stroke="black" strokeWidth={1.5} />
				</ChartContainer>
			</div>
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
	button.on {
		font-weight: 700;
	}
	.charts {
		display: grid;
		grid-template-columns: 1fr;
		gap: 16px;
	}
	.chart {
		width: 100%;
		height: 300px;
	}
</style>
