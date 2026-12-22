<script>
	/**
	 * What exact quantiles cost under a brush, in the browser's DuckDB: a box
	 * plot's quartiles cannot come from a preagg table (sufficient-statistics.ts),
	 * so every brush move reads the base table.
	 *
	 * Run session (about 25 s; the page scripts the pointer):
	 * - engine: the box's statement alone, one at a time, no chart waiting on
	 *   it, 20 times each with another range: three quantile_cont, one with a
	 *   list of three, three approx_quantile, and min/avg/max.
	 * - quantile-1, quantile-4: a 3 s brush over one box chart, then four.
	 * - quantile-4-slide: a narrow brush slid from the short flights, where most
	 *   are, out to the longest and back: the boxes sink (long flights are early
	 *   more often) and rise again.
	 * - plain-4: the same four on min, avg and max, which preagg tables answer.
	 *
	 * Save log: quantile-brush.json (every statement, and the table shown).
	 * Too slow is over 16 ms a quantile read, p50, in quantile-4; the aim is 8.
	 * The longest pause is between two updates of one mark: past 100 ms it shows.
	 */
	import { avg, count, max, median, min } from '@uwdata/mosaic-sql';
	import { onMount, tick } from 'svelte';
	import { bin, initFjader, quantile } from '$lib';
	import {
		AxisBottom,
		AxisLeft,
		BarMarkY,
		ChartContainer,
		DotsMark,
		Frame,
		IntervalX,
		RectYMark,
		RuleMarkX
	} from '$lib/components';
	import { attachQueryLog } from '$lib/query-engine/debug/query-log';

	const { queryEngine } = initFjader();
	const log = attachQueryLog(queryEngine);

	const CATEGORIES = ['carrier', 'weekday', 'block', 'dist_band'];
	const AGGREGATES = {
		quantile: { lo: quantile('delay', 0.25), mid: median('delay'), hi: quantile('delay', 0.75) },
		plain: { lo: min('delay'), mid: avg('delay'), hi: max('delay') }
	};

	let isLoaded = $state(false);
	let loadError = $state(null);
	let running = $state(false);
	let done = $state(false);
	let rows = $state([]);
	let version = $state('');
	/** The charts on the page: which aggregates, how many. */
	let shown = $state({ aggregate: 'quantile', charts: 1 });

	const windows = {};
	const engineRuns = {};

	let activations = [];
	const activate = queryEngine.activate.bind(queryEngine);
	queryEngine.activate = (group, source) => {
		const p = activate(group, source);
		activations.push(p);
		return p;
	};

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = () => new Promise((r) => requestAnimationFrame(r));
	const moveType =
		typeof window !== 'undefined' && 'onpointerrawupdate' in window && window.self === window.top
			? 'pointerrawupdate'
			: 'pointermove';
	const brushSvg = () => document.querySelector('[data-chart="brush"] svg.svg-foreground');
	const brushPlot = () =>
		document.querySelector('[data-chart="brush"] rect.interaction-target').getBoundingClientRect();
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

	/** A narrow brush drawn over the short flights, then held by its body to the longest and back, in 4 s. */
	async function slide(name, svg, at, y) {
		pointer(svg, 'pointerdown', at(0.9), y, 1);
		pointer(svg, 'pointerup', at(0.9), y, 0);
		await sleep(200);
		pointer(svg, 'pointerdown', at(0.02), y, 1);
		for (const f of [0.08, 0.14, 0.2]) {
			await frame();
			pointer(svg, moveType, at(f), y, 1);
		}
		pointer(svg, 'pointerup', at(0.2), y, 0);
		await sleep(300);
		const body = document.querySelector('[data-chart="brush"] [data-brush-handle="move"]');
		if (!body) throw new Error('the brush to slide was not drawn');
		pointer(body, 'pointerdown', at(0.11), y, 1);
		const start = performance.now();
		for (;;) {
			await frame();
			const t = Math.min(1, (performance.now() - start) / 4000);
			pointer(svg, moveType, at(0.11 + 0.75 * (t < 0.5 ? t * 2 : 2 - t * 2)), y, 1);
			if (t >= 1) break;
		}
		windows[name] = { start, end: performance.now() };
		pointer(svg, 'pointerup', at(0.11), y, 0);
		await sleep(500);
	}

	/** One brush over the distance histogram: hover, the preagg builds, a 3 s drag, `slides` or not, clear. */
	async function brush(name, slides) {
		const svg = brushSvg();
		const r = brushPlot();
		const y = r.top + r.height / 2;
		const at = (f) => r.left + r.width * f;
		activations = [];
		pointer(svg.closest('.chart-cell'), 'pointerenter', at(0.2), y);
		pointer(svg, 'pointerenter', at(0.2), y);
		await frame();
		await Promise.race([Promise.allSettled(activations), sleep(5000)]);
		await sleep(300);
		pointer(svg, 'pointerdown', at(0.1), y, 1);
		const start = performance.now();
		for (;;) {
			await frame();
			const t = Math.min(1, (performance.now() - start) / 3000);
			pointer(svg, moveType, at(0.15 + 0.6 * (t < 0.5 ? t * 2 : 2 - t * 2) + 0.1 * t), y, 1);
			if (t >= 1) break;
		}
		windows[name] = { start, end: performance.now() };
		pointer(svg, 'pointerup', at(0.25), y, 0);
		await sleep(500);
		if (slides) await slide(`${name}-slide`, svg, at, y);
		pointer(svg, 'pointerdown', at(0.9), y, 1);
		pointer(svg, 'pointerup', at(0.9), y, 0);
		pointer(svg, 'pointerleave', r.right + 1, r.top - 1);
		pointer(svg.closest('.chart-cell'), 'pointerleave', r.right + 1, r.top - 1);
		await sleep(500);
	}

	async function engine() {
		const forms = {
			'three quantile_cont':
				'quantile_cont(delay, 0.25) a, quantile_cont(delay, 0.5) b, quantile_cont(delay, 0.75) c',
			'one, a list of three': 'quantile_cont(delay, [0.25, 0.5, 0.75]) a',
			'three approx_quantile':
				'approx_quantile(delay, 0.25) a, approx_quantile(delay, 0.5) b, approx_quantile(delay, 0.75) c',
			'min, avg, max': 'min(delay) a, avg(delay) b, max(delay) c'
		};
		for (const [name, select] of Object.entries(forms)) {
			const times = [];
			for (let i = 0; i < 20; i++) {
				const t0 = performance.now();
				await queryEngine.query(
					`SELECT carrier, ${select} FROM quantile_flights ` +
						`WHERE distance BETWEEN ${100 + i} AND ${2000 + 10 * i} GROUP BY carrier`
				);
				times.push(performance.now() - t0);
			}
			// The first plans and warms: said apart from the rest.
			engineRuns[name] = { first: times[0], times: times.slice(1) };
		}
	}

	async function runSession() {
		running = true;
		const { setPointerCapture, releasePointerCapture } = Element.prototype;
		/** The synthetic pointer has no capture to take: NotFoundError. */
		const quiet = (fn) =>
			function (id) {
				try {
					fn.call(this, id);
				} catch {
					// As above.
				}
			};
		Element.prototype.setPointerCapture = quiet(setPointerCapture);
		Element.prototype.releasePointerCapture = quiet(releasePointerCapture);
		try {
			await engine();
			for (const [aggregate, charts] of [
				['quantile', 1],
				['quantile', 4],
				['plain', 4]
			]) {
				shown = { aggregate, charts };
				await tick();
				await sleep(1200);
				await brush(`${aggregate}-${charts}`, aggregate === 'quantile' && charts === 4);
			}
		} catch (error) {
			loadError = error.message;
		} finally {
			Object.assign(Element.prototype, { setPointerCapture, releasePointerCapture });
			rows = summarize();
			running = false;
			done = true;
		}
	}

	const at = (sorted, p) =>
		sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? NaN;
	function row(name, what, work, age = [], pause = NaN) {
		const w = work.toSorted((a, b) => a - b);
		const a = age.toSorted((x, y) => x - y);
		return { name, what, n: w.length, p50: at(w, 0.5), p95: at(w, 0.95), age: at(a, 0.5), pause };
	}
	/**
	 * Per brush, its charts' reads: the work of each (from when it was sent, or
	 * the one before it on its connection ended) and the age of what lands (from
	 * when it was asked for).
	 */
	function summarize() {
		const out = Object.entries(engineRuns).map(([name, r]) => row('engine', name, r.times));
		const sorted = log.statements.toSorted((a, b) => a.start - b.start);
		for (const [name, { start, end }] of Object.entries(windows)) {
			const last = {};
			/** Apart: the whiskers' min and max come from a preagg table, and would flatter the box. */
			const kinds = {
				quantiles: { work: [], age: [], landed: {}, pause: 0 },
				'other reads': { work: [], age: [], landed: {}, pause: 0 }
			};
			for (const s of sorted) {
				const from = Math.max(s.start, last[s.connection] ?? 0);
				last[s.connection] = Math.max(last[s.connection] ?? 0, s.end);
				if (s.purpose !== 'data' && s.purpose !== 'batch') continue;
				if (s.start < start || s.start > end) continue;
				const kind = kinds[/quantile_cont|median/i.test(s.sql) ? 'quantiles' : 'other reads'];
				kind.work.push(s.end - from);
				if (s.requested !== undefined) kind.age.push(s.end - s.requested);
				if (s.caller) {
					kind.pause = Math.max(kind.pause, s.end - (kind.landed[s.caller] ?? s.end));
					kind.landed[s.caller] = s.end;
				}
			}
			for (const [kind, { work, age, pause }] of Object.entries(kinds)) {
				if (work.length) out.push(row(name, kind, work, age, pause));
			}
		}
		return out;
	}

	const save = () =>
		log.download('quantile-brush.json', {
			version,
			userAgent: navigator.userAgent,
			windows,
			engineRuns,
			summary: rows
		});

	onMount(async () => {
		try {
			const url = `${location.origin}/data/flights-200k.parquet`;
			const h = (salt) => `((hash(rid, ${salt}) % 1000000) / 1e6)`;
			await queryEngine.exec(`
				CREATE TABLE quantile_flights AS
				SELECT delay, distance,
					CASE WHEN "time" < 6 THEN 'night' WHEN "time" < 12 THEN 'morning'
						WHEN "time" < 18 THEN 'afternoon' ELSE 'evening' END AS block,
					CASE WHEN distance < 500 THEN 'short' WHEN distance < 1000 THEN 'medium'
						WHEN distance < 2000 THEN 'long' ELSE 'very long' END AS dist_band,
					['AA', 'DL', 'UA', 'WN', 'B6', 'AS', 'NK', 'F9'][1 + floor(8 * pow(${h(1)}, 1.5))::INT] AS carrier,
					['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][1 + floor(7 * ${h(2)})::INT] AS weekday
				FROM (SELECT f.*, row_number() OVER () AS rid FROM read_parquet('${url}') f)
			`);
			const v = await queryEngine.query('SELECT version() AS v');
			version = String(v.get(0).v);
			isLoaded = true;
		} catch (error) {
			loadError = error.message;
		}
	});
	const fmt = (v) => (Number.isFinite(v) ? v.toFixed(1) : '–');
