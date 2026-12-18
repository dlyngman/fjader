<script>
	/**
	 * Props changed after a chart mounted: does the chart follow?
	 *
	 * 1. margin: the button moves the left margin between 75 and 200 px.
	 *    The plot should move right and narrow, and back.
	 * 2. colour scale type: the button switches the dots' fill between type
	 *    "sequential" and "diverging", scheme "rdbu" both times. rdbu is a
	 *    diverging scheme, whose own type decides: the dots look the same
	 *    either way, and stay drawn (switching once started a new colour
	 *    scale with no domain, and most dots vanished).
	 * 3. selection: brush either top chart. The bottom dots respond to the
	 *    group the button names; switching it should move which brush
	 *    filters them.
	 */
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import { ChartContainer, DotsMark, AxisBottom, AxisLeft, IntervalX } from '$lib/components';

	const { queryEngine } = initFjader();
	let loaded = $state(false);

	let wide = $state(false);
	const margin = $derived({ left: wide ? 200 : 75 });
	let diverging = $state(false);
	const fill = $derived({
		field: 'v',
		scheme: 'rdbu',
		type: diverging ? 'diverging' : 'sequential'
	});
	let group = $state('pa');

	onMount(async () => {
		await queryEngine.exec(`
			CREATE TABLE pm AS SELECT
				i::DOUBLE AS i,
				sin(i / 10.0) * 0.6 + 0.4 AS v
			FROM range(200) t(i)
		`);
		loaded = true;
	});
</script>

<div class="page">
	<h2>Props changed after mount</h2>
	{#if loaded}
		<h3>1. margin</h3>
		<button onclick={() => (wide = !wide)}>left margin: {wide ? 200 : 75} px (switch)</button>
		<div class="chart">
			<ChartContainer xLabel="i" yLabel="v" {margin}>
				<DotsMark table="pm" x="i" y="v" r={3} />
				<AxisBottom />
				<AxisLeft />
			</ChartContainer>
		</div>

		<h3>2. colour scale type</h3>
		<button onclick={() => (diverging = !diverging)}
			>fill type: {diverging ? 'diverging' : 'sequential'} (switch)</button
		>
		<div class="chart">
			<ChartContainer xLabel="i" yLabel="v">
				<DotsMark table="pm" x="i" y="v" r={5} {fill} />
				<AxisBottom />
				<AxisLeft />
			</ChartContainer>
		</div>

		<h3>3. selection</h3>
		<div class="row">
			<div>
				<p>Brush group "pa"</p>
				<div class="small">
					<ChartContainer xLabel="i" yLabel="v">
						<DotsMark table="pm" x="i" y="v" r={2} selection="pa" />
						<IntervalX selection="pa" />
						<AxisBottom />
					</ChartContainer>
				</div>
			</div>
			<div>
				<p>Brush group "pb"</p>
				<div class="small">
					<ChartContainer xLabel="i" yLabel="v">
						<DotsMark table="pm" x="i" y="v" r={2} selection="pb" />
						<IntervalX selection="pb" />
						<AxisBottom />
					</ChartContainer>
				</div>
			</div>
		</div>
		<button onclick={() => (group = group === 'pa' ? 'pb' : 'pa')}
			>bottom dots respond to: "{group}" (switch)</button
		>
		<div class="chart">
			<ChartContainer xLabel="i" yLabel="v">
				<DotsMark table="pm" x="i" y="v" r={3} selection={group} />
				<AxisBottom />
				<AxisLeft />
			</ChartContainer>
		</div>
	{/if}
</div>

<style>
	.page {
		padding: 1rem;
	}
	.chart {
		width: 640px;
		height: 220px;
	}
	.row {
		display: flex;
		gap: 1rem;
	}
	.small {
		width: 320px;
		height: 160px;
	}
</style>
