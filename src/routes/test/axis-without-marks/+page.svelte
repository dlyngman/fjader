<script>
	/**
	 * An axis no mark asks for. A data rule across the plot asks only for the
	 * axis it stands on, and a chart may have no marks: such an axis gets a
	 * placeholder scale (ChartScales.fillUnusedAxes), so the chart draws, and the
	 * axis, its ticks and its grid are not drawn unless a domain is pinned on it.
	 */
	import { onMount } from 'svelte';
	import { initFjader } from '$lib';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		DotsMark,
		RuleMarkX,
		RuleMarkY
	} from '$lib/components';
	import { Grid } from '$lib/components/guides';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);
	let showDots = $state(false);

	onMount(() => {
		(async () => {
			try {
				await queryEngine.exec(`
					CREATE TABLE levels AS SELECT * FROM (VALUES (20), (50), (80)) AS t(level)
				`);
				// x from 1000 to 2000, y from 0 to 100: nothing near [0, 1].
				await queryEngine.exec(`
					CREATE TABLE points AS
					SELECT 1000 + i * 10 AS px, 50 + 40 * sin(i / 9.0) AS py FROM range(101) r(i)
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
		<h1>An axis no mark asks for</h1>

		<h3>1. A data rule on y, alone</h3>
		<p class="expect">
			Three horizontal lines at 20, 50 and 80, across the plot. A y axis with its ticks and
			horizontal grid lines; no x axis, no vertical grid lines. A border.
		</p>
		<div class="panel">
			<ChartContainer yLabel="level #1">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<RuleMarkY table="levels" y="level" />
			</ChartContainer>
		</div>

		<h3>2. A data rule on x, alone</h3>
		<p class="expect">Three vertical lines at 20, 50 and 80. An x axis; no y axis.</p>
		<div class="panel">
			<ChartContainer xLabel="level #2">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<RuleMarkX table="levels" x="level" />
			</ChartContainer>
		</div>

		<h3>3. No marks</h3>
		<p class="expect">The border only: no axes, no grid.</p>
		<div class="panel">
			<ChartContainer>
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
			</ChartContainer>
		</div>

		<h3>4. No marks, xDomain [0, 100]</h3>
		<p class="expect">
			The border, an x axis from 0 to 100 and its vertical grid lines; no y axis.
		</p>
		<div class="panel">
			<ChartContainer xDomain={[0, 100]}>
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
			</ChartContainer>
		</div>

		<h3>5. A rule on y, then dots mounted on x</h3>
		<p class="expect">
			Before: as 1. After "Show dots": dots over x from 1000 to 2000 (never 0 to 1), an x axis with
			those ticks, the rules still at 20, 50 and 80. "Hide dots": the dots go, the x axis stays on
			1000 to 2000 (a chart keeps a scale its marks leave). Show again: the same.
		</p>
		<button onclick={() => (showDots = !showDots)}>{showDots ? 'Hide dots' : 'Show dots'}</button>
		<div class="panel">
			<ChartContainer xLabel="px #5" yLabel="level #5">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<RuleMarkY table="levels" y="level" />
				{#if showDots}
					<DotsMark table="points" x="px" y="py" />
				{/if}
			</ChartContainer>
		</div>

		<h3>6. A rule on y, xDomain [0, 10]</h3>
		<p class="expect">As 1, with an x axis from 0 to 10 and vertical grid lines.</p>
		<div class="panel">
			<ChartContainer xDomain={[0, 10]} yLabel="level #6">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<RuleMarkY table="levels" y="level" />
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
		height: 220px;
	}
	.expect {
		color: #555;
	}
	.status {
		padding: 16px;
	}
</style>
