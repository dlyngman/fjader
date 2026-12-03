<script>
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import {
		ChartContainer,
		Grid,
		DotsMark,
		BarMarkX,
		RectMark,
		AxisLeft,
		AxisBottom,
		Crosshair,
		MarginLabel
	} from '$lib/components';
	import { IntervalX } from '$lib/interactors';

	// Each task starts and ends on known dates: every bar's ends, and every dot,
	// can be read off the table below the charts.
	const TASKS = [
		['design', '2024-03-01', '2024-03-08'],
		['build', '2024-03-06', '2024-03-27'],
		['review', '2024-03-20', '2024-03-24'],
		['test', '2024-03-25', '2024-04-10'],
		['docs', '2024-04-01', '2024-04-03'],
		['release', '2024-04-12', '2024-04-15']
	];

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);

	onMount(async () => {
		try {
			const rows = TASKS.map(
				([task, started, ended]) => `('${task}', TIMESTAMP '${started}', TIMESTAMP '${ended}')`
			).join(', ');
			await queryEngine.exec(
				`CREATE TABLE tasks AS SELECT * FROM (VALUES ${rows}) AS t(task, started, ended)`
			);
			isLoaded = true;
		} catch (error) {
			console.error('Initialization error:', error);
			loadError = error.message;
		}
	});

	const days = (a, b) => (Date.parse(b) - Date.parse(a)) / 86_400_000;
</script>

<div class="page">
	<h2>Two time columns on one axis</h2>
	<p>
		Each channel on a time axis draws its own column, offset from the axis's shared origin. Before
		the fix every column-name channel read the column the axis was keyed by.
	</p>

	{#if loadError}
		<p class="error">Error: {loadError}</p>
	{:else if !isLoaded}
		<p>Loading…</p>
	{:else}
		<h3>1. A timeline: BarMarkX, x1 = started, x2 = ended, one row per task</h3>
		<p>
			Each bar runs from its task's start to its end, on a time axis of its own (xScale false) that
			reaches the last end, 2024-04-15. Broken: no bars, bars of zero width, or an axis that stops
			at the last start, 2024-04-12.
		</p>
		<div class="chart">
			<ChartContainer xScale={false}>
				<AxisLeft />
				<AxisBottom />
				<Grid axis="x" />
				<BarMarkX table="tasks" x1="started" x2="ended" y="task" fill="task" />
				<Crosshair />
				<MarginLabel />
			</ChartContainer>
		</div>

		<h3>2. Two marks on two columns: dots at started (grey) and ended (orange)</h3>
		<p>
			Each row has two dots, the bar's length apart. Broken: the orange dots sit on the grey ones.
		</p>
		<div class="chart">
			<ChartContainer>
				<AxisLeft />
				<AxisBottom />
				<Grid axis="x" />
				<DotsMark table="tasks" x="started" y="task" fill="grey" r={6} />
				<DotsMark table="tasks" x="ended" y="task" fill="darkorange" r={6} />
				<Crosshair />
				<MarginLabel />
			</ChartContainer>
		</div>

		<h3>3. RectMark with a plain y: a category is a bar's job</h3>
		<p>
			Draws nothing, and the console says: RectMark: y="task" has no extent … use BarMarkX. No hover
			errors.
		</p>
		<div class="chart small">
			<ChartContainer xScale={false}>
				<AxisBottom />
				<RectMark table="tasks" x1="started" x2="ended" y="task" />
			</ChartContainer>
		</div>

		<h3>4. Two charts, one named time axis: xScale="schedule", starts above, ends below</h3>
		<p>
			One axis for both: it spans 2024-03-01 to 2024-04-15 in each, and zoom or pan in one moves the
			other. No "is ignored" warning in the console. Broken: each axis fits its own column.
		</p>
		<div class="chart small">
			<ChartContainer xScale="schedule">
				<AxisBottom />
				<Grid axis="x" />
				<DotsMark table="tasks" x="started" y="task" fill="grey" r={5} />
			</ChartContainer>
		</div>
		<div class="chart small">
			<ChartContainer xScale="schedule">
				<AxisBottom />
				<Grid axis="x" />
				<DotsMark table="tasks" x="ended" y="task" fill="darkorange" r={5} />
			</ChartContainer>
		</div>

		<h3>5. A follower on another date column: brush starts above, ends below follow</h3>
		<p>
			Both charts name the time axis "period" (xScale="period": a label alone links nothing); the
			lower chart follows the brush (useXSelection) on an axis of its own. Its origin is the first
			end (2024-03-08), not the first start (2024-03-01), so a window copied as raw offsets would
			land a week late. Brush 2024-03-20 to 2024-04-05 above: the lower axis shows the same dates.
			Zooming below moves the brush to the same dates.
		</p>
		<div class="chart small">
			<ChartContainer xLabel="period" xScale="period">
				<AxisBottom />
				<Grid axis="x" />
				<DotsMark table="tasks" x="started" y="task" fill="grey" r={5} />
				<IntervalX />
			</ChartContainer>
		</div>
		<div class="chart small">
			<ChartContainer xLabel="period" xScale="period" useXSelection>
				<AxisBottom />
				<Grid axis="x" />
				<DotsMark table="tasks" x="ended" y="task" fill="darkorange" r={5} />
			</ChartContainer>
		</div>

		<table>
			<thead><tr><th>task</th><th>started</th><th>ended</th><th>days</th></tr></thead>
			<tbody>
				{#each TASKS as [task, started, ended] (task)}
					<tr><td>{task}</td><td>{started}</td><td>{ended}</td><td>{days(started, ended)}</td></tr>
				{/each}
			</tbody>
		</table>
	{/if}
</div>

<style>
	.page {
		max-width: 1000px;
		margin: 0 auto;
		padding: 20px;
	}

	.chart {
		height: 280px;
		margin-bottom: 24px;
	}

	.chart.small {
		height: 120px;
	}

	.error {
		color: #c33;
	}

	table {
		border-collapse: collapse;
		font-size: 13px;
	}

	th,
	td {
		padding: 2px 12px;
		text-align: left;
	}
</style>
