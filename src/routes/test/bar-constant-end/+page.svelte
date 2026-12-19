<script>
	/**
	 * A bar with a constant end: BarMarkY with y1={50}, BarMarkX with x1={50},
	 * each bar from 50 to its value (60 to 100). The two marks are the same
	 * code apart from the axis, but only BarMarkX passed its constant end to
	 * the lifecycle (`constants`). Both charts should look the same, turned:
	 * every bar starting at 50, and 50 on the value axis or the bars clipped
	 * at the plot's edge alike.
	 */
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import {
		ChartContainer,
		BarMarkY,
		BarMarkX,
		AreaMarkY,
		AxisBottom,
		AxisLeft
	} from '$lib/components';

	const { queryEngine } = initFjader();
	let loaded = $state(false);

	onMount(async () => {
		// A table a chart: the same rows under three names, so each chart's value
		// axis is its own scale (an axis is shared by table and column) and
		// answers for its own mark alone.
		for (const name of ['bce_bary', 'bce_barx', 'bce_area']) {
			await queryEngine.exec(`
				CREATE TABLE ${name} AS SELECT * FROM (VALUES
					('a', 0.0, 60.0), ('b', 1.0, 70.0), ('c', 2.0, 80.0), ('d', 3.0, 90.0), ('e', 4.0, 100.0)
				) t(k, i, v)
			`);
		}
		loaded = true;
	});
</script>

<div class="page">
	<h2>A mark with a constant end</h2>
	{#if loaded}
		<div class="row">
			<div class="chart">
				<h3>BarMarkY, y1={50} y2="v"</h3>
				<ChartContainer xLabel="k" yLabel="v">
					<BarMarkY table="bce_bary" x="k" y1={50} y2="v" />
					<AxisBottom />
					<AxisLeft />
				</ChartContainer>
			</div>
			<div class="chart">
				<h3>BarMarkX, x1={50} x2="v"</h3>
				<ChartContainer xLabel="v" yLabel="k">
					<BarMarkX table="bce_barx" y="k" x1={50} x2="v" />
					<AxisBottom />
					<AxisLeft />
				</ChartContainer>
			</div>
			<div class="chart">
				<h3>AreaMarkY, y1={50} y2="v"</h3>
				<ChartContainer xLabel="i" yLabel="v">
					<AreaMarkY table="bce_area" x="i" y1={50} y2="v" />
					<AxisBottom />
					<AxisLeft />
				</ChartContainer>
			</div>
		</div>
	{/if}
</div>

<style>
	.page {
		padding: 16px;
		font-family: system-ui, sans-serif;
	}
	.row {
		display: flex;
		gap: 24px;
	}
	.chart {
		width: 420px;
		height: 320px;
	}
</style>
