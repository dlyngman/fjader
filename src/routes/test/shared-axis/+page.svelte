<script>
	/**
	 * Three charts in one named group on x: one axis, its zoom and pan and the
	 * crosshair shared. What each asks of it (a zoom limit, a pinned range) is
	 * its own: together they give the tightest limit and the widest range, and
	 * one taken off the page takes its own with it, the crosshair too when the
	 * pointer was over it.
	 */
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import {
		ChartContainer,
		Frame,
		Grid,
		AxisLeft,
		AxisBottom,
		Crosshair,
		DotsMark,
		MarginLabel
	} from '$lib/components';

	const { queryEngine } = initFjader();
	let ready = $state(false);
	let charts = $state([
		{ name: 'A', on: true, limit: undefined, range: 0 },
		{ name: 'B', on: true, limit: undefined, range: 0 },
		{ name: 'C', on: true, limit: undefined, range: 0 }
	]);
	const LIMITS = [undefined, 2, 5, 1000];
	const RANGES = [undefined, [0, 50], [20, 80], [-100, null]];
	let removing = $state('');

	onMount(async () => {
		await queryEngine.exec(`
			CREATE TABLE dots AS
			SELECT 10 + random() * 80 AS v, random() AS a, random() AS b, random() AS c FROM range(400)
		`);
		ready = true;
	});

	/** Taken away with the pointer still over it: no pointerleave comes. */
	function removeSoon(chart) {
		removing = chart.name;
		setTimeout(() => {
			chart.on = false;
			removing = '';
		}, 3000);
	}
</script>

<div class="page">
	<h2>One axis, three charts</h2>
	<ol>
		<li>
			Zoom limit 2 on A and 1000 on B: no chart zooms in past 2×. Take A off the page: B and C zoom
			on to 1000×. (Unset is 100×.)
		</li>
		<li>
			Pin A to 0–50 and B to 20–80: the axis is 0–80. Take A off: 20–80. Take B off: the data's,
			0–100.
		</li>
		<li>
			"Remove in 3 s" on B, then hold the pointer still over B's plot: its crosshair in A and C goes
			with it.
		</li>
		<li>
			"Remove in 3 s" on C, then hold the pointer over A: the crosshairs in A and B stay when C
			goes.
		</li>
	</ol>
	{#if ready}
		{#each charts as chart, i (chart.name)}
			<div class="controls">
				<strong>{chart.name}</strong>
				<label><input type="checkbox" bind:checked={chart.on} /> on the page</label>
				<label>
					xZoomLimit
					<select bind:value={chart.limit}>
						{#each LIMITS as limit (String(limit))}<option value={limit}>{limit ?? 'unset'}</option
							>{/each}
					</select>
				</label>
				<label>
					xDomain
					<select bind:value={chart.range}>
						{#each RANGES as range, k (k)}
							<option value={k}
								>{range ? range.map((v) => v ?? 'data').join(' to ') : 'unset'}</option
							>
						{/each}
					</select>
				</label>
				<button onclick={() => removeSoon(chart)} disabled={!chart.on || !!removing}>
					{removing === chart.name ? 'Going…' : 'Remove in 3 s'}
				</button>
			</div>
			{#if chart.on}
				<div class="chart">
					<ChartContainer
						xScale="shared"
						xZoomLimit={chart.limit}
						xDomain={RANGES[chart.range]}
						yLabel="y_{chart.name}"
					>
						<Frame />
						<Grid />
						<AxisLeft />
						<AxisBottom />
						<DotsMark table="dots" x="v" y={'abc'[i]} r={3} />
						<Crosshair />
						<MarginLabel />
					</ChartContainer>
				</div>
			{/if}
		{/each}
	{/if}
</div>

<style>
	.page {
		padding: 20px;
		max-width: 1000px;
	}
	.chart {
		height: 180px;
	}
	.controls {
		display: flex;
		gap: 20px;
		align-items: center;
		margin-top: 12px;
		font-size: 13px;
	}
</style>
