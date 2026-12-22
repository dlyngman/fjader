<script>
	/**
	 * Categories that are dates: a click on a bar's label filters the chart
	 * beside it. The value goes back into SQL as a date or a
	 * timestamp; as the number it is in the browser, DuckDB refused it, and the
	 * filtered chart showed the error.
	 *
	 * Each day has a count of its own (100, 200, … 500), so the filtered chart
	 * shows which days are in: its three bars are a third of the selected days'
	 * rows each.
	 */
	import { count } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import { ChartContainer, Frame, AxisLeft, AxisBottom, BarMarkY, Toggle } from '$lib/components';

	const { queryEngine } = initFjader();
	let ready = $state(false);

	onMount(async () => {
		await queryEngine.exec(`
			CREATE TABLE days AS
			SELECT
				DATE '2024-03-01' + d::INTEGER AS day,
				TIMESTAMP '2024-03-01 08:30:00.123456' + INTERVAL (d) DAY AS moment,
				['A', 'B', 'C'][1 + i % 3] AS kind
			FROM range(5) a(d), range(500) b(i)
			WHERE i < (d + 1) * 100
		`);
		ready = true;
	});
</script>

<div class="page">
	<h2>Categories that are dates</h2>
	{#if ready}
		{#each [['day', 'DATE'], ['moment', 'TIMESTAMP, to the microsecond']] as [field, type] (field)}
			<h3>{type}</h3>
			<div class="row">
				<div class="chart">
					<p>Click a label under a bar; Cmd+click (Ctrl elsewhere) adds another.</p>
					<ChartContainer yLabel="rows_{field}">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY table="days" x={field} y={count()} selection="s-{field}" />
						<Toggle selection="s-{field}" {field} />
					</ChartContainer>
				</div>
				<div class="chart">
					<p>
						The selected days' rows: 1,500 with none selected; the first day alone 100, the last
						500.
					</p>
					<ChartContainer yLabel="kinds_{field}">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY table="days" x="kind" y={count()} selection="s-{field}" />
					</ChartContainer>
				</div>
			</div>
		{/each}
	{:else}
		<p>Making the table…</p>
	{/if}
</div>

<style>
	.page {
		padding: 20px;
	}
	.row {
		display: flex;
		gap: 24px;
		margin-bottom: 48px;
	}
	.chart {
		width: 420px;
		height: 280px;
	}
	p {
		margin: 0 0 8px;
		font-size: 12px;
		color: #666;
	}
</style>
