<script>
	/**
	 * Same-chart bin() inheritance (config/same-chart.ts): a bare bin()
	 * takes the grid an author wrote on a sibling's, in one chart, over one table
	 * and field (panels 1-3); a histogram with no stat adopts a sibling kde()'s
	 * density (panels 4-5); a fixed step under Shift+scroll (panel 6);
	 * readouts finer than the ticks (panels 7-9). Each
	 * panel says what to see.
	 */
	import { count } from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';
	import { initFjader, kde } from '$lib';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		RectYMark,
		LineMark,
		DotsMark,
		Crosshair,
		MarginLabel,
		Interval1D
	} from '$lib/components';
	import { bin } from '$lib/sql/bin';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);
	let showHistogram = $state(true);
	let showKde = $state(true);
	const density = [kde()];
	/** Panel 5: its lines by band share one total, as the stacked bars do. */
	const sharedDensity = [kde({ common: true })];

	onMount(() => {
		(async () => {
			try {
				await queryEngine.exec(
					`CREATE TABLE scb AS SELECT delay, delay / 10.0 AS tens, distance, CASE WHEN distance < 500 THEN 'short' WHEN distance < 1000 THEN 'medium' ELSE 'long' END AS band FROM read_parquet('${location.origin}/data/flights-200k.parquet') WHERE delay BETWEEN -30 AND 180`
				);
				isLoaded = true;
			} catch (error) {
				console.error('Initialization error:', error);
				loadError = error.message;
			}
		})();
	});
</script>

