<script>
	/**
	 * The marks with no capture net before step 4 of moving every renderer to
	 * one commit a data version: rects (bars on a band axis, sorted, topN with
	 * Other, stacked, normalized, binned, 2D, faceted, with labels), text,
	 * rules, and parallel coordinates. The net under that migration: a case
	 * should draw the same pixels before and after it.
	 *
	 *   ?capture=1   adds "Save captures": load, a brush, cleared, a toggle,
	 *                cleared, the sort flipped, and a histogram zoomed until
	 *                it rebins; in each a readback of every numbered case's
	 *                canvases once they are at rest. Saved as
	 *                captures-marksgrid.json, for scripts/measure/captures.py.
	 *                Two runs of one build first: a capture that differs
	 *                between them says nothing about a change. The two
	 *                controls at the top are not captured.
	 *
	 * At rest only: a rebin's hold or cut in mid-transition is not captured,
	 * and is checked by eye.
	 *
	 *   ?facets=1    faceted bars with and without a selection and labels (not
	 *                captured), and "Save chart state" (marks-grid-charts.json:
	 *                each chart's entrance, layers and instances, debugCharts):
	 *                for the bug that hides a faceted mark's bars under a
	 *                selection until every chart is redrawn. Case 9 is captured
	 *                without a selection until that is fixed.
	 */
	import { count, avg, column, gt, isBetween } from '@uwdata/mosaic-sql';
	import { initFjader, topN } from '$lib';
	import { onDestroy, onMount } from 'svelte';
	import { page } from '$app/state';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		BarMarkY,
		BarMarkX,
		RectYMark,
		RectMark,
		TextMark,
		RuleMarkX,
		RuleMarkY,
		ParallelAxes,
		ParallelCoordinatesMark,
		Labels
	} from '$lib/components';
	import { Toggle, IntervalX } from '$lib/interactors';
	import { bin } from '$lib/sql/bin';
	import { filter, normalize } from '$lib/transforms';
	import { captureCases, saveCaptures } from '../capture-net.js';

	const { queryEngine, gpuCoordinator, filterGroups } = initFjader();
	const CAPTURE = page.url.searchParams.get('capture') === '1';
	// Before any chart mounts: a canvas reads it when it configures its context.
	if (CAPTURE) gpuCoordinator.readbackEnabled = true;
	// ?facets=1: faceted bars with and without a selection and labels, beside case 9
	// (not captured), and "Save chart state": the bug where a faceted mark under a
	// selection draws no bars until every chart is redrawn. Kept until it is fixed.
	const FACETS = page.url.searchParams.get('facets') === '1';

	/** Transforms built once: a new array would rebuild the mark. */
	const TOP3 = [topN(3, { includeOthers: true })];
	const NORMALIZE = [normalize()];
	const FAR = [filter(gt(column('distance'), 2000))];
	const LATE = [filter(gt(column('delay'), 200))];

	/** ?facets=1: every chart as the frame sees it (debugCharts), to Downloads. */
	function saveChartState() {
		const blob = new Blob(
			[JSON.stringify({ t: performance.now(), charts: gpuCoordinator.debugCharts() }, null, 2)],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = 'marks-grid-charts.json';
		a.click();
		URL.revokeObjectURL(a.href);
	}

	/** The sorted cases' order, flipped in the session. */
	let order = $state('desc');

	let isLoaded = $state(false);
	let loadError = $state(null);
	let running = $state(false);
	let capturing = $state('');
	let done = $state(null);

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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

	const caseEls = () => [...document.querySelectorAll('.case')];
	const numbered = () =>
		caseEls().filter((el) => /^\d/.test(el.querySelector('h3')?.textContent ?? ''));
	const titled = (prefix) =>
		caseEls().find((el) => el.querySelector('h3')?.textContent.startsWith(prefix));
	const fgOf = (el) => el.querySelector('svg.svg-foreground');
	const rectOf = (el) => el.querySelector('rect.interaction-target').getBoundingClientRect();

	async function captureState(state, out) {
		capturing = state;
		// Queries for the new state, and the travel to it.
		await sleep(1500);
		await captureCases(gpuCoordinator, state, numbered(), out);
		window.scrollTo(0, 0);
		await sleep(300);
	}

	/** The median delay's place across the delay histogram's domain: where the zoom aims. */
	async function delayCentre() {
		const [row] = (
			await queryEngine.query(
				'SELECT min(delay) AS lo, max(delay) AS hi, median(delay) AS mid FROM mg'
			)
		).toArray();
		const lo = Number(row.lo);
		const hi = Number(row.hi);
		return (Number(row.mid) - lo) / (hi - lo);
	}

	async function captureSession() {
		running = true;
		const out = [];
		// The real pointer out of it: a case scrolled under a resting mouse is
		// hovered, and draws its hover. Dispatched events are not hit-tested.
		const pointerEvents = document.body.style.pointerEvents;
		document.body.style.pointerEvents = 'none';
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
		try {
			const toggleEl = titled('Toggle');
			// A cell takes a gesture only once the pointer has entered it.
			const enter = async (el, x, y) => {
				el.scrollIntoView({ block: 'center' });
				await sleep(300);
				const svg = fgOf(el);
				pointer(svg.closest('.chart-cell') ?? svg, 'pointerenter', x, y);
				pointer(svg, 'pointerenter', x, y);
				pointer(svg, moveType, x, y);
				await sleep(200);
			};
			const leave = (el) => {
				const r = rectOf(el);
				const svg = fgOf(el);
				pointer(svg, 'pointerleave', r.right + 1, r.top - 1);
				pointer(svg.closest('.chart-cell') ?? svg, 'pointerleave', r.right + 1, r.top - 1);
			};
			const click = async (el, x, y) => {
				await enter(el, x, y);
				fgOf(el).dispatchEvent(
					new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y })
				);
				leave(el);
			};
			// The brush is WRITTEN, not dragged (as on /test/dots-grid): the clause
			// a brush on distance writes, with fixed bounds, so two builds are
			// under the same selection.
			const BRUSH = [400.5, 1200.5];
			const group = filterGroups.get('mg');
			const brush = () =>
				group.upsertManual('capture-brush', isBetween(column('distance'), BRUSH), BRUSH, {
					kind: 'range',
					column: 'distance',
					label: 'distance',
					values: BRUSH
				});
			const unbrush = () => group.removeManual('capture-brush');
			/** Wheel in the x margin at `centre` (0 to 1 across the plot), eight settled steps. */
			const zoomIn = async (el, centre) => {
				el.scrollIntoView({ block: 'center' });
				await sleep(500);
				const r = rectOf(el);
				const x = r.left + r.width * centre;
				const y = r.bottom + 10;
				const svg = fgOf(el);
				pointer(svg.closest('.chart-cell') ?? svg, 'pointerenter', x, y);
				pointer(svg, 'pointerenter', x, y);
				// The wheel handler zooms only after the pointer has dwelt.
				await sleep(400);
				// Each step left to settle before the next: steps that overlap end
				// at a view that depends on their timing.
				for (let i = 0; i < 8; i++) {
					svg.dispatchEvent(
						new WheelEvent('wheel', {
							bubbles: true,
							cancelable: true,
							clientX: x,
							clientY: y,
							deltaY: -100
						})
					);
					await sleep(250);
				}
				leave(el);
			};

			window.scrollTo(0, 0);
			await captureState('load', out);

			brush();
			await captureState('brush', out);
			unbrush();
			await captureState('unbrushed', out);

			// The first of the five carriers, by its axis label: Other splits.
			const tr = rectOf(toggleEl);
			await click(toggleEl, tr.left + tr.width / 10, tr.bottom + 10);
			await captureState('toggle', out);
			// The same label again takes it out of the selection.
			await click(toggleEl, tr.left + tr.width / 10, tr.bottom + 10);
			await captureState('untoggled', out);

			// Every sorted case reorders its band axis at once.
			order = 'asc';
			await captureState('sorted', out);
			order = 'desc';
			await sleep(1500);

			await zoomIn(titled('7.'), await delayCentre());
			await captureState('zoomed', out);

			done = saveCaptures('marks-grid', 'captures-marksgrid.json', out);
		} finally {
			Element.prototype.setPointerCapture = capture;
			Element.prototype.releasePointerCapture = release;
			document.body.style.pointerEvents = pointerEvents;
			capturing = '';
			running = false;
		}
	}

	onMount(async () => {
		try {
			const url = `${window.location.origin}/data/flights-200k.parquet`;
			// Carriers made to differ (as on /test/dots-grid): each its own share
			// of the rows, its delays shifted 15 minutes more than the last one's,
			// so a bar or a line drawn with another's data is seen.
			await queryEngine.exec(`
				CREATE TABLE mg AS
				SELECT
					delay + 15 * k AS delay, distance, "time",
					['AA', 'DL', 'UA', 'WN', 'B6'][1 + k] AS carrier,
					CASE WHEN distance < 310 THEN 'short' WHEN distance < 490 THEN 'medium' ELSE 'long' END AS reach
				FROM (
					SELECT delay, distance, "time", (row_number() OVER ())::INT AS n, (row_number() OVER () % 5)::INT AS k
					FROM read_parquet('${url}')
					LIMIT 20000
				)
				WHERE (n // 5) % 5 >= k
			`);
			// Parallel coordinates draw a line a row: every 20th row (600) keeps the
			// case quick. Its own table, the same columns, so the selection filters it.
			await queryEngine.exec(`CREATE TABLE mg_pc AS SELECT * FROM mg WHERE rowid % 20 = 0`);
			isLoaded = true;
		} catch (error) {
			if (error?.name === 'AbortError') return;
			console.error('Initialization error:', error);
			loadError = error.message;
		}
	});
	onDestroy(() => (running = false));
