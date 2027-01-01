<script>
	/**
	 * `<Figure>`, `<Row>`, `<Col>`: charts laid out as one, their plots lined up.
	 *
	 *   1. A stack by share: the plots' left and right edges line up, whatever
	 *      margin one of them needs, and come back when it needs less.
	 *   2. A fixed track over a row: the overview lines up with the chart under
	 *      each of its ends. The brush drives the detail.
	 *   3. A grid from a keyed {#each}: reversed, no chart is made again (the
	 *      count beside the buttons), and a chart can go and come.
	 *   4. A legend above one plot of a row, a facet grid in a figure, and rows
	 *      nested in a column.
	 *   5. Dates down a stack of three and values across a row: one x axis under
	 *      the stack, one y axis at the row's start, the pointer's line in all, and
	 *      its value once: above the stack, and at the row's end. Beside them, what each
	 *      chart's own margin label adds.
	 *   6. Three charts coloured by carrier and one by day: carrier's legend once,
	 *      for the figure, day's at its chart. A click on a carrier dims the three
	 *      and filters the other two. Drag the figure's corner until charts have no
	 *      room, and back: the legend stays.
	 */
	import { onMount } from 'svelte';
	import { avg, count } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import {
		AreaMarkY,
		AxisBottom,
		AxisLeft,
		BarMarkX,
		BarMarkY,
		ChartContainer,
		Col,
		Crosshair,
		MarginLabel,
		Figure,
		Frame,
		IntervalX,
		Legend,
		LineMark,
		RectYMark,
		Row
	} from '$lib/components';
	import { bin } from '$lib/sql/bin';
	import Mounted from './Mounted.svelte';

	const { queryEngine } = initFjader();
	let ready = $state(false);
	let error = $state(null);

	let wide = $state(false);
	const HEIGHTS = [null, 600, '40vh'];
	let heightAt = $state(0);
	let narrow = $state(false);

	let panels = $state(['delay', 'distance', 'time', 'carrier', 'day']);
	let mounts = $state(0);

	let axesMode = $state('outer');
	let crosshair = $state(true);
	let ownFormat = $state(false);
	let ownCrosshair = $state(false);
	let labels = $state(true);

	let oneLegend = $state(true);
	let legendAt = $state('top');

	onMount(async () => {
		try {
			await queryEngine.exec(`
				CREATE TABLE fig AS
				SELECT delay, distance, "time",
					TIMESTAMP '2024-01-01' + to_seconds(("time" * 1314000)::BIGINT) AS at,
					['AA', 'DL', 'UA', 'WN', 'B6'][1 + (hash(rid) % 5)::INT] AS carrier,
					['Mon', 'Tue', 'Wed', 'Thu', 'Fri'][1 + (hash(rid, 2) % 5)::INT] AS day
				FROM (SELECT *, row_number() OVER () AS rid
					FROM read_parquet('${location.origin}/data/flights-200k.parquet'))
			`);
			ready = true;
		} catch (e) {
			error = e.message;
		}
	});
</script>

<svelte:head><title>Figure</title></svelte:head>

