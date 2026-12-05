<script>
	/**
	 * Two sets of checks.
	 *
	 * A. A measure with no value. `sales` has a category whose revenue is NULL
	 *    in every row (Empty) and one whose revenue is NULL in one of its two
	 *    regions (Gap). A mark's own read casts NULL to NaN, which DuckDB orders
	 *    above every number: neither may lead a top n or a descending sort.
	 *
	 * B. A data-driven rule on an axis another mark defines. The rule takes its
	 *    column's scale type and gives way to the other mark's: a time axis
	 *    stays a time axis, a log axis a log axis.
	 */
	import { sum } from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';
	import { initFjader, topN } from '$lib';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		BarMarkY,
		LineMark,
		RuleMarkX,
		Legend
	} from '$lib/components';
	import { Grid } from '$lib/components/guides';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);

	onMount(() => {
		(async () => {
			try {
				// Totals: Big 300, Mid 200, Gap 90 (North only), Small 30, Tiny 6,
				// Empty none.
				await queryEngine.exec(`
					CREATE TABLE sales AS
					SELECT * FROM (VALUES
						('Big', 'North', 100),    ('Big', 'South', 200),
						('Mid', 'North', 150),    ('Mid', 'South', 50),
						('Small', 'North', 10),   ('Small', 'South', 20),
						('Tiny', 'North', 2),     ('Tiny', 'South', 4),
						('Gap', 'North', 90),     ('Gap', 'South', NULL),
						('Empty', 'North', NULL), ('Empty', 'South', NULL)
					) AS t(category, region, revenue)
				`);
				// A value a day through 2024, and three events on the first of
				// March, June and September.
				await queryEngine.exec(`
					CREATE TABLE daily AS
					SELECT DATE '2024-01-01' + CAST(i AS INTEGER) AS day,
						100 + 40 * sin(i / 30.0) + i / 10.0 AS value
					FROM range(366) r(i)
				`);
				await queryEngine.exec(`
					CREATE TABLE events AS
					SELECT * FROM (VALUES
						(DATE '2024-03-01'), (DATE '2024-06-01'), (DATE '2024-09-01')
					) AS t(happened)
				`);
				// A curve over four decades, and marks at 10, 100 and 1000.
				await queryEngine.exec(`
					CREATE TABLE decades AS
					SELECT pow(10, i / 50.0) AS size, 20 + 10 * (i / 50.0) + 3 * sin(i / 8.0) AS cost
					FROM range(201) r(i)
				`);
				await queryEngine.exec(`
					CREATE TABLE sizes AS SELECT * FROM (VALUES (10), (100), (1000)) AS t(mark)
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
	<div class="status">Generating data...</div>
{:else}
	<div class="container">
		<h1>Empty measures, and rules on another mark's axis</h1>

		<h2>A. A measure with no value</h2>
		<p class="lede">
			Revenue by category: Big 300, Mid 200, Gap 90, Small 30, Tiny 6. Empty has rows and no revenue
			at all; Gap has none in the South.
		</p>

		<h3>1. Top 3</h3>
		<p class="expect">Big, Mid, Gap. Not Empty.</p>
		<div class="panel">
			<ChartContainer xLabel="category #1" yLabel="revenue #1">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<BarMarkY table="sales" x="category" y={sum('revenue')} transforms={[topN(3)]} />
			</ChartContainer>
		</div>

		<h3>2. Top 2 with Other</h3>
		<p class="expect">
			Big, Mid, then Other at 126 (Gap 90 + Small 30 + Tiny 6): a bar, not a gap. Its tooltip lists
			Empty among its members.
		</p>
		<div class="panel">
			<ChartContainer xLabel="category #2" yLabel="revenue #2">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<BarMarkY
					table="sales"
					x="category"
					y={sum('revenue')}
					transforms={[topN(2, { includeOthers: true })]}
				/>
			</ChartContainer>
		</div>

		<h3>3. Top 3, stacked by region</h3>
		<p class="expect">
			Big, Mid, Gap, by their totals. Gap is one segment (North, 90): its missing South neither
			lifts it to the front nor drops it.
		</p>
		<div class="panel">
			<ChartContainer xLabel="category #3" yLabel="revenue #3">
				<Legend color="region" />
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<BarMarkY
					table="sales"
					x="category"
					y={sum('revenue')}
					fill="region"
					transforms={[topN(3)]}
				/>
			</ChartContainer>
		</div>

		<h3>4. Top 2 with Other, stacked by region</h3>
		<p class="expect">
			Big, Mid, Other. Other's North is 102 (Gap 90 + Small 10 + Tiny 2) and its South 24 (Small 20
			+ Tiny 4): both segments drawn.
		</p>
		<div class="panel">
			<ChartContainer xLabel="category #4" yLabel="revenue #4">
				<Legend color="region" />
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<BarMarkY
					table="sales"
					x="category"
					y={sum('revenue')}
					fill="region"
					transforms={[topN(2, { includeOthers: true })]}
				/>
			</ChartContainer>
		</div>

		<h3>5. Sorted descending, every category</h3>
		<p class="expect">Big, Mid, Gap, Small, Tiny, then Empty: last, an empty band, not first.</p>
		<div class="panel">
			<ChartContainer xLabel="category #5" yLabel="revenue #5">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<BarMarkY table="sales" x="category" y={sum('revenue')} sort={{ x: 'y', order: 'desc' }} />
			</ChartContainer>
		</div>

		<h3>6. Sorted ascending, every category</h3>
		<p class="expect">Tiny, Small, Gap, Mid, Big, then Empty: last here as well.</p>
		<div class="panel">
			<ChartContainer xLabel="category #6" yLabel="revenue #6">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<BarMarkY table="sales" x="category" y={sum('revenue')} sort={{ x: 'y', order: 'asc' }} />
			</ChartContainer>
		</div>

		<h3>7. Top 10 of six categories</h3>
		<p class="expect">All six, Empty last as an empty band.</p>
		<div class="panel">
			<ChartContainer xLabel="category #7" yLabel="revenue #7">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<BarMarkY table="sales" x="category" y={sum('revenue')} transforms={[topN(10)]} />
			</ChartContainer>
		</div>

		<h2>B. A data-driven rule on another mark's axis</h2>
		<p class="lede">
			The console must show no "Scale config error" and no "Scale type conflict" for this page.
		</p>

		<h3>8. A date rule on a line's time axis</h3>
		<p class="expect">
			The x axis reads months of 2024, not large numbers. Three red rules, on 1 March, 1 June and 1
			September. Pan and zoom: they stay on those dates.
		</p>
		<div class="panel">
			<ChartContainer xScale={false} yScale={false} xLabel="day #8" yLabel="value #8">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<LineMark table="daily" x="day" y="value" />
				<RuleMarkX table="events" x="happened" stroke="#dc2626" />
			</ChartContainer>
		</div>

		<h3>9. A numeric rule on a line's log axis</h3>
		<p class="expect">
			The x axis is logarithmic (1, 10, 100, 1000, 10000 evenly spaced). Three red rules, on 10, 100
			and 1000: evenly spaced, on those ticks.
		</p>
		<div class="panel">
			<ChartContainer xScale={false} yScale={false} xLabel="size #9" yLabel="cost #9">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<LineMark table="decades" x="size" y="cost" preferredXScaleType="log" />
				<RuleMarkX table="sizes" x="mark" stroke="#dc2626" />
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
		height: 280px;
	}
	.lede,
	.expect {
		color: #555;
	}
	.status {
		padding: 16px;
	}
</style>
