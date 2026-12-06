<script>
	/**
	 * Phase 0 load measurement (proposal_query_scheduling.md): twelve charts on
	 * 200k flights, two per row, so only the top rows are on screen.
	 *
	 *   ?mount=all  every chart mounts (default)
	 *   ?mount=visible  the first eight, the ones on screen in a typical window
	 *   ?mount=top  only the first four
	 *   ?dots=0  without the raw-row scatters (charts 4, 5 and 9)
	 *   ?slow=1  adds dots on a slow view, filtered by the brush
	 *   ?share=N  the lanes' slice share: one slice per N ms (default 10)
	 *   ?cat=1  adds two categorical columns (band: 4 values; route: ~300) and
	 *           bars on them, second and third: the dims chain at scale
	 *   ?joins=N  what the identity view's joins cost: the same rows as two
	 *           tables, flights_one with one categorical column (c1) and
	 *           flights_many with N (c1..cN), a bar chart on each column. Once
	 *           the load is quiet a probe reads c1's id 5 times in turn through
	 *           a view of 1 join, the view a mark on c1 reads, and a view of
	 *           all N (see runJoinProbe), saves the log itself and says Done.
	 *           From N = 3 also two bar charts with more than one categorical
	 *           channel (c1 coloured by c2; the same faceted by c3), a scripted
	 *           drag before the probe so their preagg tables are built, and
	 *           the probe's reads of two and three ids at once.
	 *   ?bounds=1  what a brush's predicate costs and selects on a REAL column
	 *           (intervalPredicate, interactors/brush-utils.ts): a table of its
	 *           own, with a REAL, a DOUBLE and a SMALLINT column and a row
	 *           planted at each f32 around each bound. Once the load is quiet
	 *           the page reads a grouped count under the plain BETWEEN, under
	 *           the brush's predicate and under the comparison in DOUBLE (the
	 *           exact one), 7 times in turn, with each one's plan and row
	 *           count; then saves the log itself and says Done.
	 *
	 * The difference in when the top charts enter is the most query
	 * prioritization could win at load. Every chart shares the "brush"
	 * selection; brushing the first one during or after load measures how long
	 * the re-queries wait. "Save log" downloads every statement the engine sent
	 * (attachQueryLog), with the mount time, for analysis.
	 */
	import * as msql from '@uwdata/mosaic-sql';
	import { count, avg } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { page } from '$app/state';
	import { onMount } from 'svelte';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		RectYMark,
		DotsMark,
		AreaMarkY,
		LineMark,
		BarMarkY,
		IntervalX
	} from '$lib/components';
	import { topN } from '$lib';
	import { bin } from '$lib/sql/bin';
	import { attachQueryLog } from '$lib/query-engine/debug/query-log';
	import { intervalPredicate } from '$lib/interactors/brush-utils';
	import { f32AtLeast, f32AtMost, realLiteral } from '$lib/query-engine/mask-clauses';

	// ?share=N: the lanes' slice share, one slice per N ms (QueryEngineOptions
	// .sliceShareMs), for measuring it.
	const shareParam = Number(page.url.searchParams.get('share'));
	const sliceShareMs = shareParam > 0 ? shareParam : undefined;
	const { queryEngine, gpuCoordinator } = initFjader({ engine: { sliceShareMs } });
	const log = attachQueryLog(queryEngine);
	let mountedAt = 0;
	/** When each chart's entrance started, labelled by its section: { chart, time }. */
	const entrances = [];
	/** Pointer entering a chart's section: { chart, time }, to time hover-intent work. */
	const hovers = [];
	gpuCoordinator.observeEntrances(({ canvas, chartId, time }) => {
		const label = canvas.closest('[data-chart]')?.dataset.chart;
		entrances.push({ chart: label ?? chartId, time });
	});
	function report() {
		log.report();
		console.log('[query-load] entrances, ms after the charts mounted:');
		console.table(entrances.map((e) => ({ chart: e.chart, ms: +(e.time - mountedAt).toFixed(0) })));
	}
	const mount = page.url.searchParams.get('mount') ?? 'all';
	// ?tooltipSort=on: the scatters' tooltip tables written with ORDER BY (the
	// default is unsorted), to compare write and hover lookup times.
	const tooltipSort = page.url.searchParams.get('tooltipSort');
	const tooltip =
		tooltipSort === 'on'
			? { sortTable: true }
			: tooltipSort === 'off'
				? { sortTable: false }
				: true;
	// ?scale=10: the flights table times ten (2M rows), each copy jittered, to
	// measure on data the size users have.
	const scale = Math.max(1, Number(page.url.searchParams.get('scale') ?? 1) || 1);
	let isLoaded = $state(false);

	/**
	 * A drag that is the same on every run, for comparing branches: real pointer
	 * events on chart 1, through the chart's own hit test and the brush's code.
	 * Enters the chart, waits 1.5 s so the hover's preagg builds are done (the
	 * steady state), then sweeps the brush's far edge from 20% to 80% of the
	 * plot and back over 2 s, one move per frame. Recorded in the log as
	 * `drag: { start, end }`.
	 *
	 * Pointer id 1 is the mouse, always an active pointer, so the brush's
	 * setPointerCapture succeeds (a failure would start no drag, and the log
	 * would show no brush queries). That capture is real: the REAL mouse's moves
	 * also go to chart 1 until the script's pointerup, so don't move the mouse
	 * during a run. Both pointermove and pointerrawupdate are fired; ChartCell
	 * handles exactly one of them (rawupdate where the browser has it, outside
	 * an iframe), so the brush gets one move per frame either way.
	 */
	let drag = null;
	let dragging = $state(false);
	async function scriptedDrag() {
		const svg = document.querySelector('[data-chart^="1 "] svg.svg-foreground');
		if (!svg) return;
		dragging = true;
		// User Timing, so a Chrome performance trace shows the drag (docs/measuring.md).
		performance.mark('fjader:drag:start');
		const r = svg.getBoundingClientRect();
		const y = r.top + r.height * 0.5;
		const at = (f) => r.left + r.width * f;
		const fire = (type, x) =>
			svg.dispatchEvent(
				new PointerEvent(type, {
					bubbles: true,
					cancelable: true,
					composed: true,
					pointerId: 1,
					pointerType: 'mouse',
					isPrimary: true,
					button: 0,
					buttons: type === 'pointerup' ? 0 : 1,
					clientX: x,
					clientY: y
				})
			);
		const frame = () => new Promise((res) => requestAnimationFrame(res));
		fire('pointerenter', at(0.2));
		svg
			.closest('.chart-cell')
			?.dispatchEvent(new PointerEvent('pointerenter', { clientX: at(0.2), clientY: y }));
		await new Promise((res) => setTimeout(res, 1500));
		const start = performance.now();
		fire('pointerdown', at(0.2));
		const ms = 2000;
		for (;;) {
			await frame();
			const t = (performance.now() - start) / ms;
			if (t >= 1) break;
			const f = 0.2 + 0.6 * (t < 0.5 ? t * 2 : 2 - t * 2);
			fire('pointermove', at(f));
			fire('pointerrawupdate', at(f));
		}
		fire('pointerup', at(0.2));
		drag = { start, end: performance.now() };
		performance.mark('fjader:drag:end');
		dragging = false;
	}

	const charts = [
		{ name: '1 delay histogram (brush)', kind: 'hist', x: 'delay', brush: true },
		{ name: '2 distance histogram', kind: 'hist', x: 'distance' },
		{ name: '3 time histogram', kind: 'hist', x: 'time' },
		{ name: '4 delay by distance (200k dots)', kind: 'dots', x: 'distance', y: 'delay' },
		{ name: '5 delay by time (200k dots)', kind: 'dots', x: 'time', y: 'delay' },
		{ name: '6 flights over time (area)', kind: 'area', x: 'time' },
		{ name: '7 mean delay over distance (line)', kind: 'line', x: 'distance', y: 'delay' },
		{ name: '8 mean distance over time (line)', kind: 'line', x: 'time', y: 'distance' },
		{ name: '9 distance by time (200k dots)', kind: 'dots', x: 'time', y: 'distance' },
		{ name: '10 delay histogram, fine', kind: 'hist', x: 'delay', steps: 200 },
		{ name: '11 distance over delay (area)', kind: 'area', x: 'delay' },
		{ name: '12 mean delay over time (line)', kind: 'line', x: 'time', y: 'delay' }
	];
	// ?slow=1: dots on a slow view of flights, filtered by the same brush,
	// second on the page so it is on screen. Its every read pays an
	// uncorrelated subquery (~100-200 ms), so it reads on a lane; the others
	// stay on the main connection. Dots, not a histogram: an aggregate gets a
	// preagg table on hover and its brush reads stop touching the view (a
	// histogram here read a 79 ms build, then 8.7 ms per update). A raw-row
	// read hits the view on every update, which is what checks the hold's
	// cap: the fast charts keep their pace and the slow one still updates.
	const slow = page.url.searchParams.get('slow') === '1';
	// ?cat=1: two categorical fields on flights, each with a bar chart on screen:
	// the dims chain (cardinality check, dim build, present scan per field)
	// over the whole table, at ?scale=10 over 2M rows.
	const cat = page.url.searchParams.get('cat') === '1';
	if (cat) {
		charts.splice(
			1,
			0,
			{ name: '1c flights by distance band', kind: 'bars', x: 'band' },
			{ name: '1d top routes', kind: 'bars', x: 'route', top: 10 }
		);
	}
	if (slow) {
		charts.splice(1, 0, {
			name: '1b delay by distance (slow view, dots)',
			kind: 'dots',
			x: 'distance',
			y: 'delay',
			table: 'slow_flights'
		});
	}
	// ?joins=N: one categorical column on flights_one, N on flights_many, a bar
	// chart on each, so the two identity views carry 1 and N joins.
	const joins = Math.max(0, Math.floor(Number(page.url.searchParams.get('joins')) || 0));
	const JOIN_CARDINALITIES = [4, 6, 8, 12, 16, 24, 32, 48];
	const joinFields = Array.from({ length: joins }, (_, i) => `c${i + 1}`);
	const joinCharts = joins
		? [
				{ name: 'J0 c1, a view of 1 join', kind: 'bars', x: 'c1', table: 'flights_one' },
				...joinFields.map((field, i) => ({
					name: `J${i + 1} ${field}, a view of ${joins} joins`,
					kind: 'bars',
					x: field,
					table: 'flights_many'
				})),
				// More than one categorical channel on one mark: its view joins
				// each of their dims, on every row.
				...(joins >= 3
					? [
							{
								name: 'K2 c1 coloured by c2 (2 ids)',
								kind: 'bars',
								x: 'c1',
								fill: 'c2',
								table: 'flights_many'
							},
							{
								name: 'K3 c1 coloured by c2, per c3 (3 ids)',
								kind: 'bars',
								x: 'c1',
								fill: 'c2',
								fx: 'c3',
								table: 'flights_many'
							}
						]
					: [])
			]
		: [];
	// ?dots=0: without the raw-row scatters, which read every row on every update
	// and at ?scale=10 swamp what the aggregated marks' queries cost.
	const noDots = page.url.searchParams.get('dots') === '0';

	// Each histogram's re-bins, for the log: when, the view, its level, what asked
	// (AdaptiveBinRung.history). A re-bin nobody asked for shows with its cause.
	const surfaces = new Map();
	function noteSurface(name, surface) {
		if (surface) surfaces.set(name, surface);
	}
	function rebinHistory() {
		const out = {};
		for (const [name, surface] of surfaces) {
			const rung = surface.getRungs().find((r) => r.name === 'bins');
			if (rung) out[name] = rung.history.map((entry) => ({ ...entry }));
		}
		return out;
	}
	const mounted =
		mount === 'top' ? charts.slice(0, 4) : mount === 'visible' ? charts.slice(0, 8) : charts;
	const standard = noDots ? mounted.filter((chart) => chart.kind !== 'dots') : mounted;
	// The join charts mount whatever ?mount says, after chart 1.
	const shown = [standard[0], ...joinCharts, ...standard.slice(1)];

	/**
	 * ?joins=N: what a read pays for an identity view's joins, as statements in
	 * the log (ad hoc, uncached, on the main connection) and as `joinProbe` in
	 * the saved file. Five sources, three shapes of read:
	 *
	 *   one   flights_one's view of c1: 1 join
	 *   mark  flights_many's view of c1, the one the bar chart on c1 reads: 1
	 *         join, since a mark's view joins the mark's own fields only
	 *   many  flights_many's view of c1..cN: N joins, the read using c1's id
	 *         only. No mark reads it; the probe asks for it. It is what every
	 *         mark on the table read while a table had ONE view of all fields
	 *   raw   flights_many itself, the raw c1 value, no join
	 *   late  (group only) grouped by the raw value, c1's dim joined to the
	 *         groups: what a mark would send if it joined after grouping
	 *
	 *   group     count per c1 over every row (a bar chart's load)
	 *   filtered  the same over 5 % of the rows (a brushed read, no preagg)
	 *   rows      max of two columns and c1's id: every row through the joins,
	 *             no grouping, nothing to transfer (a raw-row mark's colour id)
	 *
	 * Starts when no statement has been sent for a second; REPS rounds, each
	 * source in turn within a round.
	 */
	const JOIN_PROBE_REPS = 5;
	let probeStatus = $state(joins ? 'join probe: waiting for the load' : '');
	let joinProbe = null;
	async function runJoinProbe() {
		const wait = (ms) => new Promise((res) => setTimeout(res, ms));
		const quiet = () => {
			const last = log.statements.reduce((t, s) => Math.max(t, s.end ?? s.start), 0);
			return performance.now() - last > 1000;
		};
		// After the load, so nothing the probe asks for runs among the charts'
		// own statements.
		do await wait(250);
		while (!quiet());
		// With the multi-id charts: a drag first, whose hover builds every
		// aggregate mark's preagg table for the brush, theirs through their
		// views. In the log as `builds` and the CREATE statements.
		if (joins >= 3) {
			probeStatus = "join probe: scripted drag, don't move the mouse";
			await scriptedDrag();
			do await wait(250);
			while (!quiet());
		}
		// The views, by the call a mark makes: the same name for the same fields.
		// The bars built the first two; the view of all N is made here.
		const one = `"${await queryEngine.ensureColumns('flights_one', { categorical: ['c1'] })}"`;
		const mark = `"${await queryEngine.ensureColumns('flights_many', { categorical: ['c1'] })}"`;
		const many = `"${await queryEngine.ensureColumns('flights_many', { categorical: joinFields })}"`;
		// The views of the first two and the first three fields: the ones the
		// multi-id charts read.
		const views = {};
		for (const k of [2, 3]) {
			if (joins < k) continue;
			const name = await queryEngine.ensureColumns('flights_many', {
				categorical: joinFields.slice(0, k)
			});
			views[k] = `"${name}"`;
		}

		const id = `"${queryEngine.identityColumn('c1')}"`;
		const dim = `"${queryEngine.dimTableFor('c1')}"`;
		const some = 'WHERE distance % 20 = 0';
		/**
		 * The first `k` fields' ids at once, as a mark with k categorical
		 * channels reads them: `view` through its view of k joins, `late`
		 * grouped by the raw values with the k dims joined to the groups, `raw`
		 * the raw values and no id. `group<k>`: a count per combination (the
		 * mark's load). `build<k>`: the same with a bin of delay as one more
		 * key, the shape of the table a brush on delay builds for the mark.
		 */
		const multi = (k) => {
			if (joins < k) return {};
			const fields = joinFields.slice(0, k);
			const ids = fields.map((f) => `"${queryEngine.identityColumn(f)}"`);
			const view = views[k];
			const lateJoin = (inner) =>
				`SELECT ${fields.map((_, i) => `COALESCE(d${i}.id, -1) AS k${i}`).join(', ')}, ` +
				`p.* EXCLUDE (${fields.join(', ')}) FROM (${inner}) AS p ` +
				fields
					.map(
						(f, i) =>
							`LEFT JOIN "${queryEngine.dimTableFor(f)}" AS d${i} ` +
							`ON p.${f} IS NOT DISTINCT FROM d${i}.value AND d${i}.label IS NULL`
					)
					.join(' ');
			const bin = 'floor(delay / 5)';
			const rawGroup = `SELECT ${fields.join(', ')}, count(*) AS y FROM flights_many GROUP BY ALL`;
			const rawBuild = `SELECT ${fields.join(', ')}, ${bin} AS b, count(*) AS y FROM flights_many GROUP BY ALL`;
			return {
				[`group${k}`]: {
					view: `SELECT ${ids.join(', ')}, count(*) AS y FROM ${view} GROUP BY ALL`,
					late: lateJoin(rawGroup),
					raw: rawGroup
				},
				[`build${k}`]: {
					view: `SELECT ${ids.join(', ')}, ${bin} AS b, count(*) AS y FROM ${view} GROUP BY ALL`,
					late: lateJoin(rawBuild),
					raw: rawBuild
				}
			};
		};
		const statements = {
			group: {
				one: `SELECT ${id} AS x, count(*) AS y FROM ${one} GROUP BY ${id}`,
				mark: `SELECT ${id} AS x, count(*) AS y FROM ${mark} GROUP BY ${id}`,
				many: `SELECT ${id} AS x, count(*) AS y FROM ${many} GROUP BY ${id}`,
				raw: `SELECT c1 AS x, count(*) AS y FROM flights_many GROUP BY c1`,
				late:
					`SELECT COALESCE(d.id, -1) AS x, p.y FROM ` +
					`(SELECT c1, count(*) AS y FROM flights_many GROUP BY c1) AS p ` +
					`LEFT JOIN ${dim} AS d ON p.c1 IS NOT DISTINCT FROM d.value AND d.label IS NULL`
			},
			filtered: {
				one: `SELECT ${id} AS x, count(*) AS y FROM ${one} ${some} GROUP BY ${id}`,
				mark: `SELECT ${id} AS x, count(*) AS y FROM ${mark} ${some} GROUP BY ${id}`,
				many: `SELECT ${id} AS x, count(*) AS y FROM ${many} ${some} GROUP BY ${id}`,
				raw: `SELECT c1 AS x, count(*) AS y FROM flights_many ${some} GROUP BY c1`
			},
			...multi(2),
			...multi(3),
			rows: {
				one: `SELECT max(delay) AS a, max(distance) AS b, max(${id}) AS c FROM ${one}`,
				mark: `SELECT max(delay) AS a, max(distance) AS b, max(${id}) AS c FROM ${mark}`,
				many: `SELECT max(delay) AS a, max(distance) AS b, max(${id}) AS c FROM ${many}`,
				raw: `SELECT max(delay) AS a, max(distance) AS b, max(c1) AS c FROM flights_many`
			}
		};
		const results = [];
		const start = performance.now();
		performance.mark('fjader:joins:start');
		for (let rep = 0; rep < JOIN_PROBE_REPS; rep++) {
			probeStatus = `join probe: round ${rep + 1} of ${JOIN_PROBE_REPS}`;
			for (const [shape, sources] of Object.entries(statements)) {
				for (const [source, sql] of Object.entries(sources)) {
					const t0 = performance.now();
					await queryEngine.query(sql);
					results.push({ shape, source, rep, ms: performance.now() - t0 });
				}
			}
		}
		performance.mark('fjader:joins:end');
		joinProbe = {
			joins,
			rows: scale * 200000,
			reps: JOIN_PROBE_REPS,
			window: { start, end: performance.now() },
			statements,
			results
		};
		saveLog();
		probeStatus = 'join probe: Done, log saved';
	}

	/**
	 * ?bounds=1: a brush's predicate in DuckDB-WASM, where it has to be right
	 * and free. For four pairs of bounds (narrow, wide, one of 16 digits, one
	 * holding no integer) and five column types:
	 *
	 *   plain    `col BETWEEN lo AND hi`: what a brush wrote before
	 *   brush    intervalPredicate: the bounds at the column's type, rounded
	 *            inwards (f32 for a REAL column, integers for an integer one,
	 *            from 0 for an unsigned one), chosen by the database with a
	 *            CASE on typeof; the plain comparison otherwise
	 *   exact    the comparison in DOUBLE, column widened: what the bounds mean,
	 *            and the cost of saying so the direct way
	 *
	 * Each as a grouped count (a mark's read), REPS rounds, each form in turn;
	 * with its EXPLAIN (is the CASE gone, is the filter on the bare column?)
	 * and its row count (`brush` must equal `exact`; on `planted`, the rows at
	 * the f32 values around the bounds, `plain` need not).
	 */
	const bounds = page.url.searchParams.get('bounds') === '1';
	const BOUNDS_REPS = 7;
	let boundsProbe = null;
	async function runBoundsProbe() {
		const wait = (ms) => new Promise((res) => setTimeout(res, ms));
		const quiet = () => {
			const last = log.statements.reduce((t, s) => Math.max(t, s.end ?? s.start), 0);
			return performance.now() - last > 1000;
		};
		probeStatus = 'bounds probe: waiting for the load';
		do await wait(250);
		while (!quiet());

		const rowsOf = (table) => table.toArray();
		const text = async (sql) =>
			rowsOf(await queryEngine.query(sql))
				.map((row) => Object.values(row).join('\n'))
				.join('\n');
		const PAIRS = [
			['narrow', 12.37, 12.9],
			['wide', -600.1, 600.1],
			['thirds', -0.3333333333333333, 333.3333333333333],
			// No integer between them: an integer column's read is empty.
			['none', 0.2, 0.8]
		];
		const rows = scale * 231083;
		await queryEngine.exec(`SELECT setseed(0.42)`);
		await queryEngine.exec(`
			CREATE OR REPLACE TABLE bounds_t AS
			SELECT (random() * 2000 - 1000)::REAL AS r, random() * 2000 - 1000 AS d,
				(i % 3000 - 1500)::SMALLINT AS s, (i % 3000)::UINTEGER AS u,
				(i % 3000)::UHUGEINT + 18446744073709551615::UHUGEINT * (i % 2)::UHUGEINT AS h,
				(i % 100)::SMALLINT AS g
			FROM range(${rows}) x(i)
		`);
		// A row at each f32 around each bound: the nearest, the one not below,
		// the one not above. Read from text, so each is that f32 exactly.
		const around = [
			...new Set(
				PAIRS.flatMap(([, lo, hi]) => [lo, hi]).flatMap((b) => [
					Math.fround(b),
					f32AtLeast(b),
					f32AtMost(b)
				])
			)
		];
		await queryEngine.exec(
			`CREATE OR REPLACE TABLE bounds_planted AS SELECT r, r::DOUBLE AS d, 0::SMALLINT AS s, ` +
				`0::UINTEGER AS u, 0::UHUGEINT AS h, 0::SMALLINT AS g ` +
				`FROM (VALUES ${around.map((v) => `(${realLiteral(v)})`).join(', ')}) v(r)`
		);

		const forms = (col, lo, hi) => ({
			plain: `"${col}" BETWEEN ${lo} AND ${hi}`,
			brush: String(intervalPredicate(msql.column(col), lo, hi)),
			exact: `CAST("${col}" AS DOUBLE) BETWEEN CAST(${lo} AS DOUBLE) AND CAST(${hi} AS DOUBLE)`
		});
		const facts = {
			version: await text(`SELECT version()`),
			// What each column IS: a product with a BIGINT is a DOUBLE, not a UHUGEINT.
			types: await text(
				`SELECT typeof(r) || ' ' || typeof(d) || ' ' || typeof(s) || ' ' || typeof(u) || ' ' || typeof(h) FROM bounds_t LIMIT 1`
			),
			// Is a decimal literal cast to REAL the f32 it names? 0.699999988079071 is one.
			literalToReal: await text(
				`SELECT CAST(0.699999988079071 AS REAL)::DOUBLE AS literal, ${realLiteral(0.699999988079071)}::DOUBLE AS fromText`
			)
		};
		const cases = [];
		for (const [name, lo, hi] of PAIRS) {
			// r REAL, d DOUBLE, s SMALLINT, u UINTEGER, h UHUGEINT (half its rows
			// past 2^64: a column a negative literal cannot be compared with).
			for (const col of ['r', 'd', 's', 'u', 'h']) {
				for (const [form, where] of Object.entries(forms(col, lo, hi))) {
					// A form the engine refuses (a column that cannot be cast as
					// the form asks) is a finding, not the end of the probe.
					const c = { pair: name, column: col, form, where, ms: [] };
					try {
						c.plan = await text(
							`EXPLAIN SELECT g, count(*) AS n FROM bounds_t WHERE ${where} GROUP BY g`
						);
						c.count = Number(await text(`SELECT count(*)::DOUBLE FROM bounds_t WHERE ${where}`));
						c.planted = Number(
							await text(`SELECT count(*)::DOUBLE FROM bounds_planted WHERE ${where}`)
						);
					} catch (error) {
						c.error = String(error);
					}
					cases.push(c);
				}
			}
		}
		const start = performance.now();
		performance.mark('fjader:bounds:start');
		for (let rep = 0; rep < BOUNDS_REPS; rep++) {
			probeStatus = `bounds probe: round ${rep + 1} of ${BOUNDS_REPS}`;
			for (const c of cases) {
				if (c.error) continue;
				const t0 = performance.now();
				await queryEngine.query(
					`SELECT g, count(*) AS n FROM bounds_t WHERE ${c.where} GROUP BY g`
				);
				c.ms.push(performance.now() - t0);
			}
		}
		performance.mark('fjader:bounds:end');
		boundsProbe = {
			rows,
			reps: BOUNDS_REPS,
			window: { start, end: performance.now() },
			facts,
			cases
		};
		saveLog();
		probeStatus = 'bounds probe: Done, log saved';
	}

	function saveLog() {
		log.download(
			`qlog-${mount}${scale > 1 ? `-x${scale}` : ''}${noDots ? '-nodots' : ''}${slow ? '-slow' : ''}${cat ? '-cat' : ''}${joins ? `-joins${joins}` : ''}${bounds ? '-bounds' : ''}${sliceShareMs ? `-share${sliceShareMs}` : ''}${tooltipSort ? `-sort-${tooltipSort}` : ''}.json`,
			{
				mountedAt,
				entrances,
				hovers,
				drag,
				rebins: rebinHistory(),
				...(joinProbe ? { joinProbe } : {}),
				...(boundsProbe ? { boundsProbe } : {})
			}
		);
	}

	onMount(async () => {
		await queryEngine.exec(
			msql.loadParquet('flights', `${location.origin}/data/flights-200k.parquet`).toString()
		);
		if (scale > 1) {
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE flights AS
				SELECT
					(delay + CASE WHEN k = 0 THEN 0 ELSE round((random() - 0.5) * 6) END)::SMALLINT AS delay,
					(distance + CASE WHEN k = 0 THEN 0 ELSE round((random() - 0.5) * 20) END)::SMALLINT AS distance,
					(time + CASE WHEN k = 0 THEN 0 ELSE (random() - 0.5) * 0.2 END)::FLOAT AS time
				FROM flights, range(${scale}) r(k)
			`);
		}
		if (cat) {
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE flights AS
				SELECT *,
					CASE WHEN distance < 500 THEN 'short' WHEN distance < 1000 THEN 'medium'
						WHEN distance < 2000 THEN 'long' ELSE 'very long' END AS band,
					'R' || (distance % 300)::VARCHAR AS route
				FROM flights
			`);
		}
		if (joins) {
			// Each column its own spread of the rows (a hash of the row number),
			// short strings; flights_one is the same rows with c1 only.
			const columns = joinFields.map((field, i) => {
				const n = JOIN_CARDINALITIES[i % JOIN_CARDINALITIES.length];
				return `'v' || (hash(rowid + ${i} * 1000003) % ${n})::VARCHAR AS ${field}`;
			});
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE flights_many AS
				SELECT delay, distance, time, ${columns.join(', ')} FROM flights
			`);
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE flights_one AS
				SELECT delay, distance, time, c1 FROM flights_many
			`);
		}
		if (slow) {
			await queryEngine.exec(`
				CREATE OR REPLACE VIEW slow_flights AS
				SELECT * FROM flights
				WHERE (SELECT 0 * avg(hash(i) % 1000) FROM range(5000000) t(i)) = 0
			`);
		}
		mountedAt = performance.now();
		isLoaded = true;
		if (joins) runJoinProbe();
		else if (bounds) runBoundsProbe();
	});