{#if loadError}
	<div class="status">Error: {loadError}</div>
{:else if !isLoaded}
	<div class="status">Loading…</div>
{:else}
	<div class="container">
		<h1>bin() inheritance in one chart</h1>

		<h3>1. A histogram with step: 10 and a bare count line</h3>
		<p class="expect">
			The line's points sit at the bars' centres, one a bar, and zooming keeps them on the bars
			(step is fixed: no rebin on zoom). Toggle the histogram: the line goes back to its own 30
			view-following bins, and returns to 10-minute bins when it comes back.
		</p>
		<label><input type="checkbox" bind:checked={showHistogram} /> histogram</label>
		<div class="panel">
			<ChartContainer xLabel="delay #1" yLabel="flights #1">
				<Frame /><AxisLeft /><AxisBottom />
				{#if showHistogram}
					<RectYMark
						table="scb"
						x={bin('delay', { step: 10 })}
						y={count()}
						opacity={0.35}
						inset={0.5}
					/>
				{/if}
				<LineMark table="scb" x={bin('delay')} y={count()} />
			</ChartContainer>
		</div>

		<h3>2. A kde() density line with steps: 150 beside a bare histogram</h3>
		<p class="expect">
			The histogram keeps its own 30 bins (a density kde() neither gives nor takes a grid); the line
			smooths over 150.
		</p>
		<div class="panel">
			<ChartContainer xLabel="delay #2">
				<Frame /><AxisLeft /><AxisBottom />
				<RectYMark
					table="scb"
					x={bin('delay')}
					y={count()}
					stat="density"
					opacity={0.35}
					inset={0.5}
				/>
				<LineMark table="scb" x={bin('delay', { steps: 150 })} y={count()} transforms={density} />
			</ChartContainer>
		</div>

		<h3>3. Two explicit grids, different: a bare line keeps its own</h3>
		<p class="expect">
			Bars of step 10 and step 20 overlap; the line has its own 30 view-following bins, and the
			console says once that bin('delay') has different options.
		</p>
		<div class="panel">
			<ChartContainer xLabel="delay #3" yLabel="flights #3">
				<Frame /><AxisLeft /><AxisBottom />
				<RectYMark
					table="scb"
					x={bin('delay', { step: 10 })}
					y={count()}
					opacity={0.25}
					inset={0.5}
				/>
				<RectYMark
					table="scb"
					x={bin('delay', { step: 20 })}
					y={count()}
					opacity={0.25}
					inset={0.5}
				/>
				<LineMark table="scb" x={bin('delay')} y={count()} />
			</ChartContainer>
		</div>

		<h3>4. A bare count histogram beside a density kde() line: it adopts density</h3>
		<p class="expect">
			Both on one y axis titled density, the bars under the curve. Untick the kde line: the
			histogram goes back to counts (y titled by nothing, counts); tick it: density again (a
			rebuild: it lands, not morphs, for now).
		</p>
		<label><input type="checkbox" bind:checked={showKde} /> kde line</label>
		<div class="panel">
			<ChartContainer xLabel="delay #4">
				<Frame /><AxisLeft /><AxisBottom />
				<RectYMark table="scb" x={bin('delay')} y={count()} opacity={0.35} inset={0.5} />
				{#if showKde}
					<LineMark table="scb" x={bin('delay', { steps: 150 })} y={count()} transforms={density} />
				{/if}
			</ChartContainer>
		</div>

		<h3>5. Stacked by distance band, kde lines by band: toggle kde.common in the palette</h3>
		<p class="expect">
			Over the kde lines, the command palette's kde.common: "common" (as given) and the stacked bars
			add up to one density of area 1; "per series", each band's curve has area 1, and the stacked
			bars follow without a rebuild (each band area 1, so the stack's area is 3).
		</p>
		<div class="panel">
			<ChartContainer xLabel="delay #5">
				<Frame /><AxisLeft /><AxisBottom />
				<RectYMark
					table="scb"
					x={bin('delay')}
					y={count()}
					fill="band"
					opacity={0.35}
					inset={0.5}
				/>
				<LineMark
					table="scb"
					x={bin('delay', { steps: 150 })}
					y={count()}
					stroke="band"
					transforms={sharedDensity}
				/>
			</ChartContainer>
		</div>

		<h3>6. A histogram with step: 7 under Shift+scroll, and a bare count line</h3>
		<p class="expect">
			Shift+scroll over the plot. The bars stay at 7 for about eleven notches either way, then go to
			the nice steps: 5, 2, 1, 0.5 finer; 10, 20, 50 coarser (the readout names each). No wave: a
			change is one rebin, the bars cut at the new edges where the grids do not nest (7 to 5, 5 to
			2), split or merged whole where they do. The line changes with the bars. Back at the start,
			the bars are 7 wide again.
		</p>
		<div class="panel">
			<ChartContainer xLabel="delay #6" yLabel="flights #6">
				<Frame /><AxisLeft /><AxisBottom />
				<RectYMark
					table="scb"
					x={bin('delay', { step: 7 })}
					y={count()}
					opacity={0.35}
					inset={0.5}
				/>
				<LineMark table="scb" x={bin('delay')} y={count()} />
			</ChartContainer>
		</div>

		<h3>7. Bins of 0.5 on whole-number ticks: every readout keeps its decimals</h3>
		<p class="expect">
			Tooltip: 3–3.5, and −1.5 to −1 where an edge is negative. Crosshair label: a decimal, 3.2, not
			3. Drag a brush: its width too, Δ 2.4. Shift+scroll: the readout and the palette's step row
			say the same (0.5, 0.2, 0.1).
		</p>
		<div class="panel">
			<ChartContainer xLabel="delay in tens of minutes" yLabel="flights #7">
				<Frame /><AxisLeft /><AxisBottom />
				<RectYMark table="scb" x={bin('tens', { step: 0.5 })} y={count()} inset={0.5} />
				<Crosshair /><MarginLabel /><Interval1D />
			</ChartContainer>
		</div>

		<h3>8. The same with tickFormat '$,.0f'</h3>
		<p class="expect">
			Ticks are whole ($5) until zoomed in to steps under 1 ($3.0, $3.5, $4.0); the tooltip
			($3–$3.5), the crosshair label ($3.2), the brush's width and the step gain decimals and keep
			the $.
		</p>
		<div class="panel">
			<ChartContainer xScale={false} xLabel="as dollars" yLabel="flights #8">
				<Frame /><AxisLeft /><AxisBottom tickFormat="$,.0f" />
				<RectYMark table="scb" x={bin('tens', { step: 0.5 })} y={count()} inset={0.5} />
				<Crosshair /><MarginLabel /><Interval1D />
			</ChartContainer>
		</div>

		<h3>9. Dots at bins of 0.5, by their centre and by their lower edge</h3>
		<p class="expect">
			The tooltip's x: 3.25 at a centre (blue), 3.5 or 3 at an edge (orange), not 3 or 4 for each.
			Shift+scroll to 0.2 or 1: it follows the new bins.
		</p>
		<div class="panel">
			<ChartContainer xScale={false} xLabel="tens of minutes" yLabel="flights #9">
				<Frame /><AxisLeft /><AxisBottom />
				<DotsMark
					table="scb"
					x={bin('tens', { step: 0.5, offset: 0.5 })}
					y={count()}
					r={4}
					fill="steelblue"
				/>
				<DotsMark table="scb" x={bin('tens', { step: 0.5 })} y={count()} r={4} fill="orange" />
			</ChartContainer>
		</div>
	</div>
{/if}

<style>
	.container {
		padding: 1rem 2rem 3rem;
		max-width: 1000px;
	}
	.panel {
		height: 280px;
	}
	.expect {
		color: #666;
		font-size: 0.9rem;
		margin: 0.25rem 0 0.5rem;
	}
	.status {
		padding: 2rem;
	}
</style>
