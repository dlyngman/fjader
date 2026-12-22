<script>
	/**
	 * Categories that are dates and times.
	 *
	 * Clicks: a bar's label filters the chart beside it. The value goes back into
	 * SQL as what it was; as the number it is in the browser, DuckDB refused it.
	 *
	 * Labels: read as dates and times, not as that number, on the axis, over the
	 * plot (the margin label), in the tooltip and as facet headings. Each day has
	 * a count of its own (100, 200, … 500), and there is one day unknown (NULL).
	 */
	import { count } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		BarMarkY,
		MarginLabel,
		Toggle
	} from '$lib/components';

	const { queryEngine } = initFjader();
	let ready = $state(false);
	let format = $state(null);
	const weekday = (date) => date.toLocaleDateString('en', { weekday: 'long', timeZone: 'UTC' });

	onMount(async () => {
		await queryEngine.exec(`
			CREATE TABLE days AS
			SELECT
				DATE '2024-03-01' + d::INTEGER AS day,
				TIMESTAMP '2024-03-01 08:30:00.123456' + INTERVAL (d) DAY AS moment,
				TIME '08:30:00' + INTERVAL (d * 15) MINUTE AS slot,
				['A', 'B', 'C'][1 + i % 3] AS kind
			FROM range(5) a(d), range(500) b(i)
			WHERE i < (d + 1) * 100
			UNION ALL SELECT NULL, NULL, NULL, 'A' FROM range(60)
		`);
		ready = true;
	});
</script>

<div class="page">
	<h2>Categories that are dates</h2>
	{#if ready}
		<label>
			tickFormat, and the facets' fxTickFormat
			<select bind:value={format}>
				<option value={null}>none: in full</option>
				<option value="%b %d">%b %d</option>
				<option value="%H:%M">%H:%M</option>
				<option value={weekday}>a function: the weekday</option>
			</select>
		</label>
		{#each [['day', 'DATE'], ['moment', 'TIMESTAMP, to the microsecond'], ['slot', 'TIME']] as [field, type] (field)}
			<h3>{type}</h3>
			<div class="row">
				<div class="chart labels">
					<p>Click a label under a bar; Cmd+click (Ctrl elsewhere) adds another.</p>
					<ChartContainer yLabel="rows_{field}">
						<Frame />
						<AxisLeft />
						<AxisBottom tickFormat={format} />
						<MarginLabel bands />
						<BarMarkY table="days" x={field} y={count()} selection="s-{field}" />
						<Toggle selection="s-{field}" {field} />
					</ChartContainer>
				</div>
				<div class="chart">
					<p>
						The selected bars' rows: 1,560 with none selected; the first alone 100, the last 500,
						NULL 60.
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
		<h3>Facets by a DATE</h3>
		<div class="chart wide">
			<ChartContainer fx="day" fxTickFormat={format} yLabel="facet_rows">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<BarMarkY table="days" x="kind" y={count()} />
			</ChartContainer>
		</div>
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
	/* Room for a timestamp in full, to the microsecond, under each bar. */
	.labels {
		flex: 1;
		min-width: 900px;
	}
	.wide {
		width: 900px;
	}
	select {
		margin: 0 0 16px 8px;
	}
	p {
		margin: 0 0 8px;
		font-size: 12px;
		color: #666;
	}
</style>
