<script>
	/**
	 * kde(): a binned path mark smoothed along its bins, in JS, on the padded
	 * grid dense() now hands the JS transforms.
	 *
	 * 1. Delay: the histogram, and over it the same bins as a KDE line in
	 *    counts per bin (stat: 'count'), on the histogram's y axis.
	 * 2. Delay by time of day, one density line a block, the bandwidth chosen
	 *    below (in minutes of delay; "default": each series its own Silverman's),
	 *    one total for the blocks or each its own.
	 * 2, 3 and 5 are binned finer (150 steps: delay is in whole minutes, so one
	 * value a bin) than 1's histogram.
	 * 3. Departure time by distance band, density areas: overlaid (the default
	 *    after a kde(), each band of area 1) or stacked (a stackY() after it),
	 *    the bands adding up to area 1.
	 * 5. Delay as an unstacked density area: its drawn top (y2) smoothed too.
	 * 6. Delay weighted by distance, in miles and in metres: one curve.
	 * 4. Distance, with a brush that filters 1 to 3, 5 and 6.
	 *
	 * Shift+scroll over a KDE curve, or over empty plot space where a KDE is
	 * the chart's binned mark, scrubs its bandwidth factor (kde.adjust,
	 * "bandwidth ×1.6"): the curve follows the wheel at once, the y axis eases.
	 * Hovering a curve of density says that and how much of it lies below the
	 * point: a percentile, or for chart 6's sums the share below.
	 *
	 * The bins (and kde.common) are in the command palette. A palette edit or
	 * a toggle morphs.
	 */
	import { count, sql, sum } from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';
	import { initFjader, kde, stackY } from '$lib';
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

	/** Chart 2: one total for the blocks (stacked heights say their share), or each its own. */
	let common = $state(true);

	// Made once: getters, so a new bandwidth or total reruns the smoothing,
	// eases the axis and does not rebuild the marks.
	const counts = [kde({ stat: 'count' })];
	const density = [kde()];
	/** Chart 6: a sum of weights in two units. */
	const METRES = sum(sql`"distance" * 1609.344`);
	const stackedDensity = [kde(), stackY()];
	/** Chart 3: the bands stacked, or over one another. */
	let stacked = $state(true);
	const chosen = [kde({ bandwidth: () => bandwidth, common: () => common })];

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

		<h3>1. Delay: histogram and its KDE in counts (stat: 'count')</h3>
		<p class="expect">
			The line follows the bars, smoother, on their axis; at either end it meets the bars instead of
			dipping (the ends reflect). Shift+scroll over the line: smoother or sharper, the bars staying;
			over the bars: rebins both.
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
					transforms={counts}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>2. Delay by time of day, densities</h3>
		<p class="expect">
			Four smooth lines. "one total": night (few flights) is low, the others in proportion, the four
			adding up to area 1; "each its own": every line has area 1, night as tall as the rest. A
			larger bandwidth flattens them; the y axis follows (a smaller one raises the peaks), and a
			hover shows the values drawn. Shift+scroll over the lines: all four smoother or sharper at
			once, following the wheel (no lag); the readout says the factor.
		</p>
		<div class="controls">
			<label
				><input type="radio" name="common" checked={common} onchange={() => (common = true)} /> one total</label
			>
			<label
				><input type="radio" name="common" checked={!common} onchange={() => (common = false)} /> each
				its own</label
			>
		</div>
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
			<ChartContainer xLabel="delay (min) #2" yLabel="density (1/min) #2">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<LineMark
					table="kde_flights"
					x={bin('delay', { steps: 150 })}
					y={count()}
					stroke="block"
					transforms={chosen}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>3. Departure time by distance band, stacked or overlaid</h3>
		<p class="expect">
			Smooth bands stacked without gaps or crossings, adding up to area 1; the edges at 0 and 24 h
			meet the axis instead of dipping. Shift+scroll: smoother or sharper, still adding up to 1.
			Overlaid: each band's own curve of area 1, from 0 and see-through, the y axis fitting the
			tallest; hover names the nearest curve.
		</p>
		<div class="controls">
			<label
				><input type="radio" name="stacked" checked={stacked} onchange={() => (stacked = true)} /> stacked</label
			>
			<label
				><input type="radio" name="stacked" checked={!stacked} onchange={() => (stacked = false)} />
				overlaid</label
			>
		</div>
		<div class="panel">
			<ChartContainer xLabel="time #3" yLabel="density (1/h) #3">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<AreaMarkY
					table="kde_flights"
					x={bin('time', { steps: 150 })}
					y={count()}
					fill="dist_band"
					transforms={stacked ? stackedDensity : density}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>5. Delay, an unstacked area</h3>
		<p class="expect">
			One smooth area of area 1, the shape of the line in 1 (its drawn top is smoothed, not only its
			value). Shift+scroll: smoother or sharper; the area stays 1.
		</p>
		<div class="panel">
			<ChartContainer xLabel="delay (min) #5" yLabel="density (1/min) #5">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<AreaMarkY
					table="kde_flights"
					x={bin('delay', { steps: 150 })}
					y={count()}
					transforms={density}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>6. Delay weighted by distance, in miles and in metres</h3>
		<p class="expect">
			The thin dark line runs along the middle of the wide light one, under the brush too: the
			default bandwidth goes by how many flights the weights are worth, not by their total, which is
			1609 times larger in metres. Shift+scroll tunes one line, the hovered one, so they part.
			Hovering says the share of the distance flown below the point, the same on both.
		</p>
		<div class="panel">
			<ChartContainer xLabel="delay (min) #6" yLabel="density (1/min) #6">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<LineMark
					table="kde_flights"
					x={bin('delay', { steps: 150 })}
					y={sum('distance')}
					stroke="#9ecae1"
					strokeWidth={7}
					transforms={density}
					selection="brush"
				/>
				<LineMark
					table="kde_flights"
					x={bin('delay', { steps: 150 })}
					y={METRES}
					stroke="#08306b"
					strokeWidth={1.5}
					transforms={density}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>4. Distance: brush to filter 1 to 3, 5 and 6</h3>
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
