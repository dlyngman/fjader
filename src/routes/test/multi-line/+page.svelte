<script>
	import * as msql from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		MarginLabel,
		Crosshair,
		LineMark,
		AreaMarkY,
		Legend
	} from '$lib/components';
	import { stackY } from '$lib';
	import { Grid } from '$lib/components/guides';
	import Toggle from '$lib/interactors/Toggle.svelte';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);

	onMount(async () => {
		try {
			await queryEngine.exec(
				msql
					.loadCSV('unemployment', `${window.location.origin}/data/bls-industry-unemployment.csv`)
					.toString()
			);
			// The year and month of each row, for a line per year: a view, no copy.
			// With the industry, which the page's toggles select on.
			await queryEngine.exec(`
				CREATE OR REPLACE VIEW unemployment_months AS
				SELECT year("date") AS year, month("date") AS month, industry, unemployed
				FROM unemployment
			`);
			isLoaded = true;
		} catch (error) {
			console.error('Initialization error:', error);
			loadError = error.message;
		}
	});
</script>

{#if loadError}
	<p class="status error">Error loading data: {loadError}</p>
{:else if !isLoaded}
	<p class="status">Loading...</p>
{:else}
	<div class="container">
		<h1>Multi-line: one line per group</h1>
		<p>BLS unemployment by industry, 2000–2010 (14 industries).</p>

		<div class="charts">
			<div class="chart-wrapper">
				<h3>stroke="industry" (group + color), click a line or the legend</h3>
				<ChartContainer>
					<Legend color="industry" />
					<Frame />
					<AxisLeft />
					<AxisBottom />
					<MarginLabel />
					<Grid />
					<LineMark
						table="unemployment"
						x="date"
						y="unemployed"
						stroke="industry"
						strokeWidth={1.5}
					/>
					<Crosshair />
					<Toggle field="industry" />
				</ChartContainer>
			</div>

			<div class="chart-wrapper">
				<h3>by="industry" (group only, constant color), click a line</h3>
				<p class="note">
					Dims by its by field: a selection here or in the other charts dims the other lines.
				</p>
				<ChartContainer>
					<Frame />
					<AxisLeft />
					<AxisBottom />
					<MarginLabel />
					<Grid />
					<LineMark
						table="unemployment"
						x="date"
						y="unemployed"
						by="industry"
						stroke="#4269d0"
						strokeWidth={1}
						opacity={0.7}
					/>
					<Crosshair />
					<Toggle field="industry" />
				</ChartContainer>
			</div>

			<div class="chart-wrapper">
				<h3>stroke="year" (a number: continuous colour), a line per year</h3>
				<p class="note">
					Eleven lines, 2000 to 2010, coloured on a ramp. The series are the years' ids (0 to 10),
					not the years themselves: a line per year must draw, none merged with the next.
				</p>
				<ChartContainer xLabel="month" yLabel="unemployed, all industries">
					<Frame />
					<AxisLeft />
					<AxisBottom />
					<Grid />
					<LineMark
						table="unemployment_months"
						x="month"
						y={msql.sum('unemployed')}
						stroke="year"
						strokeWidth={1.5}
					/>
					<Crosshair />
				</ChartContainer>
			</div>

			<div class="chart-wrapper">
				<h3>stacked area, by="industry" (constant fill), click a band</h3>
				<p class="note">Each band and its outline dim with the selection.</p>
				<!-- A label of its own gives it its own y scale: the stacked totals would
				     otherwise stretch the line charts' shared "unemployed" domain. -->
				<ChartContainer yScale={false} yLabel="unemployed, stacked">
					<Frame />
					<AxisLeft />
					<AxisBottom />
					<MarginLabel />
					<Grid />
					<AreaMarkY
						table="unemployment"
						x="date"
						y="unemployed"
						by="industry"
						fill="#4269d0"
						fillOpacity={0.6}
						strokeWidth={1}
						transforms={[stackY()]}
					/>
					<Toggle field="industry" />
				</ChartContainer>
			</div>
		</div>
	</div>
{/if}

<style>
	.container {
		padding: 20px;
	}

	.status {
		padding: 2rem;
	}

	.error {
		color: #c00;
	}

	.charts {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(480px, 1fr));
		gap: 24px;
	}

	.chart-wrapper {
		width: 100%;
		height: 460px;
		display: flex;
		flex-direction: column;
	}

	.note {
		margin: 0 0 8px;
		font-size: 12px;
		color: #888;
	}

	h3 {
		margin-bottom: 8px;
		font-size: 14px;
		color: #555;
	}
</style>