</script>

<div class="page">
	<p class="note">
		mount={mount}: {shown.length} charts, {scale * 200}k rows. Brush chart 1.
		<button onclick={report}>Report (console)</button>
		<button onclick={saveLog}>Save log</button>
		<button disabled={!isLoaded || dragging} onclick={scriptedDrag}>
			{dragging ? 'dragging…' : 'Scripted drag'}
		</button>
		{#if dragging}<span>don't move the mouse</span>{/if}
		{#if probeStatus}<strong>{probeStatus}</strong>{/if}
	</p>
	{#if isLoaded}
		<div class="grid">
			{#each shown as chart (chart.name)}
				<section
					data-chart={chart.name}
					onpointerenter={() => hovers.push({ chart: chart.name, time: performance.now() })}
				>
					<h2>{chart.name}</h2>
					<div class="chart">
						<ChartContainer xLabel={chart.x} yLabel={chart.y ?? 'count'} fx={chart.fx}>
							<Frame /><AxisLeft /><AxisBottom />
							{#if chart.kind === 'bars'}
								<BarMarkY
									table={chart.table ?? 'flights'}
									x={chart.x}
									y={count()}
									fill={chart.fill}
									selection="brush"
									transforms={chart.top ? [topN(chart.top, { includeOthers: true })] : []}
								/>
							{:else if chart.kind === 'hist'}
								<RectYMark
									fitDomain={false}
									table={chart.table ?? 'flights'}
									x={bin(chart.x, chart.steps ? { steps: chart.steps } : {})}
									y={count()}
									selection="brush"
									onMarkLOD={(surface) => noteSurface(chart.name, surface)}
								/>
							{:else if chart.kind === 'dots'}
								<DotsMark
									table={chart.table ?? 'flights'}
									x={chart.x}
									y={chart.y}
									r={1}
									opacity={0.3}
									selection="brush"
									{tooltip}
								/>
							{:else if chart.kind === 'area'}
								<AreaMarkY
									table="flights"
									x={bin(chart.x)}
									y={count()}
									fillOpacity={0.6}
									selection="brush"
								/>
							{:else}
								<LineMark table="flights" x={bin(chart.x)} y={avg(chart.y)} selection="brush" />
							{/if}
							{#if chart.brush}<IntervalX selection="brush" />{/if}
						</ChartContainer>
					</div>
				</section>
			{/each}
		</div>
	{/if}
</div>

<style>
	.page {
		padding: 1rem;
		font-family: system-ui, sans-serif;
	}
	.note {
		color: #666;
		font-size: 0.85rem;
	}
	.grid {
		display: grid;
		grid-template-columns: repeat(2, 560px);
		gap: 1rem;
	}
	.chart {
		width: 100%;
		height: 300px;
	}
	h2 {
		font-size: 0.9rem;
		font-weight: 500;
		margin: 0.25rem 0;
	}
</style>
