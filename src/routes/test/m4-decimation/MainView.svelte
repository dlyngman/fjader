<script>
	import { ChartContainer, Grid, Crosshair, LineMark } from '$lib/components';

	/**
	 * only:        'auto' mounts the default chart alone (the one whose
	 *              density decides decimation and auto-dots), for a session
	 *              that measures its count queries: the reference chart beside
	 *              it would draw every row and count too.
	 * rows:        the table's rows (three equal series), said in the heading.
	 * onLODChange: the default chart's density decisions (lod.onLODChange).
	 * curve:       the default chart's curve (LineMark's own default when
	 *              not given).
	 */
	let {
		only = null,
		rows = 100_000,
		onLODChange = undefined,
		curve = undefined,
		/** The default chart's lod.decimate, when forced (the page's ?decimate=). */
		decimate = undefined
	} = $props();
	const autoLod = $derived(
		onLODChange || decimate !== undefined
			? { ...(onLODChange ? { onLODChange } : {}), ...(decimate !== undefined ? { decimate } : {}) }
			: undefined
	);
	const perSeries = $derived((rows / 3).toLocaleString());
</script>

<div class="main-view-container">
	<h2>M4 Decimation Test</h2>
	<p>
		{rows.toLocaleString()} points ({perSeries} per series). M4 should auto-activate and decimate to
		~4 points/pixel.
	</p>

	<div class="charts-grid">
		{#if !only}
			<div class="chart-wrapper">
				<h3>M4 Enabled (decimate=true)</h3>
				<ChartContainer xLabel="x" yLabel="y" xZoomLimit={10000} yZoomLimit={10000}>
					<Grid />
					<LineMark
						table="dense_timeseries"
						x="x"
						y="y"
						stroke="series"
						curve="monotone"
						strokeWidth={1.5}
						lod={{ decimate: true, dots: false }}
						dotRadius={0}
					/>

					<Crosshair />
				</ChartContainer>
			</div>

			<div class="chart-wrapper">
				<h3>M4 Disabled (decimate=false) - Reference</h3>
				<ChartContainer xLabel="x" yLabel="y">
					<Grid />
					<LineMark
						table="dense_timeseries"
						x="x"
						y="y"
						stroke="series"
						strokeWidth={1.5}
						lod={{ decimate: false }}
					/>

					<Crosshair />
				</ChartContainer>
			</div>
		{/if}
		<div class="chart-wrapper">
			<h3>M4 Auto (default)</h3>
			<ChartContainer xLabel="x" yLabel="y" xZoomLimit={100000} yZoomLimit={100000}>
				<Grid />
				<LineMark
					table="dense_timeseries"
					x="x"
					y="y"
					stroke="series"
					{curve}
					strokeWidth={1.5}
					lod={autoLod}
				/>

				<Crosshair />
			</ChartContainer>
		</div>
	</div>
</div>

<style>
	.main-view-container {
		width: 100%;
		padding: 20px;
	}

	h2 {
		margin-bottom: 10px;
	}

	p {
		margin-bottom: 20px;
		color: #666;
	}

	.charts-grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(400px, 1fr));
		gap: 20px;
	}

	.chart-wrapper {
		width: 100%;
		aspect-ratio: 4/3;
		min-height: 300px;
		max-height: 500px;
	}

	h3 {
		margin-bottom: 10px;
		font-size: 14px;
		color: #333;
	}
</style>
