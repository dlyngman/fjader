<script>
	/**
	 * Dots, in the shapes a dots mark draws: raw rows and aggregates, a colour
	 * by category and by measure, a radius by a column, a band axis, facets,
	 * a filter of the mark's own,
	 * and the ways a selection reaches them. The capture net under changes to
	 * how dots are written and drawn that should not change what is drawn.
	 *
	 *   ?capture=1   adds "Save captures": load, a brush, cleared, a toggle,
	 *                cleared, and in each a readback of every case's canvases
	 *                once they are at rest. Saved as captures-dotsgrid.json,
	 *                for scripts/measure/captures.py to compare two builds'
	 *                pixels. Two runs of one build first: a capture that
	 *                differs between them says nothing about a change. The
	 *                brush and toggle charts at the top are not captured.
	 *   ?cull=1      cull every scatter not faceted (GPUCoordinator.cullFrom =
	 *                0: its 20 000 rows are below the threshold). Captures
	 *                then differ from an unculled run's by what the rows a
	 *                cell does not keep showed through: compare them with a
	 *                tolerance, not for identity. Saved as
	 *                captures-dotsgrid-cull.json.
	 *
	 * 20 000 rows: every row is a dot, and a readback of nine cases five
	 * times over should take a minute, not ten.
	 */
	import { count, avg, column, gt, isBetween } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { onDestroy, onMount } from 'svelte';
	import { page } from '$app/state';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		DotsMark,
		RectYMark,
		BarMarkY,
		Legend
	} from '$lib/components';
	import { Toggle, IntervalX } from '$lib/interactors';
	import { Grid } from '$lib/components/guides';
	import { bin } from '$lib/sql/bin';
	import { filter } from '$lib/transforms';
	import { captureCases, saveCaptures } from '../capture-net.js';
	import { attachQueryLog } from '$lib/query-engine/debug/query-log';

	const { queryEngine, gpuCoordinator, filterGroups } = initFjader();
	const CAPTURE = page.url.searchParams.get('capture') === '1';
	// Before any chart mounts: a canvas reads it when it configures its context.
	if (CAPTURE) gpuCoordinator.readbackEnabled = true;
	const CULL = page.url.searchParams.get('cull') === '1';
	// Before any mark sets up: the lifecycle reads it when it decides.
	if (CULL) gpuCoordinator.cullFrom = 0;

	/** Case 10's own filter: one array, so the mark is not rebuilt by a new one. */
	const OVER_600 = [filter(gt(column('distance'), 600))];

	let isLoaded = $state(false);
	let loadError = $state(null);
	let running = $state(false);
	let capturing = $state('');
	let done = $state(null);
	/** A state's resident columns and masks, saved beside the captures. */
	const drawnFrom = [];
	// And what says which path drew it: every statement sent (a scatter drawn
	// from a result queries its rows; one drawn from columns sends nothing),
	// and why a mark was not drawn from columns (the lifecycle's debug lines).
	const log = attachQueryLog(queryEngine);
	const notes = [];
	const debug = console.debug;
	console.debug = (...args) => {
		if (typeof args[0] === 'string' && args[0].startsWith('fjader:')) {
			notes.push({ t: performance.now(), text: args[0] });
		}
		debug.apply(console, args);
	};
	onDestroy(() => {
		log.detach();
		console.debug = debug;
	});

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

	/** Run `session` with pointer capture made safe for its synthetic pointer. */
	async function withSyntheticPointer(session) {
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
			await session();
		} finally {
			Element.prototype.setPointerCapture = capture;
			Element.prototype.releasePointerCapture = release;
		}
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
		// The numbered cases: the two controls at the top are not dots, and
		// their axis text was not the same pixels in two runs of one build (a
		// label's glyph edges, after its axis's ticks had changed).
		await captureCases(gpuCoordinator, state, numbered(), out);
		// What drew this state: the table's columns and masks held on the GPU.
		// The pixels cannot say whether a case was drawn from them or from a
		// query result; these counts can (none held: every case was a result).
		drawnFrom.push({
			state,
			t: performance.now(),
			// The selection's clauses: a brush state with none was no brush.
			clauses: filterGroups.get('dg').selection.activeCount,
			columns: gpuCoordinator.tableColumns.stats(),
			masks: gpuCoordinator.tableMasks.stats()
		});
		window.scrollTo(0, 0);
		await sleep(300);
	}

	async function captureSession() {
		running = true;
		const out = [];
		// The real pointer out of it: a case scrolled under a resting mouse is
		// hovered, and draws its hover. Dispatched events are not hit-tested.
		const pointerEvents = document.body.style.pointerEvents;
		document.body.style.pointerEvents = 'none';
		try {
			await withSyntheticPointer(async () => {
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
				// The brush is WRITTEN, not dragged: the clause a brush on
				// distance writes (Interval1D), with fixed bounds, so two builds
				// are under the same selection. A drag dispatched here wrote no
				// clause on this page (the brush state was the unbrushed one,
				// pixel for pixel), for a reason not found.
				const BRUSH = [400.5, 1200.5];
				const brush = () =>
					filterGroups
						.get('dg')
						.upsertManual('capture-brush', isBetween(column('distance'), BRUSH), BRUSH, {
							kind: 'range',
							column: 'distance',
							label: 'distance',
							values: BRUSH
						});
				const unbrush = () => filterGroups.get('dg').removeManual('capture-brush');
				const click = async (el, x, y) => {
					await enter(el, x, y);
					fgOf(el).dispatchEvent(
						new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y })
					);
					leave(el);
				};

				window.scrollTo(0, 0);
				await captureState('load', out);

				// A range in the middle of the distances.
				brush();
				await captureState('brush', out);

				unbrush();
				await captureState('unbrushed', out);

				// The first of the three bands, by its axis label.
				const tr = rectOf(toggleEl);
				await click(toggleEl, tr.left + tr.width / 6, tr.bottom + 10);
				await captureState('toggle', out);

				// The same label again takes the band out of the selection: nothing
				// is selected. (A click in the plot, as this was, lands on a bar
				// when the pointer's last hover hit one, and toggles THAT band: the
				// state kept a clause.)
				await click(toggleEl, tr.left + tr.width / 6, tr.bottom + 10);
				await captureState('untoggled', out);
			});
			done = saveCaptures(
				'dots-grid',
				CULL ? 'captures-dotsgrid-cull.json' : 'captures-dotsgrid.json',
				out,
				{
					drawnFrom,
					notes,
					statements: log.statements.map((s) => ({ t: s.start, sql: s.sql.slice(0, 240) }))
				}
			);
		} finally {
			document.body.style.pointerEvents = pointerEvents;
			capturing = '';
			running = false;
		}
	}

	onMount(async () => {
		try {
			const url = `${window.location.origin}/data/flights-200k.parquet`;
			// Carriers made to differ, as on /test/path-grid: each has its own
			// share of the rows and its delays shifted 15 minutes more than the
			// last one's, so a dot coloured or placed by another's data is seen.
			await queryEngine.exec(`
				CREATE TABLE dg AS
				SELECT
					delay + 15 * k AS delay, distance,
					['AA', 'DL', 'UA', 'WN', 'B6'][1 + k] AS carrier,
					CASE WHEN distance < 310 THEN 'short' WHEN distance < 490 THEN 'medium' ELSE 'long' END AS reach
				FROM (
					SELECT delay, distance, (row_number() OVER ())::INT AS n, (row_number() OVER () % 5)::INT AS k
					FROM read_parquet('${url}')
					LIMIT 20000
				)
				WHERE (n // 5) % 5 >= k
			`);
			isLoaded = true;
		} catch (error) {
			if (error?.name === 'AbortError') return;
			console.error('Initialization error:', error);
			loadError = error.message;
		}
	});
