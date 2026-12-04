<script>
	/**
	 * Marks that cannot draw, or draw without something asked for: one case
	 * each, beside a mark that is right where that matters.
	 *
	 * What to check now is in the CONSOLE: each case says one line, once, in
	 * one form (`fjader: <mark type> <mark id> on "<table>" <what>`), an error
	 * for a mark that draws nothing and a warning for one that draws without
	 * something. And on the page: a chart with a broken mark still ENTERS, its
	 * good mark drawn, without waiting on the broken one.
	 *
	 * "Load the missing table" creates `late` and tells the engine the data
	 * was reloaded (`clearQueryCache`), which is what reruns a setup that
	 * failed: the marks on `late` then draw, and say nothing more.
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
				Expected: the bars of <code>good</code> enter at once; one error, "draws nothing: its setup failed".
				After "Load the missing table": the second bars draw.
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
				enter without waiting a second for the line; one error for the line. After "Load the missing
				table": the line draws over the bars.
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
				<code>y=sum('nope')</code>. Expected: an empty chart and one error, "draws nothing: its
				query failed", naming the column, from DuckDB.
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
				A bar mark's x is a band; <code>bin('v')</code> has no stable categories. Expected: nothing drawn,
				one error "draws nothing on x", with the advice to use a rect mark.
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
				<code>sort={'{{ y: "importanse" }}'}</code>. Expected: the bars drawn, unsorted, and one
				WARNING "its y axis is not sorted".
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
