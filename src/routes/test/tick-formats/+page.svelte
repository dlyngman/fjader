<script>
	/**
	 * Custom tick formats on every continuous axis type, as the axis, the
	 * margin label and the tooltip show them.
	 *
	 * Each chart's x axis is given a tickFormat. Hover a dot: the margin label
	 * under the x axis and the tooltip's x value should use the same format as
	 * the axis's tick labels.
	 *
	 *   1. linear, "$,.0f"           (the control: works today)
	 *   2. log, "$,.0f"
	 *   3. log, a function: v => Math.round(v) + " u", on the same column as 2:
	 *      one scale, two charts each formatting it their own way
	 *   4. symlog, both signs, "+,.0f"
	 *   5. symlog, all negative, no format: ticks like -10k, not raw numbers
	 *   6. time, "%b %Y"; zoomed in to days, d3's own labels, and the hover's full date
	 *   7. linear, no format of its own, on chart 1's scale: reads like chart 1
	 *      (the format the charts on a scale agree on)
	 *   8. linear, ".2s", on a column of its own
	 *
	 * Zoomed in, no two tick labels read alike (1, 2, 4, 7, 8): a specifier's
	 * precision is the least the ticks are written with.
	 */
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import {
		ChartContainer,
		DotsMark,
		AxisBottom,
		AxisLeft,
		MarginLabel,
		Crosshair
	} from '$lib/components';

	const { queryEngine } = initFjader();
	let loaded = $state(false);
	let failed = $state(null);

	onMount(async () => {
		try {
			await queryEngine.exec(`
				CREATE TABLE tf AS SELECT
					i,
					pow(10, i / 40.0) AS pos,
					CASE WHEN i % 2 = 0 THEN 1 ELSE -1 END * pow(10, i / 40.0) AS mixed,
					-pow(10, i / 40.0) AS neg,
					DATE '2024-01-01' + (i * 2)::INTEGER AS day,
					sin(i / 10.0) AS v
				FROM range(200) t(i)
			`);
			loaded = true;
		} catch (e) {
			failed = String(e);
		}
	});

	const unit = (v) => `${Math.round(v)} u`;
	const charts = [
		{ title: '1. linear, "$,.0f" (control)', x: 'i', type: null, format: '$,.0f' },
		{ title: '2. log, "$,.0f"', x: 'pos', type: 'log', format: '$,.0f' },
		{ title: '3. log, a function (same scale as 2)', x: 'pos', type: 'log', format: unit },
		{ title: '4. symlog, both signs, "+,.0f"', x: 'mixed', type: 'symlog', format: '+,.0f' },
		{ title: '5. symlog, all negative, no format', x: 'neg', type: 'symlog', format: null },
		{ title: '6. time, "%b %Y"', x: 'day', type: null, format: '%b %Y' },
		{ title: '7. linear, no format, same scale as 1', x: 'i', type: null, format: null },
		{ title: '8. linear, ".2s"', x: 'pos', type: 'linear', format: '.2s' }
	];
</script>

<div class="page">
	<h2>Tick formats</h2>
	<p>
		Hover a dot in each chart: the x margin label and the tooltip's x should match the axis's tick
		labels' format. Zoom in: no two tick labels read alike, and zoomed back out they are as they
		were.
	</p>
	{#if failed}
		<p>Failed: {failed}</p>
	{:else if loaded}
		<div class="grid">
			{#each charts as chart (chart.title)}
				<div>
					<h3>{chart.title}</h3>
					<div class="chart">
						<ChartContainer xLabel={chart.x} yLabel="v">
							<DotsMark table="tf" x={chart.x} y="v" r={3} preferredXScaleType={chart.type} />
							<AxisBottom tickFormat={chart.format} />
							<AxisLeft />
							<MarginLabel />
							<Crosshair />
						</ChartContainer>
					</div>
				</div>
			{/each}
		</div>
	{/if}
</div>

<style>
	.page {
		padding: 1rem;
	}
	.grid {
		display: grid;
		grid-template-columns: repeat(2, 520px);
		gap: 1rem;
	}
	.chart {
		width: 520px;
		height: 240px;
	}
</style>
