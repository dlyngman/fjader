<script>
	/**
	 * Dots drawn one an entity (`by`), travelling as the period changes.
	 *
	 * Two tables, made here: `few`, 200 countries over 60 years, the one to
	 * look at; `many`, 500 000 over 10, the one to time. Both with entities
	 * that begin late, end early or are away for a while, so a change of period
	 * has dots that enter and leave.
	 *
	 * By hand: step, play or drag the year; change x while it plays; filter by
	 * `year` (an integer: evaluated on the GPU) or by `label` (text: its bits
	 * are read from the database); select two periods or none, and the chart
	 * says why its dots no longer travel; take `by` away to compare.
	 *
	 * Run (about 70 s): first the steps of STEPS on `few`, which are to leave
	 * no GPU error and the strip exactly where it belongs; then on `many` eight
	 * changes of period, a pan and a zoom, with `by` and again without, timed by
	 * the dashboard's frame probe (GPU time a pass, by timestamp queries).
	 * Saved as keyed-morph.json; scripts/measure/keyed_morph.py reads it.
	 * Don't move the mouse while it runs.
	 *
	 *   ?types=1  Run does only the changes of scale type on `many` (about 35 s),
	 *             saved as keyed-morph-types.json.
	 *   ?labels=1 Run does only the steps on `few`, with labels by country, and logs
	 *             when the dots and the labels land: within one frame of each other.
	 *             With ?agg=1: labels on the brush at 200 and 10 000, and each
	 *             mark's query sent and settled, to see whether both land in one frame.
	 *   ?agg=1    the same for dots aggregated by country (x={avg('gdp')}), whose
	 *             years are a brush, by hand on the chart below: Run does
	 *             AGG_STEPS on `few`, then moves a brush of 20 years over 200,
	 *             10 000 and 50 000 countries, a year every 100 ms for 4 s
	 *             (about 75 s), saved as keyed-morph-agg.json.
	 */
	import { initFjader } from '$lib';
	import { onDestroy, onMount, tick } from 'svelte';
	import { avg, count, sql } from '@uwdata/mosaic-sql';
	import {
		AxisBottom,
		AxisLeft,
		ChartContainer,
		DotsMark,
		IntervalX,
		RectYMark,
		TextMark
	} from '$lib/components';
	import { bin } from '$lib/sql/bin';
	import { FrameProbe } from '../dashboard-30/frame-probe';
	import { liveEntityClocks } from '$lib/animation/EntityClock';

	const { queryEngine, filterGroups, gpuCoordinator } = initFjader();
	const TYPES_ONLY =
		typeof location !== 'undefined' && new URLSearchParams(location.search).get('types') === '1';
	const AGG =
		typeof location !== 'undefined' && new URLSearchParams(location.search).get('agg') === '1';
	/** Run does the steps of STEPS with labels by country, and logs when dots and labels land. */
	const LABELS =
		typeof location !== 'undefined' &&
		['1', 'gdp'].includes(new URLSearchParams(location.search).get('labels') ?? '');
	/** `?labels=gdp`: the labels say each country's GDP, a string a result. */
	const LABEL_TEXT =
		typeof location !== 'undefined' && new URLSearchParams(location.search).get('labels') === 'gdp'
			? 'gdp'
			: 'country';
	const FILE = AGG
		? LABELS
			? 'keyed-morph-agg-labels.json'
			: 'keyed-morph-agg.json'
		: LABELS
			? 'keyed-morph-labels.json'
			: TYPES_ONLY
				? 'keyed-morph-types.json'
				: 'keyed-morph.json';
	const group = filterGroups.get('period');
	const toggles = { year: group.registerToggle('year'), label: group.registerToggle('label') };

	/** Sizes labels are drawn at: up to 10 000 countries (a chart's atlas holds 4096 strings). */
	const LABEL_SIZES = new Set(['few', '10k']);
	const TABLES = {
		few: { table: 'km_few', entities: 200, first: 1960, periods: 60 },
		'10k': { table: 'km_10k', entities: 10_000, first: 1960, periods: 60 },
		'50k': { table: 'km_50k', entities: 50_000, first: 1960, periods: 60 },
		many: { table: 'km_many', entities: 500_000, first: 2000, periods: 10 }
	};
	let size = $state('few');
	const data = $derived(TABLES[size]);
	let made = $state({});
	/** One dot a country whatever the filter: x, y and r aggregated by it. */
	let means = $state(AGG);
	/** From a view of the table, which has no rowid. */
	let view = $state(false);
	/** A colour a country has several of: what cannot be one dot each. */
	let varied = $state(false);

	let year = $state(1960);
	let filterBy = $state('year');
	let by = $state(true);
	let x = $state('gdp');
	let xType = $state('linear');
	const xChannel = $derived(means ? avg(x === 'founded' ? 'gdp' : x) : x);
	let byRadius = $state(true);
	let colour = $state(true);
	/** A label a dot (TextMark, with `by` when the dots have it): 200 countries only. */
	let labels = $state(false);
	/** What a label says: the country (its own value) or its GDP (a string a result). */
	let labelText = $state('country');
	let playing = $state(0);
	let chartEl = $state(null);
	let timing = $state('');
	let done = $state('');
	let failures = $state([]);

	const labelOf = (y) => `Y${y}`;
	function select(...years) {
		group.removeManual('years');
		const other = filterBy === 'year' ? 'label' : 'year';
		toggles[other].clear();
		toggles[filterBy].set(years.map((y) => [filterBy === 'year' ? y : labelOf(y)]));
	}
	/** Years `a` to `b`, as a brush on them writes. */
	function between(a, b) {
		toggles.year.clear();
		toggles.label.clear();
		group.upsertManual('years', sql([`year BETWEEN ${a} AND ${b}`]), [a, b], {
			kind: 'range',
			column: 'year',
			values: [a, b]
		});
	}
	function go(y) {
		const last = data.first + data.periods - 1;
		year = Math.min(last, Math.max(data.first, y));
		select(year);
	}
	/** Filtered by one year; its means by every one, for the brush to choose from. */
	function begin() {
		if (means) select();
		else select(year);
	}
	function play() {
		if (playing) {
			clearInterval(playing);
			playing = 0;
			return;
		}
		playing = setInterval(() => {
			const last = data.first + data.periods - 1;
			go(year >= last ? data.first : year + 1);
		}, 500);
	}
	onDestroy(() => {
		clearInterval(playing);
		toggles.year.destroy();
		toggles.label.destroy();
	});

	async function make(which) {
		if (made[which]) return;
		const { table, entities, first, periods } = TABLES[which];
		const u = (k) => `((hash(i * 11 + ${k}) % 1000000) / 1000000.0)`;
		await queryEngine.exec(`
			CREATE OR REPLACE TABLE ${table} AS
			SELECT 'country ' || i AS country, (${first} + p)::INTEGER AS year,
				'Y' || (${first} + p) AS label,
				'region ' || (i % 5) AS region,
				(500 * exp(${u(1)} * 3 + (0.2 + ${u(2)}) * p * 2.0 / ${periods}))::REAL AS gdp,
				(35 + 25 * ${u(3)} + (8 + 18 * ${u(4)}) * p / ${periods} + 2 * sin(p * 0.7 + i))::REAL AS life,
				(1 + 30 * pow(${u(5)}, 4) * (1 + p * 1.0 / ${periods}))::REAL AS pop,
				TIMESTAMP '1900-01-01' + INTERVAL 1 DAY * CAST(${u(6)} * 9000 + p * 90 AS BIGINT) AS founded
			FROM range(${periods}) a(p), range(${entities}) b(i)
			-- A tenth begin late, a tenth end early, a tenth are away in the middle.
			WHERE NOT (i % 10 = 0 AND p < ${periods} * ${u(7)} * 0.8)
				AND NOT (i % 10 = 1 AND p > ${periods} * (0.3 + ${u(7)} * 0.6))
				AND NOT (i % 10 = 2 AND p BETWEEN ${periods} * 0.3 AND ${periods} * 0.6)
			ORDER BY p, hash(i)
		`);
		await queryEngine.exec(`CREATE OR REPLACE VIEW ${table}_view AS SELECT * FROM ${table}`);
		made[which] = true;
	}
	async function show(which) {
		if (playing) play();
		await make(which);
		size = which;
		year = TABLES[which].first;
		begin();
		await tick();
	}

	/** What the device refused since it was last read: any is a failure. */
	const gpuErrors = [];
	onMount(async () => {
		await show('few');
		if (await gpuCoordinator.ready) {
			gpuCoordinator.device.addEventListener('uncapturederror', (event) => {
				gpuErrors.push(event.error.message.slice(0, 400));
				failures = [...failures, `GPU: ${event.error.message.slice(0, 120)}`];
			});
		}
	});

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = () => new Promise((r) => requestAnimationFrame((t) => r(t)));
	const strip = () => chartEl?.querySelector('.chart-problem-lines')?.textContent?.trim() ?? '';

	/** As dashboard-30 sends them: the chart's own gesture surface. */
	const moveType =
		typeof window !== 'undefined' && 'onpointerrawupdate' in window && window.self === window.top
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

	/**
	 * A pan, then a zoom, of the plot, as dashboard-30 does its axis: the
	 * pointer in (the wheel zooms only after it has dwelt), a drag back and
	 * forth over 2 s, one move a frame; then 8 wheel steps in and 8 out.
	 */
	async function panAndZoom(probe, tier) {
		const svg = chartEl?.querySelector('svg.svg-foreground');
		if (!svg) return;
		const r = svg.getBoundingClientRect();
		const at = (fx, fy) => [r.left + r.width * fx, r.top + r.height * fy];
		const [cx, cy] = at(0.5, 0.5);
		pointer(svg.closest('.chart-cell') ?? svg, 'pointerenter', cx, cy);
		pointer(svg, 'pointerenter', cx, cy);
		await sleep(400);
		const stats = gpuCoordinator.panImageStats;
		const counted = () => {
			const copy = { ...stats };
			for (const k of Object.keys(stats)) stats[k] = 0;
			return copy;
		};
		counted();
		probe.setPhase(`${tier}/pan`);
		const path = (t) => {
			const u = t < 0.5 ? t * 2 : 2 - t * 2;
			return at(0.35 + 0.3 * u, 0.4 + 0.2 * u);
		};
		const [x0, y0] = path(0);
		pointer(svg, 'pointerdown', x0, y0, 1);
		const start = performance.now();
		for (;;) {
			await frame();
			const t = Math.min(1, (performance.now() - start) / 2000);
			const [x, y] = path(t);
			pointer(svg, moveType, x, y, 1);
			if (t >= 1) break;
		}
		const [x1, y1] = path(1);
		pointer(svg, 'pointerup', x1, y1, 0);
		await sleep(500);
		panImage[`${tier}/pan`] = counted();
		probe.setPhase(`${tier}/zoom`);
		timing = `${tier}: zoom`;
		for (const deltaY of [-100, 100]) {
			for (let i = 0; i < 8; i++) {
				svg.dispatchEvent(
					new WheelEvent('wheel', {
						bubbles: true,
						cancelable: true,
						clientX: cx,
						clientY: cy,
						deltaY
					})
				);
				await sleep(60);
			}
			await sleep(700);
		}
		pointer(svg, 'pointerleave', r.right + 1, r.top - 1);
		pointer(svg.closest('.chart-cell') ?? svg, 'pointerleave', r.right + 1, r.top - 1);
		panImage[`${tier}/zoom`] = counted();
	}
	/** The pan image's decisions per gesture phase (GPUCoordinator.panImageStats). */
	const panImage = {};

	/**
	 * What is done to `few`, the wait after each, and whether the chart is to
	 * say its dots no longer travel. Each from where the last left off.
	 */
	const STEPS = [
		['the next year', () => go(1961), 900, false],
		['far on: many enter and leave', () => go(1990), 900, false],
		['back, after a rest', () => go(1975), 900, false],
		['on', () => go(2010), 120, false],
		['and back in mid-flight', () => go(1975), 900, false],
		['x while the year moves (1)', () => go(1995), 100, false],
		['x while the year moves (2)', () => (x = 'life'), 1500, false],
		['x back', () => (x = 'gdp'), 1500, false],
		['a log axis', () => (xType = 'log'), 1500, false],
		['a year on it', () => go(1965), 900, false],
		['a linear axis', () => (xType = 'linear'), 1500, false],
		['no radius', () => (byRadius = false), 1200, false],
		['a year without', () => go(1980), 900, false],
		['a radius', () => (byRadius = true), 1200, false],
		['no colour', () => (colour = false), 1200, false],
		['a colour, and a year at once', () => ((colour = true), go(1985)), 1200, false],
		['two years', () => select(1985, 1986), 900, true],
		['one of them', () => go(1986), 900, false],
		['every year', () => select(), 900, true],
		['one again', () => go(1987), 900, false],
		['by text', () => ((filterBy = 'label'), go(1988)), 1200, false],
		['another by text', () => go(1999), 900, false],
		['two by text', () => select(1999, 2000), 900, true],
		['one by text', () => go(2000), 900, false],
		['by number again', () => ((filterBy = 'year'), go(2001)), 900, false],
		['a time axis', () => (x = 'founded'), 1500, false],
		['a year on it', () => go(1970), 900, false],
		['x back from time', () => (x = 'gdp'), 1500, false],
		['without by', () => (by = false), 1200, false],
		['with by', () => (by = true), 1200, false]
	];

	/** As STEPS, for dots aggregated by country. The second value: what the chart is to say, or ''. */
	const AGG_STEPS = [
		['twenty years', () => between(1960, 1979), 1200, ''],
		['twenty others', () => between(1990, 2009), 1200, ''],
		['back, after a rest', () => between(1960, 1979), 1200, ''],
		['on', () => between(2000, 2019), 120, ''],
		['and back in mid-flight', () => between(1960, 1979), 1200, ''],
		['one year', () => between(1975, 1975), 1200, ''],
		['every year', () => group.removeManual('years'), 1200, ''],
		['none: every dot leaves', () => between(1900, 1901), 1200, ''],
		['none, without by: no dot stays', () => (by = false), 1200, ''],
		['by again, with none', () => (by = true), 1200, ''],
		['no radius, with none', () => (byRadius = false), 1500, ''],
		['years again: they come in', () => between(1960, 1979), 1200, ''],
		['a radius again', () => (byRadius = true), 1500, ''],
		['x', () => (x = 'life'), 1500, ''],
		['x while the years move (1)', () => between(1980, 1999), 60, ''],
		['x while the years move (2)', () => (x = 'gdp'), 1500, ''],
		['a log axis', () => (xType = 'log'), 1500, ''],
		['a linear axis', () => (xType = 'linear'), 1500, ''],
		['no radius', () => (byRadius = false), 1500, ''],
		['a radius', () => (byRadius = true), 1500, ''],
		['a colour of the year', () => (varied = true), 1500, 'more than one fill'],
		['years, so coloured', () => between(1960, 1979), 1200, 'more than one fill'],
		['a colour of the country', () => (varied = false), 1500, ''],
		['from a view', () => (view = true), 1800, ''],
		['other years of it', () => between(1990, 2009), 1200, ''],
		['from the table', () => (view = false), 1800, ''],
		['a year of its rows', () => ((means = false), go(1990)), 1500, ''],
		['its means again', () => ((means = true), between(1960, 1979)), 1500, '']
	];

	async function run() {
		if (playing) play();
		const pointerEvents = document.body.style.pointerEvents;
		document.body.style.pointerEvents = 'none';
		const steps = [];
		const switches = [];
		const arrivals = [];
		const variants = [];
		let probe = null;
		let error = null;
		failures = [];
		gpuErrors.length = 0;
		try {
			if (!(await gpuCoordinator.ready)) throw new Error('no WebGPU device');
			means = AGG;
			view = varied = false;
			x = 'gdp';
			xType = 'linear';
			filterBy = 'year';
			by = byRadius = colour = true;
			labels = LABELS;
			labelText = LABEL_TEXT;
			await show('few');
			await sleep(1500);
			probe = new FrameProbe({ mutationRoot: null, device: gpuCoordinator.device });
			probe.start();
			const list = AGG ? AGG_STEPS : TYPES_ONLY ? [] : STEPS;
			for (let i = 0; i < list.length; i++) {
				const [name, act, wait, says] = list[i];
				timing = `${i + 1} of ${list.length}: ${name}`;
				probe.setPhase(`step/${i}`);
				const errors = gpuErrors.length;
				const clocksBefore = new Map([...liveEntityClocks].map((c) => [c, c.starts]));
				const t = performance.now();
				act();
				await sleep(wait);
				// The entity clocks: how often they started, and each mark's landings.
				let starts = 0;
				const landings = [];
				for (const c of liveEntityClocks) {
					starts += c.starts - (clocksBefore.get(c) ?? 0);
					for (const l of c.landings) if (l.at >= t) landings.push({ mark: l.mark, at: l.at - t });
				}
				if (LABELS) {
					const last = {};
					for (const l of landings) {
						const kind = l.mark.split(':')[0];
						last[kind] = Math.max(last[kind] ?? 0, l.at);
					}
					const kinds = Object.values(last);
					if (kinds.length === 2 && Math.abs(kinds[0] - kinds[1]) > 4) {
						failures = [
							...failures,
							`${name}: dots and labels landed ${Math.abs(kinds[0] - kinds[1]).toFixed(0)} ms apart`
						];
					}
				}
				const said = strip();
				const wrong = [];
				// A step cut short by the next says nothing of the strip.
				const right = typeof says === 'string' ? (says ? said.includes(says) : !said) : null;
				if (wait >= 900 && !(right ?? says === said.includes('asks for one dot'))) {
					wrong.push(said ? `it says: ${said}` : 'it says nothing');
				}
				if (gpuErrors.length > errors) wrong.push(`${gpuErrors.length - errors} GPU errors`);
				if (wrong.length) failures = [...failures, `${name}: ${wrong.join('; ')}`];
				steps.push({
					name,
					t,
					phase: `step/${i}`,
					strip: said,
					wrong,
					clock: { starts, landings }
				});
			}
			if (!probe.passesTimed) throw new Error('this device has no timestamp queries');
			for (const which of AGG ? ['few', '10k', '50k'] : []) {
				timing = `making ${which}`;
				probe.setPhase(`${which}/setup`);
				labels = LABELS && LABEL_SIZES.has(which);
				await show(which);
				between(1960, 1979);
				await sleep(which === 'few' ? 2000 : 6000);
				timing = `${which}: a brush moving`;
				probe.setPhase(`${which}/brush`);
				const clocksBefore = new Map([...liveEntityClocks].map((c) => [c, c.starts]));
				const t = performance.now();
				// Each mark's query, sent and settled: whether the dots' and the
				// labels' results of one change arrive in one frame.
				const stopObserving = queryEngine.observeStatements((r) => {
					if (r.kind === 'query' && r.caller) {
						arrivals.push({
							variant: which,
							caller: r.caller,
							start: r.start,
							end: r.end,
							rows: r.rows ?? null
						});
					}
				});
				for (let i = 0; i < 40; i++) {
					between(1960 + i, 1979 + i);
					await sleep(100);
				}
				stopObserving();
				probe.setPhase(`${which}/after`);
				await sleep(1500);
				const chartId = chartEl?.querySelector('canvas[data-chart-id]')?.dataset.chartId ?? null;
				// The entity clock under the brush: its starts, and each mark's landings.
				let starts = 0;
				const landings = [];
				for (const c of liveEntityClocks) {
					starts += c.starts - (clocksBefore.get(c) ?? 0);
					for (const l of c.landings) if (l.at >= t) landings.push({ mark: l.mark, at: l.at - t });
				}
				variants.push({ variant: which, chartId, strip: strip(), t, clock: { starts, landings } });
			}
			if (!AGG && !LABELS) {
				timing = 'making 4.5 million rows';
				await make('many');
			}
			for (const withBy of AGG || LABELS ? [] : [true, false]) {
				const variant = withBy ? 'by' : 'rows';
				probe.setPhase(`${variant}/setup`);
				by = withBy;
				await show('many');
				// Its columns read, its entities counted, its entrance over.
				await sleep(withBy ? 8000 : 4000);
				const chartId = chartEl?.querySelector('canvas[data-chart-id]')?.dataset.chartId ?? null;
				const dots = { strip: strip() };
				for (const [i, period] of (TYPES_ONLY ? [] : [1, 2, 6, 5, 9, 3, 4, 0]).entries()) {
					timing = `${variant}: period ${period}`;
					await frame();
					probe.setPhase(`${variant}/${i}`);
					const t = performance.now();
					go(data.first + period);
					await sleep(1500);
					switches.push({ variant, index: i, period, t, phase: `${variant}/${i}` });
				}
				// The scale alone: the dots are to set off with the axis, nothing read again.
				for (const type of ['log', 'linear']) {
					timing = `${variant}: a ${type} axis`;
					await frame();
					probe.setPhase(`${variant}/${type}`);
					const t = performance.now();
					xType = type;
					await sleep(2500);
					switches.push({ variant, period: type, t, phase: `${variant}/${type}` });
				}
				timing = `${variant}: pan`;
				if (!TYPES_ONLY) await panAndZoom(probe, variant);
				probe.setPhase(`${variant}/end`);
				variants.push({ variant, chartId, ...dots, columns: gpuCoordinator.tableColumns.stats() });
			}
			timing = 'collecting';
			await sleep(800);
			probe.stop();
		} catch (e) {
			error = e.message;
			failures = [...failures, e.message];
		} finally {
			document.body.style.pointerEvents = pointerEvents;
			timing = '';
		}
		const blob = new Blob(
			[
				JSON.stringify({
					page: 'keyed-morph',
					error,
					failures,
					gpuErrors: gpuErrors.slice(0, 40),
					viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
					userAgent: navigator.userAgent,
					steps,
					variants,
					switches,
					arrivals,
					panImage,
					probe: probe?.toJSON() ?? null
				})
			],
			{ type: 'application/json' }
		);
		probe?.destroy();
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = FILE;
		a.click();
		URL.revokeObjectURL(a.href);
		by = true;
		begin();
		done = failures.length ? `Done: ${failures.length} FAILED.` : 'Done: every step ok.';
	}
