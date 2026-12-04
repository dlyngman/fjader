<script>
	/**
	 * The theme's null and Other colours (FjaderTheme.nullColor, otherColor),
	 * set to a red and a teal that stand out from the palette. In both charts
	 * the bars, the legend's swatches and the tooltips' swatches must agree.
	 */
	import { count } from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';
	import { initFjader, topN } from '$lib';
	import { ChartContainer, Frame, AxisLeft, AxisBottom, BarMarkY, Legend } from '$lib/components';
	import { Grid } from '$lib/components/guides';

	const NULL_COLOR = '#e63946';
	const OTHER_COLOR = '#2a9d8f';

	const { queryEngine } = initFjader({
		theme: { nullColor: NULL_COLOR, otherColor: OTHER_COLOR }
	});
	let isLoaded = $state(false);
	let loadError = $state(null);

	onMount(() => {
		(async () => {
			try {
				// Eight categories a to h, 40 rows each, and 80 NULLs: the most of any.
				await queryEngine.exec(`
					CREATE TABLE cats AS
					SELECT CASE WHEN i % 5 = 0 THEN NULL ELSE chr(CAST(97 + i % 8 AS INTEGER)) END AS cat
					FROM range(400) r(i)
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
		<h1>The theme's null and Other colours</h1>
		<p class="lede">
			Null colour <span class="chip" style:background={NULL_COLOR}></span>
			{NULL_COLOR}, Other colour <span class="chip" style:background={OTHER_COLOR}></span>
			{OTHER_COLOR}. Hover the bars: each tooltip swatch matches its bar.
		</p>

		<h3>1. Top 4 with Other</h3>
		<p class="expect">
			NULL (the most rows) is a top category and draws red; the Other bar teal; the three named
			categories in palette colours. The legend's NULL and Other swatches the same.
		</p>
		<div class="panel">
			<ChartContainer xLabel="cat" yLabel="rows">
				<Legend color="cat" />
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<BarMarkY
					table="cats"
					x="cat"
					y={count()}
					fill="cat"
					transforms={[topN(4, { includeOthers: true })]}
				/>
			</ChartContainer>
		</div>

		<h3>2. A pinned colour domain: a and b</h3>
		<p class="expect">
			a and b in their pinned colours; c to h, which the pin leaves out, teal (the Other colour);
			NULL red.
		</p>
		<div class="panel">
			<ChartContainer xLabel="cat" yLabel="rows">
				<Legend color="cat" />
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<Grid />
				<BarMarkY
					table="cats"
					x="cat"
					y={count()}
					fill={{ field: 'cat', domain: ['a', 'b'], range: ['#264653', '#e9c46a'] }}
				/>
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
		height: 300px;
	}
	.lede,
	.expect {
		color: #555;
	}
	.chip {
		display: inline-block;
		width: 10px;
		height: 10px;
		vertical-align: middle;
	}
	.status {
		padding: 16px;
	}
</style>
