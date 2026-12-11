<script>
	/**
	 * What a time axis resolves, far from its origin. A time channel reaches
	 * the GPU as one f32, seconds from the scale's origin t0 (the earliest
	 * row's whole second): `CAST((epoch(ts) - t0) AS REAL)`. An f32 has 24
	 * bits, so ten years from t0 its step is 32 s.
	 *
	 * The table spans ten years. Rows at random over all of it, and a smooth
	 * wave sampled densely in four places: every 0.1 s for an hour one month in
	 * and one year in, every second for the last hour, every 10 ms for the last
	 * minute (the hour's samples stop where the minute's begin: two waves in
	 * one minute would be joined by the line, a spike a second). The scatter
	 * draws every row and has a brush on its time axis (it filters the
	 * histogram: at depth, dragging an end across single dots should take
	 * them in and out one at a time), a histogram counts them on the scatter's own scale (the
	 * same table and column: a mark there that did not follow the GPU origin
	 * would hold the scatter coarse), the line the wave, the area the wave again (on the
	 * line's scale: the same table and column).
	 *
	 * The buttons set the view; the table below says, from the database, what
	 * the view's rows are sent as: how many distinct x values, the step between
	 * them in seconds and in device px of this plot. Save log writes every
	 * view's numbers to time-precision.json.
	 *
	 * GPU check: the same views with a time value held as a PAIR of f32
	 * (`hi = f32(t)`, `lo = f32(t - hi)`, the two in one buffer, hi first) and
	 * the domain start as a pair in the scale's p1 and p4:
	 * `((hi - p1) + (lo - p4)) * p3`. 4096 instants a view, computed on this
	 * device in a compute pass and in a vertex stage (a point an instant into
	 * an r32float row), read back, and set against the exact position and
	 * against the same arithmetic step by step in f32 in JS. A compiler that
	 * rearranges the sum loses the pair's precision (the control is that
	 * rearrangement written out), so several forms are tried (FORMS), one of
	 * them taking the large difference in whole seconds as integers. Saved as
	 * time-pair-gpu.json.
	 *
	 * Derive at 2M: the library's kernel (time-derive.ts) that turns a time
	 * column held exactly, as an i64 of microseconds since the epoch a row,
	 * into the f32 the shaders read, seconds from a point g near the view. 2M
	 * rows over ten years (every thousandth a NULL), derived for twenty
	 * different g in turn: every row read back and set against the kernel's
	 * arithmetic in JS (rows within 71 minutes of g counted apart: those are
	 * bit for bit; further out a device may differ in a last bit), and the
	 * pass timed (the GPU's own clock where the device has timestamp queries,
	 * and submit to done). What a step of g costs. Saved as time-derive.json. ?derive=N for other
	 * row counts.
	 *
	 * SQL exact: the exact value from the database (sql/time-micros.ts: the
	 * instant's microseconds, one BIGINT), on THIS DuckDB (the browser's is
	 * older than the tests'): instants around an origin, 150 years either
	 * side, before 1970, and a NULL; that a result's batch holds them as a
	 * BigInt64Array (what is uploaded); and a TIMESTAMPTZ under the session's
	 * time zone. Saved as time-exact-sql.json.
	 *
	 * Words cost: the row query with and without the exact value, and its
	 * parts. Saved as time-exact-cost.json.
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
		IntervalX
	} from '$lib/components';
	import { bin } from '$lib/sql/bin';
	import { count } from '@uwdata/mosaic-sql';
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
	if (typeof window !== 'undefined') {
		observeTransitions((record) => {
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
	let measured = $state([]);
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
				guard: { ...s.guardStats }
			})),
			hardSteps: gpuCoordinator.timeOriginHardSteps,
			steps: gpuCoordinator.timeOriginSteps,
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
			const before = { origin: scatter().gpuOriginNow, guard: { ...scatter().guardStats } };
			histogram = true;
			// Its query, its result, its bars: the scale all derived again.
			await sleep(400);
			const settled = await until(() => scatter().allDerived, 8000);
			await sleep(800);
			const after = { origin: scatter().gpuOriginNow, guard: { ...scatter().guardStats } };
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

	/**
	 * A view's rows as the database sends them: the mark's own select
	 * (MarkLifecycleV2: `CAST((epoch(col) - t0) AS REAL)`), t0 the scale's.
	 */
	async function measure(v) {
		const scale = timeScales()[0];
		if (!scale) return null;
		const t0 = scale.originSeconds;
		const shift = Date.parse(`${BASE}T00:00:00Z`) / 1000 - t0;
		const sent = `CAST((epoch(ts) - ${t0}) AS REAL)`;
		const exact = `(epoch(ts) - ${t0})`;
		const where = `${exact} >= ${v[1] + shift} AND ${exact} <= ${v[1] + shift + v[2]}`;
		const a = (
			await queryEngine.query(
				`SELECT count(*)::DOUBLE AS n, count(DISTINCT ${sent})::DOUBLE AS d,
					max(abs(${sent}::DOUBLE - ${exact})) AS err FROM tp WHERE ${where}`
			)
		).toArray()[0];
		const s = (
			await queryEngine.query(
				`WITH o AS (SELECT DISTINCT ${sent} AS o FROM tp WHERE ${where}),
					g AS (SELECT o - lag(o) OVER (ORDER BY o) AS d FROM o)
				SELECT min(d)::DOUBLE AS step FROM g WHERE d > 0`
			)
		).toArray()[0];
		const w = plotWidth();
		const step = s?.step == null ? null : Number(s.step);
		return {
			view: v[0],
			seconds: v[2],
			rows: Number(a.n),
			distinctX: Number(a.d),
			stepSeconds: step,
			stepPx: step == null ? null : (step / v[2]) * w,
			maxErrorSeconds: Number(a.err),
			maxErrorPx: (Number(a.err) / v[2]) * w
		};
	}

	async function measureAll() {
		const out = [];
		for (const v of VIEWS) out.push(await measure(v));
		measured = out.filter(Boolean);
	}

	async function save() {
		await measureAll();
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
					userAgent: navigator.userAgent,
					views: measured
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

	async function go(name) {
		show(name);
		await sleep(900);
		await measureAll();
	}

	const fmt = (v, digits = 2) => (v == null ? '' : Number(v).toFixed(digits));

	// --- The pair on this device ------------------------------------------

	const N = 4096;
	const f = Math.fround;
	/** A value as a pair: the nearest f32, and what it left out. */
	const split = (x) => {
		const hi = f(x);
		return [hi, f(x - hi)];
	};
	/**
	 * The forms tried, each with the statements before its expression and the
	 * same arithmetic step by step in f32 (`emu`, of row i of the arrays `d`).
	 * `x`, `y`: the pair. `w`: the same instant as whole seconds (an i32's
	 * bits) and the fraction of a second (an f32's), for the form that takes
	 * the large difference in integers, which no float rule can rearrange.
	 */
	const FORMS = [
		{
			name: 'as written',
			pre: '',
			expr: '((x - p.p1) + (y - p.p4)) * p.p3',
			emu: (d, i) => f(f(f(d.hi[i] - d.p1) + f(d.lo[i] - d.p4)) * d.p3)
		},
		{
			name: 'rearranged (control)',
			pre: '',
			expr: '((x + y) - (p.p1 + p.p4)) * p.p3',
			emu: (d, i) => f(f(f(d.hi[i] + d.lo[i]) - f(d.p1 + d.p4)) * d.p3)
		},
		{
			name: 'two statements',
			pre: 'let dx = x - p.p1; let dy = y - p.p4;',
			expr: '(dx + dy) * p.p3',
			emu: (d, i) => f(f(f(d.hi[i] - d.p1) + f(d.lo[i] - d.p4)) * d.p3)
		},
		{
			name: 'through bits',
			pre: 'let dx = bitcast<f32>(bitcast<u32>(x - p.p1)); let dy = bitcast<f32>(bitcast<u32>(y - p.p4));',
			expr: '(dx + dy) * p.p3',
			emu: (d, i) => f(f(f(d.hi[i] - d.p1) + f(d.lo[i] - d.p4)) * d.p3)
		},
		{
			name: 'two products',
			pre: '',
			expr: '(x - p.p1) * p.p3 + (y - p.p4) * p.p3',
			emu: (d, i) => f(f(f(d.hi[i] - d.p1) * d.p3) + f(f(d.lo[i] - d.p4) * d.p3))
		},
		{
			name: 'integer seconds',
			pre: 'let ds = bitcast<i32>(w[i]) - p.s1; let fr = bitcast<f32>(w[i + n]);',
			expr: '(f32(ds) + (fr - p.f1)) * p.p3',
			emu: (d, i) => f(f(f(d.sec[i] - d.s1) + f(d.frac[i] - d.f1)) * d.p3)
		},
		{
			// Both words integers: whole seconds and nanoseconds. The seconds'
			// difference unsigned (a span past 2^31 s does not wrap), a borrow
			// where the view crosses a second, so the nanoseconds' difference is
			// small whenever the view is.
			name: 'integer seconds and nanoseconds',
			pre: `let sec = bitcast<i32>(z[i]); let ns = bitcast<i32>(z[i + n]);
  let di = sec - p.s1;
  var ds = select(-f32(bitcast<u32>(p.s1) - bitcast<u32>(sec)), f32(bitcast<u32>(sec) - bitcast<u32>(p.s1)), sec >= p.s1);
  var dn = ns - p.n1;
  if (di == 1 && dn < 0) { ds = 0.0; dn = dn + 1000000000; }
  if (di == -1 && dn > 0) { ds = 0.0; dn = dn - 1000000000; }`,
			expr: '(ds + f32(dn) * 1e-9) * p.p3',
			emu: (d, i) => {
				const di = d.sec[i] - d.s1;
				let ds = f(di);
				let dn = d.ns[i] - d.n1;
				if (di === 1 && dn < 0) {
					ds = 0;
					dn += 1e9;
				} else if (di === -1 && dn > 0) {
					ds = 0;
					dn -= 1e9;
				}
				return f(f(ds + f(f(dn) * f(1e-9))) * d.p3);
			}
		},
		{
			name: 'lo alone (is it read?)',
			pre: '',
			expr: 'y + p.p4 * 0.0',
			emu: (d, i) => d.lo[i],
			diagnostic: true
		}
	];
	const HEAD = /* wgsl */ `
struct P { p1: f32, p4: f32, p3: f32, n: f32, s1: i32, f1: f32, n1: i32, b: f32 };
@group(0) @binding(0) var<storage, read> v: array<f32>;
@group(0) @binding(1) var<uniform> p: P;
@group(0) @binding(3) var<storage, read> w: array<u32>;
@group(0) @binding(4) var<storage, read> z: array<u32>;
`;
	const computeWgsl = (form) => /* wgsl */ `${HEAD}
@group(0) @binding(2) var<storage, read_write> out: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let n = u32(p.n);
  let i = id.x;
  if (i >= n) { return; }
  let x = v[i];
  let y = v[i + n];
  let keep = w[i] + z[i];
  ${form.pre}
  out[i] = ${form.expr};
}`;
	const renderWgsl = (form) => /* wgsl */ `${HEAD}
struct O { @builtin(position) pos: vec4<f32>, @location(0) @interpolate(flat) t: f32 };
@vertex fn vs(@builtin(vertex_index) i: u32) -> O {
  let n = u32(p.n);
  let x = v[i];
  let y = v[i + n];
  let keep = w[i] + z[i];
  ${form.pre}
  var o: O;
  o.t = ${form.expr};
  o.pos = vec4<f32>((f32(i) + 0.5) / p.n * 2.0 - 1.0, 0.0, 0.0, 1.0);
  return o;
}
@fragment fn fs(o: O) -> @location(0) vec4<f32> { return vec4<f32>(o.t, 0.0, 0.0, 1.0); }`;

	let gpuRows = $state([]);
	let gpuRunning = $state(false);
	let gpuFailed = $state('');

	async function readBuffer(buffer) {
		await buffer.mapAsync(GPUMapMode.READ);
		const copy = new Float32Array(buffer.getMappedRange().slice(0));
		buffer.unmap();
		return copy;
	}

	async function gpuCheck() {
		gpuRunning = true;
		gpuFailed = '';
		try {
			if (!(await gpuCoordinator.ready)) throw new Error('no WebGPU device');
			const device = gpuCoordinator.device;
			device.pushErrorScope('validation');
			const width = plotWidth();
			const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
			const values = device.createBuffer({ size: N * 8, usage: storage });
			const whole = device.createBuffer({ size: N * 8, usage: storage });
			const nanos = device.createBuffer({ size: N * 8, usage: storage });
			const params = device.createBuffer({
				size: 32,
				usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
			});
			const out = device.createBuffer({
				size: N * 4,
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
			});
			const read = device.createBuffer({
				size: N * 4,
				usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
			});
			const row = device.createTexture({
				size: [N, 1],
				format: 'r32float',
				usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
			});
			const stages = [];
			for (const form of FORMS) {
				stages.push({
					form,
					stage: 'compute',
					pipeline: device.createComputePipeline({
						layout: 'auto',
						compute: { module: device.createShaderModule({ code: computeWgsl(form) }) }
					})
				});
				const module = device.createShaderModule({ code: renderWgsl(form) });
				stages.push({
					form,
					stage: 'vertex',
					pipeline: device.createRenderPipeline({
						layout: 'auto',
						vertex: { module },
						fragment: { module, targets: [{ format: 'r32float' }] },
						primitive: { topology: 'point-list' }
					})
				});
			}
			const results = [];
			const d = {
				hi: new Float32Array(N),
				lo: new Float32Array(N),
				sec: new Int32Array(N),
				frac: new Float32Array(N),
				ns: new Int32Array(N),
				p1: 0,
				p4: 0,
				p3: 0,
				s1: 0,
				f1: 0,
				n1: 0
			};
			const exact = new Float64Array(N);
			const one = new Float32Array(N);
			// The uniform, as bytes: floats and one integer side by side.
			const bytes = new ArrayBuffer(32);
			const asFloats = new Float32Array(bytes);
			const asInts = new Int32Array(bytes);
			for (const [name, from, span] of [
				...VIEWS,
				['the last second', SPAN - 1, 1],
				['a millisecond across a second', SPAN - 0.0005, 0.001],
				['100 µs across a second', SPAN - 0.00005, 0.0001],
				['100 µs in mid second', SPAN - 0.5, 0.0001],
				// An origin in the middle of the data: 127 years, past what an i32 difference holds.
				['127 years around the origin', -2_000_000_000, 4_000_000_000]
			]) {
				[d.p1, d.p4] = split(from);
				d.p3 = f(1 / span);
				d.s1 = Math.floor(from);
				d.n1 = Math.round((from - d.s1) * 1e9);
				d.f1 = f(d.n1 / 1e9);
				// Instants across the view, as whole seconds and nanoseconds; the
				// same instant as one number for the float forms.
				for (let i = 0; i < N; i++) {
					const u = ((i + 0.37) / N) * span;
					const offSec = Math.floor(u);
					const offNs = Math.round((u - offSec) * 1e9);
					let ns = d.n1 + offNs;
					let sec = d.s1 + offSec;
					if (ns >= 1e9) {
						ns -= 1e9;
						sec += 1;
					}
					d.sec[i] = sec;
					d.ns[i] = ns;
					d.frac[i] = f(ns / 1e9);
					const t = sec + ns / 1e9;
					[d.hi[i], d.lo[i]] = split(t);
					exact[i] = (offSec + offNs / 1e9) / span;
					one[i] = f(f(f(t) - f(from)) * d.p3);
				}
				device.queue.writeBuffer(values, 0, d.hi);
				device.queue.writeBuffer(values, N * 4, d.lo);
				device.queue.writeBuffer(whole, 0, d.sec);
				device.queue.writeBuffer(whole, N * 4, d.frac);
				device.queue.writeBuffer(nanos, 0, d.sec);
				device.queue.writeBuffer(nanos, N * 4, d.ns);
				asFloats.set([d.p1, d.p4, d.p3, N]);
				asInts[4] = d.s1;
				asFloats[5] = d.f1;
				asInts[6] = d.n1;
				device.queue.writeBuffer(params, 0, bytes);
				let oneErr = 0;
				for (let i = 0; i < N; i++) oneErr = Math.max(oneErr, Math.abs(one[i] - exact[i]) * width);
				for (const { form, stage, pipeline } of stages) {
					const encoder = device.createCommandEncoder();
					const entries = [
						{ binding: 0, resource: { buffer: values } },
						{ binding: 1, resource: { buffer: params } },
						{ binding: 3, resource: { buffer: whole } },
						{ binding: 4, resource: { buffer: nanos } }
					];
					if (stage === 'compute') {
						const group = device.createBindGroup({
							layout: pipeline.getBindGroupLayout(0),
							entries: [...entries, { binding: 2, resource: { buffer: out } }]
						});
						const pass = encoder.beginComputePass();
						pass.setPipeline(pipeline);
						pass.setBindGroup(0, group);
						pass.dispatchWorkgroups(N / 64);
						pass.end();
						encoder.copyBufferToBuffer(out, 0, read, 0, N * 4);
					} else {
						const group = device.createBindGroup({
							layout: pipeline.getBindGroupLayout(0),
							entries
						});
						const pass = encoder.beginRenderPass({
							colorAttachments: [
								{
									view: row.createView(),
									clearValue: { r: -1, g: 0, b: 0, a: 0 },
									loadOp: 'clear',
									storeOp: 'store'
								}
							]
						});
						pass.setPipeline(pipeline);
						pass.setBindGroup(0, group);
						pass.draw(N);
						pass.end();
						encoder.copyTextureToBuffer({ texture: row }, { buffer: read, bytesPerRow: N * 4 }, [
							N,
							1
						]);
					}
					device.queue.submit([encoder.finish()]);
					const got = await readBuffer(read);
					let err = 0;
					let emuErr = 0;
					let differ = 0;
					let asOne = 0;
					for (let i = 0; i < N; i++) {
						const emu = form.emu(d, i);
						if (!form.diagnostic) {
							err = Math.max(err, Math.abs(got[i] - exact[i]) * width);
							emuErr = Math.max(emuErr, Math.abs(emu - exact[i]) * width);
						}
						if (!Object.is(got[i], emu)) differ++;
						if (Object.is(got[i], one[i])) asOne++;
					}
					results.push({
						view: name,
						seconds: span,
						stage,
						form: form.name,
						maxErrorPx: form.diagnostic ? null : err,
						differFromEmulation: differ,
						sameAsOneFloat: form.diagnostic ? null : asOne,
						emulationErrorPx: form.diagnostic ? null : emuErr,
						oneFloatErrorPx: oneErr
					});
				}
			}
			const error = await device.popErrorScope();
			if (error) throw new Error(error.message);
			for (const b of [values, whole, nanos, params, out, read]) b.destroy();
			row.destroy();
			gpuRows = results;
			const info = device.adapterInfo;
			const blob = new Blob(
				[
					JSON.stringify({
						page: 'time-precision',
						check: 'pair on the GPU',
						instants: N,
						plotWidthPx: width,
						viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
						userAgent: navigator.userAgent,
						adapter: info
							? {
									vendor: info.vendor,
									architecture: info.architecture,
									device: info.device,
									description: info.description
								}
							: null,
						forms: FORMS.map((x) => ({ name: x.name, pre: x.pre, expr: x.expr })),
						results
					})
				],
				{ type: 'application/json' }
			);
			const a = document.createElement('a');
			a.href = URL.createObjectURL(blob);
			a.download = 'time-pair-gpu.json';
			a.click();
			URL.revokeObjectURL(a.href);
		} catch (error) {
			gpuFailed = String(error?.message ?? error);
		} finally {
			gpuRunning = false;
		}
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

	// --- The two words from this DuckDB ------------------------------------

	let splitResult = $state('');

	// --- What the words cost a row query ----------------------------------

	let costResult = $state('');
	/**
	 * A mark's row query with and without its time channel's exact value, on
	 * this DuckDB, and what its parts cost (the variants below): the same
	 * rows, in turn, seven times each at 200K and at 2M rows, from submit to
	 * the Arrow result in JS. Each statement differs
	 * by a comment, so none is answered from the engine's cache. Saved as
	 * time-exact-cost.json.
	 */
	async function wordsCost() {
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
						check: 'words cost',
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
			costResult = `Words cost failed: ${String(error?.message ?? error)}`;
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

	async function sqlSplit() {
		splitResult = 'running…';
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
			splitResult = `DuckDB ${version}: ${out.length - wrong} of ${out.length} right, batches ${arrow}, TIMESTAMPTZ ${zone}`;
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
			splitResult = `SQL split failed: ${String(error?.message ?? error)}`;
		}
	}
</script>

<div class="page">
	<h2>Time precision: ten years, one f32 a value</h2>
	{#if failed}
		<p>Failed: {failed}</p>
	{:else if !loaded}
		<p>Making {rows.toLocaleString()} rows over {YEARS} years…</p>
	{:else}
		<p class="controls">
			{#each VIEWS as v (v[0])}
				<button class:on={view === v[0]} onclick={() => go(v[0])}>{v[0]}</button>
			{/each}
			<button onclick={save}>Save log</button>
			{#if saved}<span>saved time-precision.json</span>{/if}
			<button disabled={gpuRunning} onclick={gpuCheck}>GPU check: the pair</button>
			{#if gpuFailed}<span>GPU check failed: {gpuFailed}</span>{/if}
			<button disabled={deriveRunning} onclick={deriveCheck}>
				Derive at {(DERIVE_ROWS / 1e6).toFixed(1)}M
			</button>
			{#if deriveFailed}<span>Derive failed: {deriveFailed}</span>{/if}
			<button onclick={readOrigins}>GPU origins</button>
			<label><input type="checkbox" bind:checked={histogram} /> histogram</label>
			<button disabled={mountRunning} onclick={mountCheck}>Mount check</button>
			{#if mountResult}<span>{mountResult}</span>{/if}
			<button onclick={sqlSplit}>SQL exact</button>
			<button onclick={wordsCost}>Words cost</button>
			{#if costResult}<span>{costResult}</span>{/if}
			<button onclick={brushCost}>Brush cost</button>
			{#if brushResult}<span>{brushResult}</span>{/if}
			{#if splitResult}<span>{splitResult}</span>{/if}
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
				steps {origins.steps} ({origins.hardSteps} hard); held {origins.held.sources} sources, {origins
					.held.derived} derived,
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
		{#if measured.length}
			<table>
				<thead>
					<tr>
						<th>view</th><th>rows</th><th>distinct x sent</th><th>step, s</th><th>step, px</th>
						<th>largest error, s</th><th>largest error, px</th>
					</tr>
				</thead>
				<tbody>
					{#each measured as m (m.view)}
						<tr class:on={m.view === view}>
							<td>{m.view}</td><td>{m.rows}</td><td>{m.distinctX}</td>
							<td>{fmt(m.stepSeconds, 4)}</td><td>{fmt(m.stepPx)}</td>
							<td>{fmt(m.maxErrorSeconds, 3)}</td><td>{fmt(m.maxErrorPx)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		{/if}
		{#if gpuRows.length}
			<table>
				<thead>
					<tr>
						<th>view</th><th>stage</th><th>form</th><th>largest error, px</th>
						<th>differ from f32 in JS</th><th>same as one f32</th><th>f32 in JS, px</th>
						<th>one f32 today, px</th>
					</tr>
				</thead>
				<tbody>
					{#each gpuRows as g (g.view + g.stage + g.form)}
						<tr>
							<td>{g.view}</td><td>{g.stage}</td><td>{g.form}</td>
							<td>{fmt(g.maxErrorPx, 4)}</td><td>{g.differFromEmulation} of {N}</td>
							<td>{g.sameAsOneFloat ?? ''}</td><td>{fmt(g.emulationErrorPx, 4)}</td>
							<td>{fmt(g.oneFloatErrorPx)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		{/if}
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
	table {
		margin-top: 16px;
		border-collapse: collapse;
		font-variant-numeric: tabular-nums;
	}
	th,
	td {
		padding: 3px 12px;
		text-align: right;
	}
	th:first-child,
	td:first-child {
		text-align: left;
	}
	tr.on td {
		font-weight: 700;
	}
</style>
