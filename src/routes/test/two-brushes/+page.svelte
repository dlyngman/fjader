<script>
	/**
	 * Two brushes on one shared date axis. Each has its own range and filters
	 * its own charts; clearing one leaves the other. A detail chart that names a
	 * filter group follows that group's brush only; one that names none follows
	 * the last brush moved of those still drawn.
	 */
	import { count } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import {
		ChartContainer,
		Frame,
		Grid,
		AxisLeft,
		AxisBottom,
		BarMarkY,
		IntervalX,
		LineMark
	} from '$lib/components';

	const { queryEngine } = initFjader();
	let ready = $state(false);
	let same = $state(false);
	let shown = $state({ sales: true, returns: true });
	/** The filter group each overview's brush writes. */
	const group = $derived({ sales: 'sales', returns: same ? 'sales' : 'returns' });

	onMount(async () => {
		await queryEngine.exec(`
			CREATE TABLE events AS
			SELECT
				DATE '2024-01-01' + (floor(random() * 366))::INTEGER AS day,
				['north', 'south', 'east', 'west'][1 + (random() * 4)::INTEGER % 4] AS region
			FROM range(40000)
		`);
		ready = true;
	});
</script>

<div class="page">
	<h2>Two brushes on one axis</h2>
	<ol>
		<li>Brush March in "sales", then June in "returns". Both stay, and each filters its bars.</li>
		<li>
			The sales detail stays on March. The last one follows the brush moved last: June, then March
			again when you clear June (click beside it). Clearing June leaves the sales brush and bars.
		</li>
		<li>Pan a detail chart: only the brush it follows moves.</li>
		<li>With June brushed, take "returns" off the page: the last detail goes to March.</li>
		<li>
			"One filter group", and brush both again: clearing one leaves the other. (The bars of that
			group are filtered by both, so March and June together leave none.)
		</li>
		<li>Zoom or pan an overview: the other one goes with it, as they share the axis.</li>
	</ol>
	<p>
		<label><input type="checkbox" bind:checked={same} /> One filter group for both brushes</label>
		{#each ['sales', 'returns'] as name (name)}
			<label><input type="checkbox" bind:checked={shown[name]} /> {name} on the page</label>
		{/each}
	</p>
	{#if ready}
		{#key same}
			{#each ['sales', 'returns'] as name (name)}
				{#if shown[name]}
					<h3>Overview: {name} (selection="{group[name]}")</h3>
					<div class="row">
						<div class="wide">
							<ChartContainer yLabel="rows_{name}">
								<Frame /><Grid /><AxisLeft /><AxisBottom />
								<LineMark table="events" x="day" y={count()} />
								<IntervalX selection={group[name]} />
							</ChartContainer>
						</div>
						<div class="bars">
							<ChartContainer yLabel="bars_{name}">
								<Frame /><AxisLeft /><AxisBottom />
								<BarMarkY table="events" x="region" y={count()} selection={group[name]} />
							</ChartContainer>
						</div>
					</div>
				{/if}
			{/each}
			<h3>Detail: useXSelection="sales"</h3>
			<div class="wide">
				<ChartContainer yLabel="detail_sales" useXSelection="sales">
					<Frame /><Grid /><AxisLeft /><AxisBottom />
					<LineMark table="events" x="day" y={count()} />
				</ChartContainer>
			</div>
			<h3>Detail: useXSelection, any brush on the column</h3>
			<div class="wide">
				<ChartContainer yLabel="detail_any" useXSelection>
					<Frame /><Grid /><AxisLeft /><AxisBottom />
					<LineMark table="events" x="day" y={count()} />
				</ChartContainer>
			</div>
		{/key}
	{/if}
</div>

<style>
	.page {
		padding: 20px;
		max-width: 1100px;
	}
	.row {
		display: flex;
		gap: 16px;
	}
	.wide {
		width: 720px;
		height: 170px;
	}
	.bars {
		width: 300px;
		height: 170px;
	}
	label {
		margin-right: 20px;
	}
</style>
