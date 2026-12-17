<script>
	/**
	 * Which binned charts hold their value axis. A count() or sum() over bins
	 * that follow the view changes units with every rebin: on any mark its
	 * value axis takes no zoom or pan, holds 0, and fits by default
	 * (distribution-axis.ts, distributionFit). Over fixed bins, and for an
	 * average, y zooms; rects of any aggregate still draw from 0.
	 *
	 * Each panel says what main and this branch do. Wheel and drag over each.
	 */
	import { avg, count, loadParquet, sum } from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';
	import { initFjader } from '$lib';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		RectYMark,
		LineMark,
		DotsMark
	} from '$lib/components';
	import { bin } from '$lib/sql/bin';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);

	onMount(() => {
		(async () => {
			try {
				await queryEngine.exec([
					loadParquet('da_weather', `${location.origin}/data/seattle-weather.parquet`).toString(),
					`CREATE TABLE da_births AS SELECT date_of_birth
						FROM read_csv_auto('${location.origin}/data/olympians.csv')
						WHERE date_of_birth IS NOT NULL`,
					`CREATE TABLE da_flights_banded AS SELECT delay, CASE WHEN distance < 500 THEN 'short' WHEN distance < 1000 THEN 'medium' ELSE 'long' END AS band
						FROM read_parquet('${location.origin}/data/flights-200k.parquet')
						WHERE delay BETWEEN -30 AND 180`,
					`CREATE TABLE da_flights AS SELECT delay, distance, "time"
						FROM read_parquet('${location.origin}/data/flights-200k.parquet')
						WHERE delay BETWEEN -30 AND 180`
				]);
				isLoaded = true;
			} catch (error) {
				console.error('Initialization error:', error);
				loadError = error.message;
			}
		})();
	});
</script>