</script>

<div class="page">
	<h2>One dot a country, over the years</h2>
	{#if !made.few}
		<p>Making the table…</p>
	{:else}
		<p class="controls">
			<button disabled={!!timing} onclick={play}>{playing ? 'Stop' : 'Play'}</button>
			<button disabled={!!timing} onclick={() => go(year - 1)}>−</button>
			<input
				type="range"
				min={data.first}
				max={data.first + data.periods - 1}
				value={year}
				oninput={(e) => go(Number(e.currentTarget.value))}
			/>
			<button disabled={!!timing} onclick={() => go(year + 1)}>+</button>
			<b>{year}</b>
			<button disabled={!!timing} onclick={() => select(year, year + 1)}>Two years</button>
			<button disabled={!!timing} onclick={() => select()}>Every year</button>
			<button disabled={!!timing} onclick={() => between(1900, 1901)}>No years</button>
		</p>
		<p class="controls">
			<label>
				x
				<select bind:value={x}>
					{#each ['gdp', 'life', 'founded'] as c (c)}<option>{c}</option>{/each}
				</select>
			</label>
			<label>
				x type
				<select bind:value={xType}>
					{#each ['linear', 'log', 'symlog'] as t (t)}<option>{t}</option>{/each}
				</select>
			</label>
			<label>
				filter by
				<select bind:value={filterBy} onchange={() => go(year)}>
					<option>year</option><option>label</option>
				</select>
			</label>
			<label><input type="checkbox" bind:checked={by} /> by="country"</label>
			<label><input type="checkbox" bind:checked={byRadius} /> r="pop"</label>
			<label><input type="checkbox" bind:checked={colour} /> fill="region"</label>
			<label
				><input
					type="checkbox"
					checked={means}
					onchange={(e) => ((means = e.currentTarget.checked), begin())}
				/> avg()</label
			>
			<label><input type="checkbox" bind:checked={view} /> from a view</label>
			<label><input type="checkbox" bind:checked={varied} /> fill="label"</label>
			<label
				><input type="checkbox" bind:checked={labels} disabled={!LABEL_SIZES.has(size)} /> labels</label
			>
			<label>
				label
				<select bind:value={labelText}>
					<option>country</option><option>gdp</option>
				</select>
			</label>
			<label>
				countries
				<select disabled={!!timing} value={size} onchange={(e) => show(e.currentTarget.value)}>
					<option value="few">200</option>
					<option value="10k">10 000 × 60</option>
					<option value="50k">50 000 × 60</option>
					<option value="many">500 000 × 10</option>
				</select>
			</label>
			<button disabled={!!timing || !!done} onclick={run}
				>Run (~{AGG ? 70 : TYPES_ONLY ? 35 : 80} s)</button
			>
		</p>
		<!-- One line of fixed height: a label that changes length must not move the chart. -->
		<p class="status" class:failed={failures.length}>
			{timing ? `${timing}…` : done ? `${done} ${FILE} saved (reload to rerun).` : ''}
			{failures.slice(0, 3).join(' · ')}
		</p>
		<div class="chart-wrapper" bind:this={chartEl}>
			{#key size}
				<ChartContainer xLabel={x} yLabel="life">
					<AxisLeft />
					<AxisBottom />
					<DotsMark
						table={view ? `${data.table}_view` : data.table}
						selection="period"
						by={by ? 'country' : undefined}
						x={xChannel}
						y={means ? avg('life') : 'life'}
						r={byRadius ? (means ? avg('pop') : 'pop') : size === 'few' ? 5 : 1.5}
						radiusRange={size === 'few' ? [3, 22] : [1, 4]}
						fill={varied ? 'label' : colour ? 'region' : undefined}
						preferredXScaleType={x === 'founded' ? null : xType}
						opacity={size === 'few' ? 0.75 : 0.3}
					/>
					{#if labels && LABEL_SIZES.has(size)}
						<TextMark
							table={view ? `${data.table}_view` : data.table}
							selection="period"
							x={xChannel}
							y={means ? avg('life') : 'life'}
							text={labelText === 'gdp' ? (means ? avg('gdp') : 'gdp') : 'country'}
							format={labelText === 'gdp' ? (v) => String(Math.round(Number(v))) : String}
							by={by ? 'country' : undefined}
							fontSize={10}
							dy={-12}
							preferredXScaleType={x === 'founded' ? null : xType}
						/>
					{/if}
				</ChartContainer>
			{/key}
		</div>
		<div class="years">
			{#key size}
				<ChartContainer xLabel="year" yLabel="rows">
					<AxisLeft />
					<AxisBottom />
					<RectYMark table={data.table} x={bin('year')} y={count()} />
					<IntervalX selection="period" />
				</ChartContainer>
			{/key}
		</div>
	{/if}
</div>

<style>
	.page {
		padding: 20px;
	}
	.controls {
		display: flex;
		gap: 12px;
		align-items: center;
	}
	.controls input[type='range'] {
		width: 320px;
	}
	.status {
		height: 1.5em;
		white-space: nowrap;
		overflow: hidden;
		color: #666;
	}
	.failed {
		color: #b00020;
	}
	.chart-wrapper {
		height: 600px;
		max-width: 900px;
	}
	.years {
		height: 130px;
		max-width: 900px;
	}
</style>
