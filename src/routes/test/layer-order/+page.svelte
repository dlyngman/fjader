<script>
	/**
	 * Layers of different kinds in one chart, in the order they are declared:
	 * an area, dots, a line and bars, each over the last (and two of one kind
	 * around another). What is above what
	 * must be what the markup says, whatever each layer is drawn with (dots
	 * without multisampling, lines, areas and bars with it).
	 *
	 * Dots are opaque here, so what covers what is plain to see.
	 *
	 *   ?capture=1   adds "Save captures": a readback of every case's canvas at
	 *                rest, saved as captures-layerorder.json for
	 *                scripts/measure/captures.py.
	 */
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		DotsMark,
		LineMark,
		AreaMarkY,
		BarMarkY
	} from '$lib/components';
	import { Grid } from '$lib/components/guides';
	import { captureCases, saveCaptures } from '../capture-net.js';

	const { queryEngine, gpuCoordinator } = initFjader();
	const CAPTURE = page.url.searchParams.get('capture') === '1';
	// Before any chart mounts: a canvas reads it when it configures its context.
	if (CAPTURE) gpuCoordinator.readbackEnabled = true;

	let isLoaded = $state(false);
	let loadError = $state(null);
	let running = $state(false);
	let done = $state(null);
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

	const BLUE = '#4e79a7';
	const GREEN = '#59a14f';
	const ORANGE = '#f28e2b';
	const RED = '#e15759';

	async function capture() {
		running = true;
		try {
			const out = [];
			await sleep(1500);
			await captureCases(gpuCoordinator, 'load', [...document.querySelectorAll('.case')], out);
			done = saveCaptures('layer-order', 'captures-layerorder.json', out);
		} finally {
			running = false;
		}
	}

	onMount(async () => {
		try {
			// A curve with a band around it, and points scattered across the
			// same range: dense enough to overlap the curve everywhere.
			await queryEngine.exec([
				`CREATE TABLE lo_curve AS SELECT i::DOUBLE AS x, 50 + 30 * sin(i / 9.0) AS mid, ` +
					`50 + 30 * sin(i / 9.0) - 14 AS low, 50 + 30 * sin(i / 9.0) + 14 AS high ` +
					`FROM range(100) r(i)`,
				`CREATE TABLE lo_points AS SELECT (hash(i) % 10000) / 100.0 AS x, ` +
					`(hash(i + 7919) % 10000) / 100.0 AS y FROM range(900) r(i)`,
				`CREATE TABLE lo_points2 AS SELECT (hash(i + 31) % 10000) / 100.0 AS x, ` +
					`(hash(i + 104729) % 10000) / 100.0 AS y FROM range(500) r(i)`,
				`CREATE TABLE lo_bars AS SELECT * FROM (VALUES ('a', 30), ('b', 70), ('c', 45), ` +
					`('d', 90), ('e', 60)) v(cat, v)`,
				`CREATE TABLE lo_bar_points AS SELECT ['a', 'b', 'c', 'd', 'e'][1 + i % 5] AS cat, ` +
					`(hash(i) % 10000) / 100.0 AS y FROM range(60) r(i)`
			]);
			isLoaded = true;
		} catch (error) {
			loadError = error.message;
		}
	});
</script>

