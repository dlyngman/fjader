<script>
	/**
	 * Charts whose rows or series are more than a GPU buffer holds. All charts
	 * of a page are drawn in one submit, so one that asks for too much stops
	 * every chart: here each is alone with its problem, and chart 1 keeps
	 * drawing.
	 *
	 * 1. An ordinary chart: its bars move on every press of the button.
	 * 2. A line with many series, 5 rows each. Decimating them takes 24 bytes a
	 *    pixel column a series: past about 2,800 series (on a chart 1,000 px wide at
	 *    2x) its rows are drawn as they are, and nothing is said.
	 *    (20,000 is more than a field's 10,000 categories: refused, and only for
	 *    its own table. Back at fewer, its message goes.)
	 * 3. Boxes, a row each. A buffer holds 4,194,240: one more draws nothing,
	 *    and the chart says so, until fewer are chosen. A few seconds to load.
	 */
	import { column } from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';
	import { initFjader } from '$lib';
	import {
		AxisBottom,
		AxisLeft,
		BarMarkY,
		ChartContainer,
		Frame,
		LineMark,
		RectMark
	} from '$lib/components';

	const { queryEngine } = initFjader();
	const SERIES = [100, 2_700, 3_000, 9_000, 20_000];
	const BOXES = [0, 10_000, 4_194_240, 4_194_241];
	let ready = $state(false);
	let turn = $state(0);
	let series = $state(3_000);
	let boxes = $state(0);
	let made = $state(0);

	onMount(async () => {
		for (const t of [0, 1]) {
			await queryEngine.exec(
				`CREATE TABLE dl_bars_${t} AS SELECT 'abcdef'[i + 1] AS name, 2 + (i * ${3 + 4 * t}) % 7 AS value FROM range(6) r(i)`
			);
		}
		for (const n of SERIES) {
			await queryEngine.exec(`CREATE TABLE dl_series_${n} AS
				SELECT s::INT AS s, x::INT AS x, sin(s * 0.01 + x) + s * 4.0 / ${n} AS y
				FROM range(${n}) a(s), range(5) b(x)`);
		}
		ready = true;
	});

	async function choose(n) {
		if (n > 0) {
			await queryEngine.exec(`CREATE TABLE IF NOT EXISTS dl_boxes_${n} AS
				SELECT (i % 2048)::REAL AS x1, (i % 2048 + 0.8)::REAL AS x2,
					(i // 2048)::REAL AS y1, (i // 2048 + 0.8)::REAL AS y2 FROM range(${n}) r(i)`);
		}
		boxes = made = n;
	}
</script>

<h1>Device limits</h1>
{#if ready}
	<h3>1. An ordinary chart</h3>
	<button onclick={() => (turn = 1 - turn)}>Move its bars</button>
	<div class="panel">
		<ChartContainer xLabel="name" yLabel="value">
			<Frame /><AxisLeft /><AxisBottom />
			<BarMarkY table="dl_bars_{turn}" x="name" y="value" />
		</ChartContainer>
	</div>

	<h3>2. A line with many series</h3>
	{#each SERIES as n (n)}
		<label>
			<input type="radio" value={n} bind:group={series} />
			{n.toLocaleString('en-US')} series
		</label>
	{/each}
	<div class="panel">
		<ChartContainer xLabel="x" yLabel="y">
			<Frame /><AxisLeft /><AxisBottom />
			<LineMark table="dl_series_{series}" x="x" y="y" by="s" opacity={0.2} />
		</ChartContainer>
	</div>

	<h3>3. Boxes, a row each</h3>
	{#each BOXES as n (n)}
		<label>
			<input type="radio" name="boxes" checked={boxes === n} onchange={() => choose(n)} />
			{n === 0 ? 'none' : n.toLocaleString('en-US')}
		</label>
	{/each}
	{#if made > 0}
		<div class="panel">
			<ChartContainer xLabel="x" yLabel="y">
				<Frame /><AxisLeft /><AxisBottom />
				<RectMark
					table="dl_boxes_{made}"
					x1={column('x1')}
					x2={column('x2')}
					y1={column('y1')}
					y2={column('y2')}
					tooltip={false}
				/>
			</ChartContainer>
		</div>
	{/if}
{/if}

<style>
	h1,
	h3,
	button,
	label {
		margin-left: 16px;
	}
	.panel {
		width: 1050px;
		height: 300px;
	}
</style>
