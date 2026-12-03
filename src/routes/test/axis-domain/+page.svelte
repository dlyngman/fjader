<script>
	/**
	 * xDomain / yDomain: a fixed range on a continuous axis. Each case says what
	 * should happen.
	 */
	import { loadParquet, loadCSV } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import { ChartContainer, AxisLeft, AxisBottom, DotsMark, Frame } from '$lib/components';
	import { Grid } from '$lib/components/guides';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);

	// Case 4: switched by the buttons.
	const SWITCHED = {
		'[0, 100]': [0, 100],
		'[30, 60]': [30, 60],
		'[40, null]': [40, null],
		unset: null
	};
	let switched = $state('[0, 100]');

	onMount(async () => {
		try {
			await queryEngine.exec([
				loadParquet('penguins', `${window.location.origin}/data/penguins.parquet`).toString(),
				loadCSV('bls', `${window.location.origin}/data/bls-industry-unemployment.csv`).toString()
			]);
			isLoaded = true;
		} catch (error) {
			console.error('Initialization error:', error);
			loadError = error.message;
		}
	});
</script>

{#snippet dots(props = {})}
	<ChartContainer xLabel="bill length" yLabel="bill depth" {...props}>
		<Frame />
		<AxisLeft />
		<AxisBottom />
		<Grid />
		<DotsMark table="penguins" x="bill_length" y="bill_depth" fill="species" r={3} />
	</ChartContainer>
{/snippet}

{#if loadError}
	<p class="status error">Error: {loadError}</p>
{:else if !isLoaded}
	<p class="status">Loading...</p>
{:else}
	<div class="container">
		<h1>Axis domain</h1>

		<div class="case">
			<h3>1. Both axes pinned: xDomain [30, 60], yDomain [0, 30]</h3>
			<p class="desc">
				Exactly 30 to 60 and 0 to 30, not rounded. Zoom or pan, then double-click: back to exactly
				these ranges.
			</p>
			<div class="panel">
				{@render dots({ xDomain: [30, 60], yDomain: [0, 30], xScale: false, yScale: false })}
			</div>
		</div>

		<div class="case">
			<h3>2. One end pinned: yDomain [0, null]</h3>
			<p class="desc">
				y starts at exactly 0; its top is the data's, rounded as an unpinned axis rounds it.
			</p>
			<div class="panel">{@render dots({ yDomain: [0, null], xScale: false })}</div>
		</div>

		<div class="case">
			<h3>3. A shared label, one chart pinned</h3>
			<p class="desc">
				Both charts say "bill length" and "bill depth". The left one is pinned to [0, 100] × [0,
				40]; the right one is not and keeps the data's range. Zooming the right one does not move
				the left one.
			</p>
			<div class="pair">
				<div class="panel half">{@render dots({ xDomain: [0, 100], yDomain: [0, 40] })}</div>
				<div class="panel half">{@render dots()}</div>
			</div>
		</div>

		<div class="case">
			<h3>4. Changed while drawn</h3>
			<p class="desc">
				Each button springs the x axis to its range; "unset" returns it to the data's.
			</p>
			<p>
				{#each Object.keys(SWITCHED) as key (key)}
					<button class:active={switched === key} onclick={() => (switched = key)}>{key}</button>
				{/each}
			</p>
			<div class="panel">
				{@render dots({ xDomain: SWITCHED[switched], xScale: false, yScale: false })}
			</div>
		</div>

		<div class="case">
			<h3>5. Time axis: xDomain ['2003-01-01', '2008-01-01'], yDomain [0, null]</h3>
			<p class="desc">
				x runs exactly from 2003 to 2008 (the data spans 2000 to 2010); y starts at 0.
			</p>
			<div class="panel">
				<ChartContainer
					xLabel="date"
					yLabel="unemployed"
					xDomain={['2003-01-01', '2008-01-01']}
					yDomain={[0, null]}
					xScale={false}
					yScale={false}
				>
					<Frame />
					<AxisLeft />
					<AxisBottom />
					<Grid />
					<DotsMark table="bls" x="date" y="unemployed" fill="industry" r={2} />
				</ChartContainer>
			</div>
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
		height: 300px;
		width: 640px;
	}
	.pair {
		display: flex;
		gap: 16px;
	}
	.panel.half {
		width: 400px;
	}
	button.active {
		font-weight: 700;
	}
	.status.error {
		color: #b91c1c;
	}
</style>