</script>

{#if loadError}
	<p class="status error">Error: {loadError}</p>
{:else if !isLoaded}
	<p class="status">Loading…</p>
{:else}
	<div class="container">
		<h1>Marks</h1>
		<p class="lede">
			Rects, text, rules and parallel coordinates in the shapes they draw. Brush the distances and
			click a carrier at the top: a case says what it should do. Nothing here is timed: this page is
			for what is drawn.
		</p>
		<p>
			{#if CAPTURE}
				<button onclick={captureSession} disabled={running}>Save captures (2 min)</button>
			{/if}
			{#if FACETS}
				<button onclick={saveChartState}>Save chart state</button>
			{/if}
			{#if running}
				<strong class="session-status"
					>Running{capturing ? ` (${capturing})` : ''}: don't move the mouse.</strong
				>
			{:else if done}
				<strong class="session-status"
					>Done: saved {done} to Downloads. Reload for the next run.</strong
				>
			{/if}
		</p>

		<div class="grid sticky">
			<div class="case">
				<h3>Brush: distance</h3>
				<p class="desc">Drag a range of distances.</p>
				<div class="panel short">
					<ChartContainer xLabel="distance" yLabel="flights">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<RectYMark
							table="mg"
							x={bin('distance', { steps: 60 })}
							y={count()}
							inset={0.5}
							fill="steelblue"
							selection="mg"
						/>
						<IntervalX selection="mg" />
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>Toggle: carrier</h3>
				<p class="desc">Click a carrier to keep its flights only; again to clear.</p>
				<div class="panel short">
					<ChartContainer xLabel="carrier" yLabel="flights">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY table="mg" x="carrier" y={count()} selection="mg" />
						<Toggle selection="mg" field="carrier" />
					</ChartContainer>
				</div>
			</div>
		</div>

		<div class="grid">
			<div class="case">
				<h3>1. Bars, with labels</h3>
				<p class="desc">
					Flights by reach; each bar's count on it. A brush or a toggle shortens them.
				</p>
				<div class="panel">
					<ChartContainer xLabel="reach #1" yLabel="flights #1">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY table="mg" x="reach" y={count()} fill="#0e7490" selection="mg">
							<Labels anchor="inside-end" />
						</BarMarkY>
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>2. Horizontal bars</h3>
				<p class="desc">Flights by carrier, growing to the right.</p>
				<div class="panel">
					<ChartContainer xLabel="flights #2" yLabel="carrier #2">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkX table="mg" y="carrier" x={count()} fill="#7c3aed" selection="mg" />
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>3. Sorted by mean delay</h3>
				<p class="desc">
					Carriers by mean delay, sorted; the session flips the order: the bars swap places.
				</p>
				<div class="panel">
					<ChartContainer xLabel="carrier #3" yLabel="mean delay #3">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY
							table="mg"
							x="carrier"
							y={avg('delay')}
							fill="#b45309"
							sort={{ x: 'y', order }}
							selection="mg"
						/>
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>4. Top 3 and Other, with labels</h3>
				<p class="desc">
					The three largest carriers and Other, sorted. A toggled carrier inside Other splits it:
					its share drawn apart. Labels on every bar.
				</p>
				<div class="panel">
					<ChartContainer xLabel="carrier #4" yLabel="flights #4">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY
							table="mg"
							x="carrier"
							y={count()}
							fill="#be123c"
							transforms={TOP3}
							sort={{ x: 'y', order }}
							selection="mg"
						>
							<Labels anchor="inside-end" />
						</BarMarkY>
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>5. Stacked</h3>
				<p class="desc">Flights by reach, stacked by carrier.</p>
				<div class="panel">
					<ChartContainer xLabel="reach #5" yLabel="flights #5">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY table="mg" x="reach" y={count()} fill="carrier" selection="mg" />
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>6. Normalized</h3>
				<p class="desc">The same stack, each bar to one.</p>
				<div class="panel">
					<ChartContainer xLabel="reach #6" yLabel="share #6">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY
							table="mg"
							x="reach"
							y={count()}
							fill="carrier"
							transforms={NORMALIZE}
							selection="mg"
						/>
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>7. A histogram that rebins</h3>
				<p class="desc">
					Delays in 40 bins; the session zooms in at the median until it rebins, finer bins at rest.
				</p>
				<div class="panel">
					<ChartContainer xLabel="delay #7" yLabel="flights #7">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<RectYMark
							table="mg"
							x={bin('delay', { steps: 40 })}
							y={count()}
							inset={0.5}
							fill="#15803d"
							selection="mg"
						/>
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>8. A 2D histogram</h3>
				<p class="desc">Distance by delay, a rect a cell, coloured by its count.</p>
				<div class="panel">
					<ChartContainer xLabel="distance #8" yLabel="delay #8">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<RectMark
							table="mg"
							x={bin('distance', { steps: 30 })}
							y={bin('delay', { steps: 30 })}
							fill={count()}
							selection="mg"
						/>
					</ChartContainer>
				</div>
			</div>
			<div class="case wide">
				<h3>9. Faceted bars, with labels</h3>
				<p class="desc">
					Flights by carrier, a cell a reach, coloured by carrier, labelled. NOT under the
					selection: a faceted mark with one draws no bars until every chart is redrawn (a known
					bug, tracked apart; `?facets=1` shows it). It joins the selection once that is fixed.
				</p>
				<div class="panel">
					<ChartContainer xLabel="carrier #9" yLabel="flights #9" fx="reach" columns={3}>
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY table="mg" x="carrier" y={count()} fill="carrier">
							<Labels anchor="inside-end" />
						</BarMarkY>
					</ChartContainer>
				</div>
			</div>
			{#if FACETS}
				{#each [{ title: 'Selection, no labels', sel: true, labels: false }, { title: 'Labels, no selection', sel: false, labels: true }, { title: 'Neither', sel: false, labels: false }] as variant (variant.title)}
					<div class="case wide">
						<h3>Case 9 apart: {variant.title}</h3>
						<div class="panel">
							<ChartContainer xLabel="carrier" yLabel="flights" fx="reach" columns={3}>
								<Frame />
								<AxisLeft />
								<AxisBottom />
								<BarMarkY
									table="mg"
									x="carrier"
									y={count()}
									fill="carrier"
									selection={variant.sel ? 'mg' : undefined}
								>
									{#if variant.labels}<Labels anchor="inside-end" />{/if}
								</BarMarkY>
							</ChartContainer>
						</div>
					</div>
				{/each}
			{/if}
			<div class="case">
				<h3>10. Text</h3>
				<p class="desc">Each carrier's count, as text at its height (no bars).</p>
				<div class="panel">
					<ChartContainer xLabel="carrier #10" yLabel="flights #10">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<TextMark table="mg" x="carrier" y={count()} text={count()} selection="mg" />
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>11. Rules</h3>
				<p class="desc">
					A vertical rule a flight over 2 000 miles, a horizontal one a flight over 200 minutes
					late, and a constant rule at zero delay.
				</p>
				<div class="panel">
					<ChartContainer xLabel="distance #11" yLabel="delay #11">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<RuleMarkX table="mg" x="distance" transforms={FAR} stroke="#0369a1" selection="mg" />
						<RuleMarkY table="mg" y="delay" transforms={LATE} stroke="#c2410c" selection="mg" />
						<RuleMarkY y={0} stroke="#111" />
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>12. Parallel coordinates</h3>
				<p class="desc">
					Delay, distance and time, a line a flight (every 20th: 600), coloured by carrier.
				</p>
				<div class="panel">
					<ChartContainer clipPadding={30}>
						<ParallelAxes />
						<ParallelCoordinatesMark
							table="mg_pc"
							columns={['delay', 'distance', 'time']}
							stroke="carrier"
							opacity={0.2}
							selection="mg"
						/>
					</ChartContainer>
				</div>
			</div>
		</div>
	</div>
{/if}

<style>
	.container {
		max-width: 1300px;
		margin: 0 auto;
		padding: 24px 16px;
	}
	.lede,
	.desc {
		color: #555;
		max-width: 80ch;
	}
	.desc {
		font-size: 13px;
		margin: 4px 0 8px;
	}
	.grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(360px, 1fr));
		gap: 24px 16px;
	}
	.session-status {
		margin-left: 8px;
		padding: 2px 8px;
		background: #fff3c4;
	}
	.case.wide {
		grid-column: 1 / -1;
	}
	.panel {
		height: 300px;
	}
	.panel.short {
		height: 120px;
	}
	/* The controls stay in view, so a case further down can be watched while
	   it is brushed or toggled. Opaque: the cases scroll under it. */
	.sticky {
		position: sticky;
		top: 0;
		z-index: 10;
		background: #fff;
	}
	.status {
		padding: 24px;
	}
	.error {
		color: #b00020;
	}
</style>