{#snippet axes()}
	<Frame />
	<AxisLeft ticksNumber={4} />
	<AxisBottom />
{/snippet}

<div class="page" class:narrow>
	<p>
		<button onclick={() => (narrow = !narrow)}>{narrow ? 'Full width' : 'Narrow the page'}</button>
	</p>
	{#if error}
		<p class="error">{error}</p>
	{:else if ready}
		<h2>1. A stack, three to one</h2>
		<p>
			<button onclick={() => (wide = !wide)}>
				{wide ? 'Lower chart: usual margin' : 'Lower chart: margin of 160 px'}
			</button>
			<button onclick={() => (heightAt = (heightAt + 1) % HEIGHTS.length)}>
				Height: {HEIGHTS[heightAt] ?? 'none given'}
			</button>
		</p>
		<Figure
			heights={[3, 1]}
			height={HEIGHTS[heightAt]}
			title="Delay through the day"
			caption="Mean delay over the number of flights."
		>
			<ChartContainer yLabel="mean delay">
				{@render axes()}
				<LineMark table="fig" x={bin('time')} y={avg('delay')} />
			</ChartContainer>
			<ChartContainer yLabel="flights" margin={wide ? { left: 160 } : {}}>
				{@render axes()}
				<RectYMark table="fig" x={bin('time')} y={count()} fill="steelblue" inset={0.5} />
			</ChartContainer>
		</Figure>

		<h2>2. An overview of 80 px over a row, two to one</h2>
		<Figure heights={['80px', '1fr']}>
			<ChartContainer margin={{ top: 5, bottom: 20 }} xLabel="">
				<Frame />
				<AxisBottom />
				<AreaMarkY table="fig" x={bin('time')} y={count()} fillOpacity={0.5} />
				<IntervalX selection="ov" />
			</ChartContainer>
			<Row widths={[2, 1]}>
				<ChartContainer useXSelection="ov" yLabel="mean distance">
					{@render axes()}
					<LineMark table="fig" x={bin('time')} y={avg('distance')} />
				</ChartContainer>
				<ChartContainer xLabel="flights">
					{@render axes()}
					<BarMarkX table="fig" x={count()} y="carrier" fill="seagreen" selection="ov" />
				</ChartContainer>
			</Row>
		</Figure>

		<h2>3. A grid of three columns, from a keyed list</h2>
		<p>
			<button onclick={() => (panels = [...panels].reverse())}>Reverse</button>
			<button
				onclick={() =>
					(panels = panels.includes('time')
						? panels.filter((p) => p !== 'time')
						: [...panels, 'time'])}
			>
				{panels.includes('time') ? 'Take out time' : 'Put time back'}
			</button>
			Charts made so far: {mounts}. Order: {panels.join(', ')}.
		</p>
		<Figure columns={3}>
			{#each panels as field (field)}
				<ChartContainer xLabel={field} yLabel="flights">
					{@render axes()}
					<Mounted onmade={() => mounts++} />
					{#if field === 'carrier' || field === 'day'}
						<BarMarkY table="fig" x={field} y={count()} fill="steelblue" />
					{:else}
						<RectYMark table="fig" x={bin(field)} y={count()} fill="steelblue" inset={0.5} />
					{/if}
				</ChartContainer>
			{/each}
		</Figure>

		<h2>4. A legend, a facet grid, and rows in a column</h2>
		<Figure>
			<Row>
				<ChartContainer yLabel="flights">
					{@render axes()}
					<BarMarkY table="fig" x="day" y={count()} fill="carrier" />
					<Legend position="top" />
				</ChartContainer>
				<Col heights={[1, 2]}>
					<ChartContainer yLabel="flights">
						{@render axes()}
						<BarMarkY table="fig" x="day" y={count()} fill="steelblue" />
					</ChartContainer>
					<ChartContainer yLabel="mean delay">
						{@render axes()}
						<BarMarkY table="fig" x="day" y={avg('delay')} fill="indianred" />
					</ChartContainer>
				</Col>
			</Row>
			<ChartContainer fx="carrier" yLabel="flights">
				{@render axes()}
				<RectYMark table="fig" x={bin('time')} y={count()} fill="steelblue" inset={0.5} />
			</ChartContainer>
		</Figure>

		<h2>5. A stack over dates, and a row on one y scale</h2>
		<p>
			<button onclick={() => (axesMode = axesMode === 'outer' ? 'all' : 'outer')}>
				Axes: {axesMode}
			</button>
			<button onclick={() => (crosshair = !crosshair)}>
				Figure's crosshair and values: {crosshair ? 'on' : 'off'}
			</button>
			<button onclick={() => (ownFormat = !ownFormat)}>
				Middle chart's own date format: {ownFormat ? 'yes' : 'no'}
			</button>
			<button onclick={() => (ownCrosshair = !ownCrosshair)}>
				Top chart's own crosshair: {ownCrosshair ? 'yes' : 'no'}
			</button>
			<button onclick={() => (labels = !labels)}>
				Every chart's own margin label: {labels ? 'yes' : 'no'}
			</button>
		</p>
		<Figure axes={axesMode} {crosshair}>
			<ChartContainer yLabel="mean delay">
				{@render axes()}
				<LineMark table="fig" x={bin('at')} y={avg('delay')} />
				{#if ownCrosshair}<Crosshair />{/if}
				{#if labels}<MarginLabel />{/if}
			</ChartContainer>
			<ChartContainer yLabel="mean distance">
				<Frame />
				<AxisLeft ticksNumber={4} />
				<AxisBottom tickFormat={ownFormat ? '%Y-%m-%d' : null} />
				<LineMark table="fig" x={bin('at')} y={avg('distance')} />
				{#if labels}<MarginLabel />{/if}
			</ChartContainer>
			<ChartContainer yLabel="flights">
				{@render axes()}
				<RectYMark table="fig" x={bin('at')} y={count()} fill="steelblue" inset={0.5} />
				{#if labels}<MarginLabel />{/if}
			</ChartContainer>
			<Row>
				{#each ['time', 'distance', 'day'] as field (field)}
					<ChartContainer xLabel={field} yLabel="mean delay" yScale="figure-delay">
						{@render axes()}
						{#if field === 'day'}
							<BarMarkY table="fig" x="day" y={avg('delay')} fill="indianred" />
						{:else}
							<LineMark table="fig" x={bin(field)} y={avg('delay')} />
						{/if}
						{#if labels}<MarginLabel />{/if}
					</ChartContainer>
				{/each}
			</Row>
		</Figure>

		<h2>6. One legend for a scale several charts colour by</h2>
		<p>
			<button onclick={() => (oneLegend = !oneLegend)}>
				Legend: {oneLegend ? 'one for the figure' : 'each at its chart'}
			</button>
			<button onclick={() => (legendAt = legendAt === 'top' ? 'right' : 'top')}>
				Carrier's legend: {legendAt}
			</button>
			Drag the lower right corner to resize.
		</p>
		<div class="resizable">
			<Figure height="100%" columns={2} legend={oneLegend} title="Flights by carrier">
				<ChartContainer yLabel="flights">
					{@render axes()}
					<BarMarkY table="fig" x="day" y={count()} fill="carrier" />
					{#key legendAt}<Legend position={legendAt} title="Carrier" />{/key}
				</ChartContainer>
				<ChartContainer yLabel="mean delay">
					{@render axes()}
					<LineMark table="fig" x={bin('time')} y={avg('delay')} stroke="carrier" />
				</ChartContainer>
				<ChartContainer yLabel="flights">
					{@render axes()}
					<RectYMark table="fig" x={bin('distance')} y={count()} fill="carrier" inset={0.5} />
					<Legend position={legendAt} />
				</ChartContainer>
				<ChartContainer yLabel="flights">
					{@render axes()}
					<RectYMark table="fig" x={bin('time')} y={count()} fill="day" inset={0.5} />
					<Legend title="Day" />
				</ChartContainer>
				<ChartContainer xLabel="delay" yLabel="flights">
					{@render axes()}
					<RectYMark table="fig" x={bin('delay')} y={count()} fill="steelblue" inset={0.5} />
				</ChartContainer>
			</Figure>
		</div>
	{:else}
		<p>Loading 200k rows…</p>
	{/if}
</div>

<style>
	.page {
		max-width: 1200px;
		margin: 0 auto;
		padding: 16px;
		font-family: system-ui, sans-serif;
	}
	.narrow {
		max-width: 700px;
	}
	.resizable {
		height: 760px;
		overflow: hidden;
		resize: both;
		padding: 4px;
		border: 1px dashed #ccc;
	}
	h2 {
		margin: 24px 0 4px;
		font-size: 15px;
	}
	p {
		margin: 4px 0;
		font-size: 13px;
	}
	.error {
		color: #b00020;
	}
</style>
