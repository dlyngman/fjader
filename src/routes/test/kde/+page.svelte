<script>
	/**
	 * kde(): a binned path mark smoothed along its bins, in JS, on the padded
	 * grid dense() now hands the JS transforms.
	 *
	 * 1. Delay: the histogram, and over it the same bins as a KDE line
	 *    (the default: Silverman's bandwidth, at least 1.5 bins).
	 * 2. Delay by time of day, one KDE line a block, the bandwidth chosen
	 *    below (in minutes of delay; "default": each series its own, at least 1.5 bins).
	 * 3. Departure time by distance band, KDE areas stacked: kde() then the
	 *    implicit JS stack, on the same grid.
	 * 5. Delay as an unstacked area: its drawn top (y2) smoothed too.
	 * 4. Distance, with a brush that filters 1 to 3.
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
		AreaMarkY,
		IntervalX
	} from '$lib/components';
	import { bin } from '$lib/sql/bin';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);
	/** Minutes of delay, or null: Silverman's, per series. */
	let bandwidth = $state(null);
	const BANDWIDTHS = [null, 2, 5, 10, 25];

	// Made once: a getter, so a new bandwidth reruns the smoothing and does
	// not rebuild the marks.
	const silverman = [kde()];
	const chosen = [kde({ bandwidth: () => bandwidth })];

	onMount(() => {
		(async () => {
			try {
				const url = `${location.origin}/data/flights-200k.parquet`;
				await queryEngine.exec(`
					CREATE TABLE kde_flights AS
					SELECT delay, distance, "time",
						CASE WHEN "time" < 6 THEN 'night' WHEN "time" < 12 THEN 'morning'
							WHEN "time" < 18 THEN 'afternoon' ELSE 'evening' END AS block,
						CASE WHEN distance < 500 THEN 'short' WHEN distance < 1000 THEN 'medium'
							WHEN distance < 2000 THEN 'long' ELSE 'very long' END AS dist_band
					FROM read_parquet('${url}')
					WHERE delay BETWEEN -30 AND 120
				`);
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
	<div class="status">Loading flights...</div>
{:else}
	<div class="container">
		<h1>kde()</h1>

		<h3>1. Delay: histogram and its KDE (default bandwidth)</h3>
		<p class="expect">
			The line follows the bars, smoother; it stays close to the bars' tops where they change
			slowly, and dips a little at either end (nothing is counted past the last bin).
		</p>
		<div class="panel">
			<ChartContainer xLabel="delay (min) #1" yLabel="flights #1">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<RectYMark
					table="kde_flights"
					x={bin('delay', { steps: 75 })}
					y={count()}
					opacity={0.35}
					selection="brush"
				/>
				<LineMark
					table="kde_flights"
					x={bin('delay', { steps: 75 })}
					y={count()}
					transforms={silverman}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>2. Delay by time of day</h3>
		<p class="expect">
			Four smooth lines. A larger bandwidth flattens them; each keeps its area. The y axis follows
			(a smaller bandwidth raises the peaks), and a hover shows the values drawn. "default": each
			block its own (Silverman's, at least 1.5 bins: 3 minutes here).
		</p>
		<div class="controls">
			bandwidth (min):
			{#each BANDWIDTHS as b (b ?? 'auto')}
				<label
					><input
						type="radio"
						name="bw"
						value={b}
						checked={bandwidth === b}
						onchange={() => (bandwidth = b)}
					/>
					{b ?? 'default'}</label
				>
			{/each}
		</div>
		<div class="panel">
			<ChartContainer xLabel="delay (min) #2" yLabel="flights #2">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<LineMark
					table="kde_flights"
					x={bin('delay', { steps: 75 })}
					y={count()}
					stroke="block"
					transforms={chosen}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>3. Departure time by distance band, stacked</h3>
		<p class="expect">
			Smooth bands stacked without gaps or crossings; their top edge is the smoothed total.
		</p>
		<div class="panel">
			<ChartContainer xLabel="time #3" yLabel="flights #3">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<AreaMarkY
					table="kde_flights"
					x={bin('time', { steps: 48 })}
					y={count()}
					fill="dist_band"
					transforms={silverman}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>5. Delay, an unstacked area</h3>
		<p class="expect">
			One smooth area, as the line in 1 (its drawn top is smoothed, not only its value).
		</p>
		<div class="panel">
			<ChartContainer xLabel="delay (min) #5" yLabel="flights #5">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<AreaMarkY
					table="kde_flights"
					x={bin('delay', { steps: 75 })}
					y={count()}
					transforms={silverman}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>4. Distance: brush to filter 1 to 3 and 5</h3>
		<p class="expect">
			Brushing here changes the counts above; the curves stay smooth and keep their shape rules.
		</p>
		<div class="panel short">
			<ChartContainer xLabel="distance #4" yLabel="flights #4">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<RectYMark table="kde_flights" x={bin('distance')} y={count()} selection="brush" />
				<IntervalX selection="brush" />
			</ChartContainer>
		</div>
	</div>
{/if}

<style>
	.container {
		max-width: 900px;
		margin: 0 auto;
		padding: 16px;
	}
	.panel {
		height: 260px;
	}
	.panel.short {
		height: 180px;
	}
	.expect {
		color: #555;
	}
	.controls {
		display: flex;
		gap: 12px;
		margin: 4px 0 8px;
		font-size: 14px;
	}
	.status {
		padding: 16px;
	}
</style>