{#snippet area()}
	<AreaMarkY table="lo_curve" x="x" y1="low" y2="high" fill={ORANGE} fillOpacity={0.75} />
{/snippet}
{#snippet line()}
	<LineMark table="lo_curve" x="x" y="mid" stroke={RED} strokeWidth={5} lod={false} />
{/snippet}
{#snippet dots(table = 'lo_points', fill = BLUE)}
	<DotsMark {table} x="x" y="y" r={5} opacity={1} {fill} tooltip={false} />
{/snippet}
{#snippet guides()}
	<Frame />
	<AxisLeft />
	<AxisBottom />
	<Grid />
{/snippet}

<div class="container">
	<h1>Layers in the order declared</h1>
	<p>
		Each case names its layers from the bottom up. Dots are opaque: a dot over a line hides it, a
		line over a dot crosses it.
		{#if CAPTURE}
			<button onclick={capture} disabled={running || !isLoaded}>Save captures</button>
		{/if}
		{#if running}<strong>Running: don't move the mouse.</strong>{/if}
		{#if done}<strong>Done: saved {done} to Downloads.</strong>{/if}
	</p>
	{#if loadError}
		<p>Error loading data: {loadError}</p>
	{:else if isLoaded}
		<div class="grid">
			<div class="case">
				<h3>1. An area, dots, a line</h3>
				<p class="desc">The band under the blue dots, the red line over both.</p>
				<div class="panel">
					<ChartContainer xLabel="x" yLabel="y">
						{@render guides()}
						{@render area()}
						{@render dots()}
						{@render line()}
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>2. Dots, a line</h3>
				<p class="desc">The red line crosses every dot it meets.</p>
				<div class="panel">
					<ChartContainer xLabel="x" yLabel="y">
						{@render guides()}
						{@render dots()}
						{@render line()}
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>3. A line, dots</h3>
				<p class="desc">The dots hide the red line where they sit on it.</p>
				<div class="panel">
					<ChartContainer xLabel="x" yLabel="y">
						{@render guides()}
						{@render line()}
						{@render dots()}
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>4. Blue dots, an area, green dots</h3>
				<p class="desc">The band covers the blue dots and lies under the green ones.</p>
				<div class="panel">
					<ChartContainer xLabel="x" yLabel="y">
						{@render guides()}
						{@render dots()}
						{@render area()}
						{@render dots('lo_points2', GREEN)}
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>5. Dots, an area, dots, a line</h3>
				<p class="desc">As case 4, with the red line over everything.</p>
				<div class="panel">
					<ChartContainer xLabel="x" yLabel="y">
						{@render guides()}
						{@render dots()}
						{@render area()}
						{@render dots('lo_points2', GREEN)}
						{@render line()}
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>6. Bars, dots</h3>
				<p class="desc">The dots over the bars.</p>
				<div class="panel">
					<ChartContainer xLabel="cat" yLabel="v">
						{@render guides()}
						<BarMarkY table="lo_bars" x="cat" y="v" fill={ORANGE} />
						<DotsMark
							table="lo_bar_points"
							x="cat"
							y="y"
							r={5}
							opacity={1}
							fill={BLUE}
							tooltip={false}
						/>
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>7. Dots, bars</h3>
				<p class="desc">The bars over the dots: only the dots above a bar's top show.</p>
				<div class="panel">
					<ChartContainer xLabel="cat" yLabel="v">
						{@render guides()}
						<DotsMark
							table="lo_bar_points"
							x="cat"
							y="y"
							r={5}
							opacity={1}
							fill={BLUE}
							tooltip={false}
						/>
						<BarMarkY table="lo_bars" x="cat" y="v" fill={ORANGE} />
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>9. A line, an area, a line</h3>
				<p class="desc">
					The band covers the thick red line and lies under the thin blue one: two marks of one kind
					are not drawn together.
				</p>
				<div class="panel">
					<ChartContainer xLabel="x" yLabel="y">
						{@render guides()}
						{@render line()}
						{@render area()}
						<LineMark table="lo_curve" x="x" y="mid" stroke={BLUE} strokeWidth={2} lod={false} />
					</ChartContainer>
				</div>
			</div>
			<div class="case">
				<h3>8. A line alone</h3>
				<p class="desc">For its edge: multisampled, as it was.</p>
				<div class="panel">
					<ChartContainer xLabel="x" yLabel="y">
						{@render guides()}
						{@render line()}
					</ChartContainer>
				</div>
			</div>
		</div>
	{:else}
		<p>Loading…</p>
	{/if}
</div>

<style>
	.container {
		max-width: 1300px;
		margin: 0 auto;
		padding: 16px;
		font-family: system-ui, sans-serif;
	}
	.grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(360px, 1fr));
		gap: 24px 16px;
	}
	.panel {
		height: 300px;
	}
	.desc {
		margin: 0 0 6px;
		color: #555;
		font-size: 13px;
	}
	h3 {
		margin: 0 0 2px;
	}
</style>
