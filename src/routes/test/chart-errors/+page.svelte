<script>
	/**
	 * Marks that cannot draw, or draw without something asked for: one case
	 * each, beside a mark that is right where that matters.
	 *
	 * What to check, on the page:
	 * - A chart none of whose data marks can draw says why in a PANEL over its
	 *   plot (cases 1 right, 3, 4).
	 * - A chart with a broken mark beside one that draws says it in a STRIP
	 *   above the plot, which stays, and ENTERS without waiting on the broken
	 *   mark (case 2).
	 * - A mark that draws without something asked for says it in a muted
	 *   strip (case 5).
	 * - A healthy chart has neither (case 1 left).
	 * - A faceted chart whose mark fails before its facet is known says so in
	 *   the place of its grid of cells (case 6).
	 * - The text can be selected and copied, and names the mark by what it
	 *   is, never by its id.
	 *
	 * And in the console: each case says one line, once, in one form
	 * (`fjader: <mark type> <mark id> on "<table>" <what>`).
	 *
	 * "Load the missing table" creates `late` and tells the engine the data
	 * was reloaded (`clearQueryCache`), which is what reruns a setup that
	 * failed: the marks on `late` then draw, and their panel and strip go.
	 */
	import { count, sum } from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';
	import { initFjader } from '$lib';
	import {
		ChartContainer,
		Grid,
		AxisLeft,
		AxisBottom,
		BarMarkX,
		BarMarkY,
		LineMark
	} from '$lib/components';
	import { bin } from '$lib/sql/bin';

	const { queryEngine } = initFjader();

	let isLoaded = $state(false);
	let loadError = $state(null);
	let lateLoaded = $state(false);

	const ROWS = `
		SELECT
			['a', 'b', 'c', 'd'][1 + CAST(floor(random() * 4) AS INTEGER)] AS feature,
			CAST(floor(random() * 100) AS INTEGER) AS v,
			random() * 10 AS w
		FROM range(2000)
	`;

	onMount(async () => {
		try {
			await queryEngine.exec(`CREATE TABLE good AS ${ROWS}`);
			isLoaded = true;
		} catch (error) {
			console.error('Initialization error:', error);
			loadError = error.message;
		}
	});

	async function loadLate() {
		await queryEngine.exec(`CREATE TABLE late AS ${ROWS}`);
		// The data was reloaded: a setup that failed runs again.
		await queryEngine.clearQueryCache();
		lateLoaded = true;
	}
</script>

{#if loadError}
	<div class="status">Error: {loadError}</div>
{:else if !isLoaded}
	<div class="status">Generating data...</div>
{:else}
	<div class="container">
		<h1>Marks that cannot draw</h1>
		<p class="lede">
			Open the console. Each case below says one line there, once. Every chart enters: a broken mark
			does not keep the mark beside it waiting.
		</p>
		<button onclick={loadLate} disabled={lateLoaded}>
			{lateLoaded ? 'The missing table is loaded' : 'Load the missing table'}
		</button>

		<section>
			<h2>1. A mark on a table that is not there, beside one that is right</h2>
			<p class="desc">
				Bars of <code>good</code>, and bars of <code>late</code>, which does not exist yet.
				Expected: the left chart draws and says nothing; the right one has a panel, "The bar mark
				draws nothing: its setup failed". After "Load the missing table": the panel goes and the
				bars draw.
			</p>
			<div class="row">
				<div class="panel">
					<ChartContainer xLabel="feature" yLabel="count">
						<Grid />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY table="good" x="feature" y={count()} />
					</ChartContainer>
				</div>
				<div class="panel">
					<ChartContainer xLabel="feature" yLabel="count">
						<Grid />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY table="late" x="feature" y={count()} />
					</ChartContainer>
				</div>
			</div>
		</section>

		<section>
			<h2>2. Two marks in one chart, one on the missing table</h2>
			<p class="desc">
				Bars of <code>good</code> and a line of <code>late</code> in the same chart. Expected: the bars
				enter without waiting a second for the line, under a strip, "The line mark draws nothing: its
				setup failed". After "Load the missing table": the strip goes and the line draws over the bars.
			</p>
			<div class="panel">
				<ChartContainer xLabel="feature" yLabel="count">
					<Grid />
					<AxisLeft />
					<AxisBottom />
					<BarMarkY table="good" x="feature" y={count()} />
					<LineMark table="late" x="feature" y={count()} />
				</ChartContainer>
			</div>
		</section>

		<section>
			<h2>3. A column the table does not have</h2>
			<p class="desc">
				<code>y=sum('nope')</code>. Expected: a panel, "The bar mark draws nothing: its query
				failed", naming the column, from DuckDB.
			</p>
			<div class="panel">
				<ChartContainer xLabel="feature" yLabel="sum of nope">
					<Grid />
					<AxisLeft />
					<AxisBottom />
					<BarMarkY table="good" x="feature" y={sum('nope')} />
				</ChartContainer>
			</div>
		</section>

		<section>
			<h2>4. bin() on a band axis</h2>
			<p class="desc">
				A bar mark's x is a band; <code>bin('v')</code> has no stable categories. Expected: a panel,
				"The bar mark draws nothing on x", with the advice to use a rect mark.
			</p>
			<div class="panel">
				<ChartContainer xLabel="v, binned" yLabel="count">
					<Grid />
					<AxisLeft />
					<AxisBottom />
					<BarMarkY table="good" x={bin('v')} y={count()} />
				</ChartContainer>
			</div>
		</section>

		<section>
			<h2>5. A sort that names nothing</h2>
			<p class="desc">
				<code>sort={'{{ y: "importanse" }}'}</code>. Expected: the bars drawn, unsorted, under a
				muted strip, "The bar mark is not sorted on y".
			</p>
			<div class="panel">
				<ChartContainer xLabel="sum of w" yLabel="feature">
					<Grid />
					<AxisLeft />
					<AxisBottom />
					<BarMarkX table="good" x={sum('w')} y="feature" sort={{ y: 'importanse' }} />
				</ChartContainer>
			</div>
		</section>

		<section>
			<h2>6. A faceted chart whose mark fails before its facet is known</h2>
			<p class="desc">
				Faceted by <code>feature</code>, its bars on <code>late</code>. The facet's categories come
				from the mark's setup, which fails, so there are none and no grid of cells. Expected: a
				panel in the grid's place, "The bar mark draws nothing: its setup failed", not "Discovering
				facet categories..." for good. After "Load the missing table": a grid of four cells.
			</p>
			<div class="panel">
				<ChartContainer fx="feature" xLabel="v" yLabel="count">
					<Grid />
					<AxisLeft />
					<AxisBottom />
					<BarMarkY table="late" x="feature" y={count()} />
				</ChartContainer>
			</div>
		</section>
	</div>
{/if}

<style>
	.container {
		max-width: 1000px;
		margin: 0 auto;
		padding: 16px;
	}
	.row {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 16px;
	}
	.panel {
		height: 260px;
	}
	.lede,
	.desc {
		color: #555;
	}
	.status {
		padding: 16px;
	}
	section {
		margin-top: 24px;
	}
</style>
