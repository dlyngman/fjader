<script>
	/**
	 * Same-chart bin() inheritance (config/same-chart-bins.ts): a bare bin()
	 * takes the grid an author wrote on a sibling's, in one chart, over one table
	 * and field. Each panel says what to see.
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
		LineMark
	} from '$lib/components';
	import { bin } from '$lib/sql/bin';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);
	let showHistogram = $state(true);
	const density = [kde()];

	onMount(() => {
		(async () => {
			try {
				await queryEngine.exec(
					`CREATE TABLE scb AS SELECT delay, distance FROM read_parquet('${location.origin}/data/flights-200k.parquet') WHERE delay BETWEEN -30 AND 180`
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