{#snippet head(n, title, main, branch)}
	<h3>{n}. {title}</h3>
	<p class="expect">main: {main} · this branch: <b>{branch}</b></p>
{/snippet}

{#if loadError}
	<div class="status">Error: {loadError}</div>
{:else if !isLoaded}
	<div class="status">Loading…</div>
{:else}
	<div class="container">
		<h1>Distribution axis: which value axes hold</h1>
		<p class="expect">
			Held: no zoom or pan on y, 0 in its domain, and y fits what is in the x window after each
			rebin. Zoom into x on a held chart: the values shrink with the bins and y follows them.
		</p>

		<h2>By date (olympians' births; Seattle weather), bins that follow the view</h2>
		<div class="grid">
			<div class="panel">
				{@render head(
					1,
					'Olympians born per date bin: a line of count()',
					'y zooms',
					'held; morphs as y fades'
				)}
				<ChartContainer xLabel="date of birth #1" yLabel="olympians #1">
					<Frame /><AxisLeft /><AxisBottom />
					<LineMark table="da_births" x={bin('date_of_birth')} y={count()} />
				</ChartContainer>
			</div>
			<div class="panel">
				{@render head(
					2,
					'Rain per date bin: a line of sum()',
					'y zooms',
					'held; morphs as y fades'
				)}
				<ChartContainer xLabel="date #2" yLabel="precipitation #2">
					<Frame /><AxisLeft /><AxisBottom />
					<LineMark table="da_weather" x={bin('date')} y={sum('precipitation')} />
				</ChartContainer>
			</div>
			<div class="panel">
				{@render head(
					3,
					'Max temperature per date bin: a line of avg()',
					'y zooms, morphs',
					'y zooms, morphs; no fade'
				)}
				<ChartContainer xLabel="date #3" yLabel="temp_max #3">
					<Frame /><AxisLeft /><AxisBottom />
					<LineMark table="da_weather" x={bin('date')} y={avg('temp_max')} />
				</ChartContainer>
			</div>
			<div class="panel">
				{@render head(4, 'Days per date bin: a histogram', 'held, fits', 'held, fits')}
				<ChartContainer xLabel="date #4" yLabel="days #4">
					<Frame /><AxisLeft /><AxisBottom />
					<RectYMark table="da_weather" x={bin('date')} y={count()} inset={0.5} />
				</ChartContainer>
			</div>
		</div>

		<h2>By value (flights), bins that follow the view</h2>
		<div class="grid">
			<div class="panel">
				{@render head(
					5,
					'Flights per distance bin: a line of count()',
					'y zooms',
					'held; morphs as y fades'
				)}
				<ChartContainer xLabel="distance #5" yLabel="flights #5">
					<Frame /><AxisLeft /><AxisBottom />
					<LineMark table="da_flights" x={bin('distance')} y={count()} />
				</ChartContainer>
			</div>
			<div class="panel">
				{@render head(
					6,
					'Total delay per hour bin: a line of a signed sum()',
					'y zooms',
					'held, with 0, fits'
				)}
				<ChartContainer xLabel="time #6" yLabel="sum of delay #6">
					<Frame /><AxisLeft /><AxisBottom />
					<LineMark table="da_flights" x={bin('time')} y={sum('delay')} />
				</ChartContainer>
			</div>
			<div class="panel">
				{@render head(7, 'Flights per distance bin: dots of count()', 'y zooms', 'held, fits')}
				<ChartContainer xLabel="distance #7" yLabel="flights #7">
					<Frame /><AxisLeft /><AxisBottom />
					<DotsMark table="da_flights" x={bin('distance')} y={count()} r={3} />
				</ChartContainer>
			</div>
			<div class="panel">
				{@render head(
					8,
					'Mean delay per distance bin: rects of avg()',
					'held from 0, fits',
					'y zooms, from 0'
				)}
				<ChartContainer xLabel="distance #8" yLabel="mean delay #8">
					<Frame /><AxisLeft /><AxisBottom />
					<RectYMark table="da_flights" x={bin('distance')} y={avg('delay')} inset={0.5} />
				</ChartContainer>
			</div>
		</div>

		<h2>Fixed bins (step: 100 miles): the counts keep their units</h2>
		<div class="grid">
			<div class="panel">
				{@render head(9, 'Flights per 100 miles: a line of count()', 'y zooms', 'y zooms')}
				<ChartContainer xLabel="distance #9" yLabel="flights #9">
					<Frame /><AxisLeft /><AxisBottom />
					<LineMark table="da_flights" x={bin('distance', { step: 100 })} y={count()} />
				</ChartContainer>
			</div>
			<div class="panel">
				{@render head(10, 'Flights per 100 miles: a histogram', 'held, fits', 'y zooms, from 0')}
				<ChartContainer xLabel="distance #10" yLabel="flights #10">
					<Frame /><AxisLeft /><AxisBottom />
					<RectYMark
						table="da_flights"
						x={bin('distance', { step: 100 })}
						y={count()}
						inset={0.5}
					/>
				</ChartContainer>
			</div>
		</div>
		<h2>Layered: two marks on one y</h2>
		<div class="grid">
			<div class="panel">
				{@render head(
					11,
					'A histogram and a count line over the same bins',
					'held; the line drops, then refits',
					'one fade, both ride it'
				)}
				<ChartContainer xLabel="distance #11" yLabel="flights #11">
					<Frame /><AxisLeft /><AxisBottom />
					<RectYMark
						table="da_flights"
						x={bin('distance')}
						y={count()}
						inset={0.5}
						opacity={0.35}
					/>
					<LineMark table="da_flights" x={bin('distance')} y={count()} />
				</ChartContainer>
			</div>
			<div class="panel">
				{@render head(
					12,
					'A count line with a mean line layered on it (other units)',
					'y zooms',
					'held by the count; the mean follows the axis'
				)}
				<ChartContainer xLabel="time #12" yLabel="flights / mean delay #12">
					<Frame /><AxisLeft /><AxisBottom />
					<LineMark table="da_flights" x={bin('time')} y={count()} />
					<LineMark table="da_flights" x={bin('time')} y={avg('delay')} stroke="tomato" />
				</ChartContainer>
			</div>
		</div>
		<h2>A histogram's stat: rate and density</h2>
		<div class="grid">
			<div class="panel">
				{@render head(
					13,
					'Delay as a density histogram (stat="density")',
					'no stat',
					'held, fitted, area 1'
				)}
				<ChartContainer xLabel="delay #13">
					<Frame /><AxisLeft /><AxisBottom />
					<RectYMark table="da_flights" x={bin('delay')} y={count()} stat="density" inset={0.5} />
				</ChartContainer>
			</div>
			<div class="panel">
				{@render head(
					14,
					'The same, fitDomain on: zoom in deep',
					'no stat',
					'fitted, whole extent queried'
				)}
				<ChartContainer xLabel="delay #14">
					<Frame /><AxisLeft /><AxisBottom />
					<RectYMark
						table="da_flights"
						x={bin('delay')}
						y={count()}
						stat="density"
						fitDomain
						inset={0.5}
					/>
				</ChartContainer>
			</div>
			<div class="panel">
				{@render head(
					15,
					'Stacked densities by distance band (common)',
					'no stat',
					'fitted; bands add up to area 1'
				)}
				<ChartContainer xLabel="delay #15">
					<Frame /><AxisLeft /><AxisBottom />
					<RectYMark
						table="da_flights_banded"
						x={bin('delay')}
						y={count()}
						fill="band"
						stat="density"
						inset={0.5}
					/>
				</ChartContainer>
			</div>
			<div class="panel">
				{@render head(
					16,
					'Olympians born per second of date bins (stat="rate")',
					'no stat',
					'held, fitted'
				)}
				<ChartContainer xLabel="date of birth #16">
					<Frame /><AxisLeft /><AxisBottom />
					<RectYMark
						table="da_births"
						x={bin('date_of_birth')}
						y={count()}
						stat="rate"
						inset={0.5}
					/>
				</ChartContainer>
			</div>
		</div>
	</div>
{/if}

<style>
	.container {
		padding: 1rem 2rem 3rem;
	}
	.grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 1.5rem;
	}
	.panel {
		height: 300px;
		display: flex;
		flex-direction: column;
	}
	.panel :global(> :last-child) {
		flex: 1;
		min-height: 0;
	}
	h3 {
		margin: 0;
	}
	.expect {
		margin: 0.25rem 0 0.5rem;
		color: #666;
		font-size: 0.9rem;
	}
	.status {
		padding: 2rem;
	}
</style>
