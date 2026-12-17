<script>
	import { sum } from '@uwdata/mosaic-sql';
	import { ChartContainer, Grid, Crosshair, LineMark, DotsMark } from '$lib/components';

	let smoothWindow = $state(0);
	let pollInterval = null;
	let flipped = $state(false);
</script>

<div class="container">
	<h2>LOD Smoothing Overlay Test</h2>
	<p>
		Zoomed out: shift+scroll to add rolling average smoothing (one lag at a time). Zoomed in:
		shift+scroll to control dots threshold.
	</p>
	<p class="hint">
		Current smooth window: <strong>{smoothWindow}</strong>
		{#if smoothWindow > 0}
			({2 * smoothWindow + 1}-point rolling average)
		{:else}
			(off)
		{/if}
	</p>

	<div class="chart-wrapper">
		<ChartContainer xLabel="time" yLabel="value" xZoomLimit={10000} yZoomLimit={10000}>
			<Grid />
			<LineMark
				table="noisy_timeseries"
				x="time"
				y="value"
				stroke="series"
				strokeWidth={1.5}
				lod
				onMarkLOD={(surface) => {
					clearInterval(pollInterval);
					pollInterval = null;
					if (surface) {
						pollInterval = setInterval(() => {
							const smooth = surface.getParams().find((p) => p.id === 'smooth.window');
							smoothWindow = smooth ? Number(smooth.get()) : 0;
						}, 100);
					}
				}}
			/>

			<Crosshair />
		</ChartContainer>
	</div>

	<h3>Single series (no stroke grouping)</h3>
	<div class="chart-wrapper">
		<ChartContainer xLabel="time" yLabel="value" xZoomLimit={10000} yZoomLimit={10000}>
			<Grid />
			<LineMark table="noisy_timeseries" x="time" y="value" strokeWidth={1} lod />

			<Crosshair />
		</ChartContainer>
	</div>

	<h3>An aggregate y: sum(value), by series</h3>
	<p class="hint">
		One row a minute per series, so the sums are the values: the line is the one above. Its
		smoothing is a rolling mean of the sums, and stays on the line (a rolling sum would rise to
		2·window + 1 times it).
	</p>
	<div class="chart-wrapper">
		<ChartContainer xLabel="time" yLabel="sum(value)" xZoomLimit={10000} yZoomLimit={10000}>
			<Grid />
			<LineMark
				table="noisy_timeseries"
				x="time"
				y={sum('value')}
				stroke="series"
				strokeWidth={1.5}
				lod
			/>

			<Crosshair />
		</ChartContainer>
	</div>

	<h3>A table switched for another with the same columns</h3>
	<p class="hint">
		<button onclick={() => (flipped = !flipped)}>
			table: {flipped ? 'noisy_flipped' : 'noisy_timeseries'}
		</button>
		noisy_flipped is the same rows with the values negated: on a switch the two series change places
		(the upper one becomes the lower) and the y labels change sign.
	</p>
	<div class="chart-wrapper">
		<ChartContainer xLabel="time" yLabel="value" xZoomLimit={10000} yZoomLimit={10000}>
			<Grid />
			<LineMark
				table={flipped ? 'noisy_flipped' : 'noisy_timeseries'}
				x="time"
				y="value"
				stroke="series"
				strokeWidth={1.5}
				lod
			/>

			<Crosshair />
		</ChartContainer>
	</div>

	<h3>The same switch on dots, for comparison</h3>
	<p class="hint">Dots already rebuilt on a new table: the same button switches them.</p>
	<div class="chart-wrapper">
		<ChartContainer xLabel="time" yLabel="value" xZoomLimit={10000} yZoomLimit={10000}>
			<Grid />
			<DotsMark
				table={flipped ? 'noisy_flipped' : 'noisy_timeseries'}
				x="time"
				y="value"
				fill="series"
				r={1.5}
			/>
		</ChartContainer>
	</div>
</div>

<style>
	.container {
		width: 100%;
		padding: 20px;
		display: flex;
		flex-direction: column;
		gap: 16px;
	}

	h2,
	h3 {
		margin: 0;
	}

	p {
		margin: 0;
		color: #666;
	}

	.hint {
		font-family: monospace;
		font-size: 13px;
	}

	.chart-wrapper {
		width: 100%;
		height: 45vh;
		min-height: 250px;
	}
</style>
