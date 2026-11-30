<script>
	/**
	 * Dots, in the shapes a dots mark draws: raw rows and aggregates, a colour
	 * by category and by measure, a radius by a column, a band axis, facets,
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
	 *
	 * 20 000 rows: every row is a dot, and a readback of nine cases five
	 * times over should take a minute, not ten.
	 */
	import { count, avg } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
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
	import { captureCases, saveCaptures } from '../capture-net.js';

	const { queryEngine, gpuCoordinator } = initFjader();
	const CAPTURE = page.url.searchParams.get('capture') === '1';
	// Before any chart mounts: a canvas reads it when it configures its context.
	if (CAPTURE) gpuCoordinator.readbackEnabled = true;

	let isLoaded = $state(false);
	let loadError = $state(null);
	let running = $state(false);
	let capturing = $state('');
	let done = $state(null);

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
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
				const brushEl = titled('Brush');
				const toggleEl = titled('Toggle');
				const at = (el, fx) => {
					const r = rectOf(el);
					return r.left + r.width * fx;
				};
				const mid = (el) => {
					const r = rectOf(el);
					return r.top + r.height / 2;
				};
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
				const brush = async (f0, f1) => {
					const svg = fgOf(brushEl);
					const y = mid(brushEl);
					await enter(brushEl, at(brushEl, f0), y);
					pointer(svg, 'pointerdown', at(brushEl, f0), y, 1);
					for (let k = 1; k <= 12; k++) {
						await frame();
						pointer(svg, moveType, at(brushEl, f0 + ((f1 - f0) * k) / 12), y, 1);
					}
					pointer(svg, 'pointerup', at(brushEl, f1), y, 0);
					leave(brushEl);
				};
				const click = async (el, x, y) => {
					await enter(el, x, y);
					fgOf(el).dispatchEvent(
						new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y })
					);
					leave(el);
				};

				window.scrollTo(0, 0);
				await captureState('load', out);

				// The middle of the distances.
				await brush(0.2, 0.5);
				await captureState('brush', out);

				// A press outside the range clears it.
				await enter(brushEl, at(brushEl, 0.8), mid(brushEl));
				pointer(fgOf(brushEl), 'pointerdown', at(brushEl, 0.8), mid(brushEl), 1);
				pointer(fgOf(brushEl), 'pointerup', at(brushEl, 0.8), mid(brushEl), 0);
				leave(brushEl);
				await captureState('unbrushed', out);

				// The first of the three bands, by its axis label.
				const tr = rectOf(toggleEl);
				await click(toggleEl, tr.left + tr.width / 6, tr.bottom + 10);
				await captureState('toggle', out);

				// Empty plot space clears the toggle.
				await click(toggleEl, tr.right - 4, tr.top + 4);
				await captureState('untoggled', out);
			});
			done = saveCaptures('dots-grid', 'captures-dotsgrid.json', out);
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
