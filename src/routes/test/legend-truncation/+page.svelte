<script>
	/**
	 * Legends with long category names (the BLS industries): a label or title too
	 * long for where its legend sits ellipsises, never overflowing the chart, and
	 * hovering it shows the full text. Each case says what should happen.
	 */
	import { loadCSV } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import { ChartContainer, AxisLeft, AxisBottom, DotsMark, Frame } from '$lib/components';
	import { Legend, Grid } from '$lib/components/guides';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);

	const TITLE = 'Industry (Bureau of Labor Statistics, unemployed persons by industry and class)';

	onMount(async () => {
		try {
			await queryEngine.exec([
				loadCSV('bls', `${window.location.origin}/data/bls-industry-unemployment.csv`).toString()
			]);
			isLoaded = true;
		} catch (error) {
			console.error('Initialization error:', error);
			loadError = error.message;
		}
	});
</script>

{#snippet chart(legendProps, style = '')}
	<div class="panel" {style}>
		<ChartContainer xLabel="date" yLabel="unemployed">
			<Frame />
			<AxisLeft />
			<AxisBottom />
			<Grid />
			<DotsMark table="bls" x="date" y="unemployed" fill="industry" r={2} opacity={0.6} />
			<Legend {...legendProps} />
		</ChartContainer>
	</div>
{/snippet}

{#if loadError}
	<p class="status error">Error: {loadError}</p>
{:else if !isLoaded}
	<p class="status">Loading...</p>
{:else}
	<div class="container">
		<h1>Legend truncation</h1>

		<div class="case">
			<h3>1. Top, one row</h3>
			<p class="desc">
				Entries wrap onto further rows; one too long for the chart's width ellipsises. The title
				ellipsises on one line. Hovering either shows the full text.
			</p>
			{@render chart({ position: 'top', title: TITLE })}
		</div>

		<div class="case">
			<h3>2. Top, three columns</h3>
			<p class="desc">
				Three columns that fit the chart: a long label ellipsises inside its column, the grid does
				not overflow to the right.
			</p>
			{@render chart({ position: 'top', columns: 3, title: TITLE })}
		</div>

		<div class="case">
			<h3>3. Right</h3>
			<p class="desc">
				Held between the plot and the chart's right edge: labels ellipsise there, the plot is as
				wide as without them, nothing runs off the chart.
			</p>
			{@render chart({ position: 'right', title: TITLE })}
		</div>

		<div class="case">
			<h3>4. Top, entries capped by --fjader-legend-max-width: 120px</h3>
			<p class="desc">Every entry at most 120 px wide, long ones ellipsised.</p>
			{@render chart({ position: 'top' }, '--fjader-legend-max-width: 120px')}
		</div>
	</div>
{/if}

<style>
	.container {
		padding: 16px;
		max-width: 900px;
	}
	.case {
		margin-bottom: 32px;
	}
	.desc {
		color: #666;
		font-size: 13px;
	}
	.panel {
		height: 320px;
		width: 640px;
	}
	.status.error {
		color: #b91c1c;
	}
</style>