</script>

<svelte:head><title>Quantiles under a brush</title></svelte:head>

{#if loadError}<p class="error">Error: {loadError}</p>{/if}
{#if !isLoaded}
	<p>Loading flights…</p>
{:else}
	<div class="page">
		<header>
			<strong>Quantiles under a brush</strong> DuckDB {version}
			<button disabled={running || done} onclick={runSession}>
				{running ? 'running…' : done ? 'done (reload to rerun)' : 'Run session'}
			</button>
			<button disabled={!done} onclick={save}>Save log</button>
			{#if running}<span>about 25 s: don't move the mouse</span>{/if}
		</header>

		{#if rows.length}
			<table>
				<thead>
					<tr
						><th>phase</th><th></th><th>n</th><th>p50 ms</th><th>p95 ms</th><th>age p50 ms</th><th
							>longest pause ms</th
						></tr
					>
				</thead>
				<tbody>
					{#each rows as r (r.name + r.what)}
						<tr>
							<td>{r.name}</td><td>{r.what}</td><td>{r.n}</td>
							<td>{fmt(r.p50)}</td><td>{fmt(r.p95)}</td><td>{fmt(r.age)}</td><td>{fmt(r.pause)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		{/if}

		{#key shown}
			{@const { lo, mid, hi } = AGGREGATES[shown.aggregate]}
			<div class="charts">
				{#each CATEGORIES.slice(0, shown.charts) as category (category)}
					<div class="chart">
						<!-- The boxes' own range: the whiskers, the extremes, run past it. -->
						<ChartContainer
							xLabel={category}
							yLabel={`delay (min), ${shown.aggregate}`}
							yDomain={[-30, 50]}
						>
							<Frame /><AxisLeft /><AxisBottom />
							<RuleMarkX
								table="quantile_flights"
								x={category}
								y1={min('delay')}
								y2={max('delay')}
								selection="brush"
							/>
							<BarMarkY
								table="quantile_flights"
								x={category}
								y1={lo}
								y2={hi}
								opacity={0.6}
								selection="brush"
							/>
							<DotsMark table="quantile_flights" x={category} y={mid} r={4} selection="brush" />
						</ChartContainer>
					</div>
				{/each}
			</div>
		{/key}

		<div class="brush" data-chart="brush">
			<ChartContainer xLabel="distance (mi)" yLabel="flights">
				<Frame /><AxisLeft ticksNumber={3} /><AxisBottom />
				<RectYMark
					table="quantile_flights"
					x={bin('distance', { steps: 60 })}
					y={count()}
					selection="brush"
				/>
				<IntervalX selection="brush" />
			</ChartContainer>
		</div>
	</div>
{/if}

<style>
	.page {
		padding: 8px 12px;
		font-family: system-ui, sans-serif;
		font-size: 13px;
	}
	header {
		display: flex;
		gap: 12px;
		align-items: center;
	}
	td,
	th {
		padding: 1px 8px;
		text-align: left;
		font-variant-numeric: tabular-nums;
	}
	.charts {
		display: grid;
		grid-template-columns: 1fr 1fr;
		height: 440px;
	}
	.chart,
	.brush {
		height: 220px;
	}
	.error {
		color: #b00020;
	}
</style>
