<script lang="ts">
	// Undo takes back what the reader changed, never what the app has said since:
	// the app's props have controls here, beside a chart the reader edits by hand.
	import { onMount } from 'svelte';
	import { count, loadParquet } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { bin } from '$lib/sql/bin';
	import { AxisBottom, AxisLeft, ChartContainer, Grid, RectYMark } from '$lib/components';
	import type { ChartConfig } from '$lib/config';
	import ConfigCapture from '../chart-config/ConfigCapture.svelte';

	const { queryEngine } = initFjader();

	const COLUMNS = ['bill_length', 'flipper_length', 'body_mass'];

	let loaded = $state(false);
	let problem = $state<string | null>(null);
	let config = $state.raw<ChartConfig | null>(null);

	let column = $state('bill_length');
	let opacity = $state(0.9);
	let marginLeft = $state(60);

	const x = $derived(bin(column));
	const mark = $derived(
		[...(config?.entries.values() ?? [])].find((entry) => entry.markType === 'recty') ?? null
	);
	const drawnOpacity = $derived(
		mark && config ? config.getParam(mark.id, 'opacity', mark.opacity ?? 1) : null
	);

	onMount(async () => {
		try {
			await queryEngine.exec(
				loadParquet('penguins', `${window.location.origin}/data/penguins.parquet`).toString()
			);
			loaded = true;
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
		}
	});

	function layDots() {
		if (!mark || !config || config.layerOver(mark.id)) return;
		config.layerMark(
			mark.id,
			{ mark: 'dot', table: 'penguins', x: 'bill_length', y: 'bill_depth' },
			{ dim: 0.3 }
		);
	}

	function removeLayer() {
		const layer = mark && config?.layerOver(mark.id);
		if (layer) config?.removeLayer(layer);
	}
</script>

<div class="page">
	<h2>Undo beside an app's own controls</h2>
	<ol>
		<li>
			<b>The column:</b> Shift+scroll over the chart, set the app's column to <i>body_mass</i>, then
			Cmd+Z over the chart. The bins go back and the column stays <i>body_mass</i>. Shift+Cmd+Z: the
			bins again, the column still <i>body_mass</i>.
		</li>
		<li>
			<b>Margin:</b> Shift+scroll, set the app's left margin to 140, Cmd+Z. The margin stays 140.
		</li>
		<li>
			<b>A pick of the reader's:</b> right click, set the fill to <i>species</i>, Shift+scroll, then
			Cmd+Z twice. The first takes back the bins and keeps the fill, the second the fill.
		</li>
		<li>
			<b>A layer:</b> with the column on <i>bill_length</i>, lay the dots over the bars (they dim to
			0.3), set the app's opacity to 0.5, remove the dots. The bars stay at 0.5, not 0.9.
		</li>
	</ol>

	<div class="controls">
		<span>App column:</span>
		{#each COLUMNS as name (name)}
			<button class:on={column === name} onclick={() => (column = name)}>{name}</button>
		{/each}
		<span>App left margin:</span>
		{#each [60, 140] as value (value)}
			<button class:on={marginLeft === value} onclick={() => (marginLeft = value)}>{value}</button>
		{/each}
		<span>App opacity:</span>
		{#each [0.9, 0.5] as value (value)}
			<button class:on={opacity === value} onclick={() => (opacity = value)}>{value}</button>
		{/each}
		<span>Layer:</span>
		<button onclick={layDots}>Lay dots over</button>
		<button onclick={removeLayer}>Remove dots</button>
	</div>

	<p class="said">
		App says: <b>{column}</b>, margin <b>{marginLeft}</b>, opacity <b>{opacity}</b>. Chart has:
		{#if mark}
			<b>{(mark.x as unknown) === x ? column : 'another column than the app'}</b>, margin
			<b>{config?.chartProps?.marginLeft}</b>, opacity <b>{drawnOpacity}</b>.
		{/if}
	</p>

	{#if problem}
		<p>Error: {problem}</p>
	{:else if loaded}
		<div class="chart">
			<ChartContainer margin={{ left: marginLeft }}>
				<Grid />
				<AxisLeft />
				<AxisBottom />
				<RectYMark table="penguins" {x} y={count()} {opacity} />
				<ConfigCapture onConfig={(c) => (config = c)} onMounted={() => {}} />
			</ChartContainer>
		</div>
	{/if}
</div>

<style>
	.page {
		padding: 1rem;
		max-width: 1100px;
	}
	.controls {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
	}
	.on {
		font-weight: 700;
	}
	.chart {
		height: 420px;
	}
</style>