</script>

{#if loadError}
	<p class="status error">Error: {loadError}</p>
{:else if !isLoaded}
	<p class="status">Loading…</p>
{:else}
	<div class="container">
		<h1>Dots</h1>
		<p class="lede">
			A dots mark in each shape it draws. Brush the distances and click a reach at the top: a case
			says what its dots should do. Nothing here is timed: this page is for what is drawn.
		</p>
		<p>
			{#if CAPTURE}
				<button onclick={captureSession} disabled={running}>Save captures (2 min)</button>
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
							table="dg"
							x={bin('distance', { steps: 60 })}
							y={count()}
							inset={0.5}
							fill="steelblue"
							selection="dg"
						/>
						<IntervalX selection="dg" />
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>Toggle: reach (short, medium, long)</h3>
				<p class="desc">Click a bar to keep those flights only; click the plot to clear.</p>
				<div class="panel short">
					<ChartContainer xLabel="reach" yLabel="flights">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY table="dg" x="reach" y={count()} selection="dg" />
						<Toggle selection="dg" field="reach" />
					</ChartContainer>
				</div>
			</div>
		</div>

		<div class="grid">
			<div class="case">
				<h3>1. Raw rows, one colour</h3>
				<p class="desc">
					Every flight a dot, delay against distance. A brush or a toggle above leaves only the
					flights it keeps.
				</p>
				<div class="panel">
					<ChartContainer xLabel="delay" yLabel="distance">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<Grid />
						<DotsMark table="dg" x="delay" y="distance" r={2} opacity={0.4} selection="dg" />
					</ChartContainer>
				</div>
			</div>

			<div class="case">
				<h3>2. Raw rows, coloured by carrier</h3>
				<p class="desc">
					Five colours, each carrier's cloud a little right of the last. Filtered as case 1.
				</p>
				<div class="panel">
					<ChartContainer xLabel="delay" yLabel="distance">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<Grid />
						<DotsMark
							table="dg"
							x="delay"
							y="distance"
							fill="carrier"
							r={2}
							opacity={0.5}
							selection="dg"
						/>
						<Legend position="right" />
					</ChartContainer>
				</div>
			</div>

			<div class="case">
				<h3>3. Raw rows, coloured by a measure</h3>
				<p class="desc">A colour ramp along the distance: bands of colour, low to high.</p>
				<div class="panel">
					<ChartContainer xLabel="delay" yLabel="distance">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<Grid />
						<DotsMark
							table="dg"
							x="delay"
							y="distance"
							fill="distance"
							r={2}
							opacity={0.5}
							selection="dg"
						/>
					</ChartContainer>
				</div>
			</div>

			<div class="case">
				<h3>4. Raw rows, a radius by a column</h3>
				<p class="desc">Dots grow with the distance: small at the bottom, large at the top.</p>
				<div class="panel">
					<ChartContainer xLabel="delay" yLabel="distance">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<Grid />
						<DotsMark
							table="dg"
							x="delay"
							y="distance"
							r="distance"
							radiusRange={[1, 6]}
							opacity={0.3}
							selection="dg"
						/>
					</ChartContainer>
				</div>
			</div>

			<div class="case">
				<h3>5. Raw rows that no selection touches</h3>
				<p class="desc">As case 1, and it stays as it is under the brush and the toggle.</p>
				<div class="panel">
					<ChartContainer xLabel="delay" yLabel="distance">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<Grid />
						<DotsMark
							table="dg"
							x="delay"
							y="distance"
							r={2}
							opacity={0.4}
							selection="dg"
							selectionResponse="ignore"
						/>
					</ChartContainer>
				</div>
			</div>

			<div class="case">
				<h3>6. A count a bin</h3>
				<p class="desc">
					One dot a bin of delay, at its count: the outline of a histogram. Under a selection the
					dots TRAVEL to the filtered counts.
				</p>
				<div class="panel">
					<ChartContainer xLabel="delay" yLabel="count">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<Grid />
						<DotsMark
							table="dg"
							x={bin('delay', { steps: 40 })}
							y={count()}
							r={4}
							opacity={0.9}
							selection="dg"
						/>
					</ChartContainer>
				</div>
			</div>

			<div class="case">
				<h3>7. A mean a carrier, on a band axis</h3>
				<p class="desc">Five dots, one a carrier, rising left to right by about 15 minutes each.</p>
				<div class="panel">
					<ChartContainer xLabel="carrier" yLabel="mean delay">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<Grid />
						<DotsMark
							table="dg"
							x="carrier"
							y={avg('delay')}
							fill="carrier"
							r={7}
							opacity={0.9}
							selection="dg"
						/>
					</ChartContainer>
				</div>
			</div>

			<div class="case">
				<h3>8. Raw rows on a band axis</h3>
				<p class="desc">A column of dots a carrier: every flight's delay over its carrier.</p>
				<div class="panel">
					<ChartContainer xLabel="carrier" yLabel="delay">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<Grid />
						<DotsMark table="dg" x="carrier" y="delay" r={2} opacity={0.2} selection="dg" />
					</ChartContainer>
				</div>
			</div>

			<div class="case">
				<h3>10. Raw rows, the mark's own filter</h3>
				<p class="desc">
					Case 2 with the flights over 600 miles only: nothing below 600 on the distance axis.
					Filtered as case 1 on top of that.
				</p>
				<div class="panel">
					<ChartContainer xLabel="delay" yLabel="distance">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<Grid />
						<DotsMark
							table="dg"
							x="delay"
							y="distance"
							fill="carrier"
							r={2}
							opacity={0.5}
							selection="dg"
							transforms={OVER_600}
							nulls="drop"
						/>
					</ChartContainer>
				</div>
			</div>

			<div class="case wide">
				<h3>9. Raw rows, a cell a carrier</h3>
				<p class="desc">
					Five cells, each its carrier's flights only, fewer from AA to B6. No dot of one carrier in
					another's cell.
				</p>
				<div class="panel">
					<ChartContainer xLabel="delay" yLabel="distance" fx="carrier">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<Grid />
						<DotsMark
							table="dg"
							x="delay"
							y="distance"
							fill="carrier"
							r={2}
							opacity={0.5}
							selection="dg"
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
		padding: 8px 0;
		border-bottom: 1px solid #ddd;
		margin-bottom: 16px;
	}
	.status.error {
		color: #b00020;
	}
</style>
