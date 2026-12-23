<script>
	/**
	 * A time axis in two rows: the tick, and under it the period it is in, said once.
	 *
	 * 1. Automatic, from years to fractions of a second: the buttons (each its own
	 *    data, so the axis rounds its ends), or wheel and drag. The period begun
	 *    before the plot is said at its left edge; with stickyPeriod={false} a
	 *    period is said only under the tick it begins at.
	 * 2. The author's two rows, "%b\n%Y": automatic ones zoomed in to days, and
	 *    the hover's date on one line.
	 * 3. One row: a format with no line break, rows={1}, and a bottom margin given
	 *    for one row; with rows={2} there, the title is cut off.
	 * 4. No title: two rows in the margin as it is.
	 * 5. Narrow, at any width: of two periods with no room for both, the later is said.
	 * 6. The column switched to another date, and to a number: the axis fades out
	 *    with its periods.
	 */
	import { onMount } from 'svelte';
	import { initFjader } from '$lib';
	import {
		AxisBottom,
		AxisLeft,
		ChartContainer,
		Crosshair,
		DotsMark,
		Frame,
		MarginLabel
	} from '$lib/components';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);

	const SPANS = {
		'40 years': ['1990-01-01', '2030-01-01'],
		'18 months': ['2023-02-10', '2024-08-10'],
		'4 months': ['2023-11-15', '2024-03-15'],
		'5 weeks': ['2024-02-20', '2024-03-26'],
		'5 days': ['2024-02-27T12:00Z', '2024-03-03T12:00Z'],
		'26 hours': ['2024-03-05T10:00Z', '2024-03-06T12:00Z'],
		'2 hours': ['2024-03-05T22:50Z', '2024-03-06T00:50Z'],
		'20 seconds': ['2024-03-05T23:59:50Z', '2024-03-06T00:00:10Z'],
		'2 seconds': ['2024-03-05T23:59:59Z', '2024-03-06T00:00:01Z']
	};
	let span = $state('18 months');
	let stickyPeriod = $state(true);
	/** Chart 1's data: 500 dates over the span, its two ends among them. */
	const tableOf = (name) => `date_rows_${Object.keys(SPANS).indexOf(name)}`;
	let width = $state(300);
	let column = $state('at');
	const TWO_ROWS = '%b\n%Y';
	const FOUR_MONTHS = SPANS['4 months'];

	onMount(async () => {
		try {
			// A date about every four days, and a dense stretch around March 5, 2024.
			await queryEngine.exec(`
				CREATE TABLE date_rows AS
				SELECT
					TIMESTAMP '1990-01-01' + INTERVAL (i * 87 + hash(i) % 40) HOUR AS at,
					TIMESTAMP '2001-06-01' + INTERVAL (i * 5) HOUR AS seen,
					i * 1.5 AS size,
					(hash(i + 7) % 1000) / 10.0 AS value
				FROM generate_series(0, 3999) AS t(i)
				UNION ALL
				SELECT
					TIMESTAMP '2024-03-05 23:00:00' + INTERVAL (i * 900) MILLISECOND,
					TIMESTAMP '2003-01-01',
					i,
					(hash(i + 11) % 1000) / 10.0
				FROM generate_series(0, 7999) AS t(i)
			`);
			for (const [name, [from, to]] of Object.entries(SPANS)) {
				const [start, end] = [from, to].map((t) => `epoch_ms(${Date.parse(t)})`);
				await queryEngine.exec(`
					CREATE TABLE ${tableOf(name)} AS
					SELECT
						${start} + to_microseconds(((epoch_us(${end}) - epoch_us(${start})) * i // 499)::BIGINT) AS at,
						(hash(i + 7) % 1000) / 10.0 AS value
					FROM generate_series(0, 499) AS t(i)
				`);
			}
			isLoaded = true;
		} catch (error) {
			loadError = error.message;
		}
	});
</script>

{#snippet dots(x = 'at')}
	<DotsMark table="date_rows" {x} y="value" dotRadius={2} opacity={0.5} />
{/snippet}

<div class="container">
	<h2>A time axis in two rows</h2>
	{#if loadError}
		<p>Error: {loadError}</p>
	{:else if isLoaded}
		<h3>1. Automatic</h3>
		<p>
			The axis starts and ends on a tick, for nearly every range. Pan, sticky: the period begun
			before the plot is centred on its left edge until the next one pushes it out. Not sticky: a
			period is only under the tick it begins at, and a view with no such tick says none. Zoom
			across a level: both rows change in one frame. The plot does not change height.
		</p>
		{#each Object.keys(SPANS) as name (name)}
			<button class:on={span === name} onclick={() => (span = name)}>{name}</button>
		{/each}
		<label><input type="checkbox" bind:checked={stickyPeriod} /> sticky</label>
		<div class="panel">
			{#key span}
				<ChartContainer xLabel="at" xScale={false} xZoomLimit={1e10}>
					<Frame /><AxisLeft /><AxisBottom {stickyPeriod} /><Crosshair /><MarginLabel />
					<DotsMark table={tableOf(span)} x="at" y="value" dotRadius={2} opacity={0.5} />
				</ChartContainer>
			{/key}
		</div>

		<h3>2. The author's two rows: "%b\n%Y"</h3>
		<p>Zoom in to days: automatic rows, still two. Hover: the date on one line.</p>
		<div class="panel">
			<ChartContainer xDomain={FOUR_MONTHS} xScale={false}>
				<Frame /><AxisLeft /><AxisBottom tickFormat={TWO_ROWS} /><Crosshair /><MarginLabel />
				{@render dots()}
			</ChartContainer>
		</div>

		<h3>3. One row: "%b %Y"; rows 1; margin.bottom 35; that with rows 2</h3>
		<p>The last one's title is cut off, as asked for.</p>
		<div class="grid">
			{#each [{ tickFormat: '%b %Y' }, { rows: 1 }, {}, { rows: 2 }] as props, i (i)}
				<div class="panel">
					<ChartContainer
						xDomain={FOUR_MONTHS}
						xScale={false}
						margin={i > 1 ? { bottom: 35 } : undefined}
					>
						<Frame /><AxisLeft /><AxisBottom {...props} />
						{@render dots()}
					</ChartContainer>
				</div>
			{/each}
		</div>

		<h3>4. No title</h3>
		<div class="panel">
			<ChartContainer xDomain={FOUR_MONTHS} xScale={false}>
				<Frame /><AxisLeft /><AxisBottom title={false} />
				{@render dots()}
			</ChartContainer>
		</div>

		<h3>5. Narrow</h3>
		<label>width <input type="range" min="160" max="860" bind:value={width} /> {width} px</label>
		<div class="panel" style:width="{width}px">
			<ChartContainer xDomain={SPANS['26 hours']} xScale={false}>
				<Frame /><AxisLeft /><AxisBottom />
				{@render dots()}
			</ChartContainer>
		</div>

		<h3>6. Another column</h3>
		{#each ['at', 'seen', 'size'] as name (name)}
			<label><input type="radio" value={name} bind:group={column} /> {name}</label>
		{/each}
		<div class="panel">
			<ChartContainer xScale={false}>
				<Frame /><AxisLeft /><AxisBottom />
				{@render dots(column)}
			</ChartContainer>
		</div>
	{/if}
</div>

<style>
	.container {
		max-width: 900px;
		margin: 0 auto;
		padding: 16px;
	}
	.panel {
		height: 240px;
	}
	.grid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 8px;
	}
	.on {
		font-weight: 700;
	}
</style>
