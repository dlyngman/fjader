<script>
	/**
	 * A window over a span of time (`RANGE BETWEEN INTERVAL 7 day PRECEDING AND
	 * CURRENT ROW`) on a time axis: ordered by the exact date or timestamp, not
	 * by the f32 seconds the axis is drawn in.
	 *
	 * Charts 1–4 share x: zooming any of them rebins all four. Chart 2 is a ROWS
	 * frame, a count of bins, whose meaning changes with each rebin; charts 3 and
	 * 4 are a calendar week at every bin size. Chart 3 is a line (one edge
	 * channel: the bucket is a second group key), chart 4 bars (x1/x2: the bin
	 * key is the order value). A brush on chart 1 filters 2–4, through their
	 * preagg tables. Charts 5–6: a sparse daily table, unbinned (the window
	 * orders by the earliest date of each row's group).
	 */
	import {
		count,
		currentRow,
		frameRange,
		frameRows,
		interval,
		preceding,
		sum
	} from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';
	import { initFjader } from '$lib';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		MarginLabel,
		LineMark,
		RectYMark
	} from '$lib/components';
	import { Grid } from '$lib/components/guides';
	import { IntervalX } from '$lib/interactors';
	import { bin } from '$lib/sql/bin';
	import { attachQueryLog } from '$lib/query-engine/debug/query-log';

	const { queryEngine } = initFjader();
	// Every statement sent, with each preagg build: Save log writes
	// qlog-time-range-window.json to the downloads folder.
	const qlog = attachQueryLog(queryEngine);
	let isLoaded = $state(false);
	let loadError = $state(null);

	const week = () => frameRange([preceding(interval('day', 7)), currentRow()]);
	const rangeHourly = () => sum('v').partitionby('grp').orderby('ts').frame(week());
	const rowsHourly = sum('v')
		.partitionby('grp')
		.orderby('ts')
		.frame(frameRows([preceding(6), currentRow()]));
	const rangeDaily = sum('v').orderby('day').frame(week());
	const rowsDaily = sum('v')
		.orderby('day')
		.frame(frameRows([preceding(7), currentRow()]));

	onMount(() => {
		(async () => {
			try {
				// One row an hour through 2024, group a v = 1, group b v = 2; no rows
				// on March 10–19 (ten days) or June 1–3 (three days).
				await queryEngine.exec(`
					CREATE TABLE hourly AS
					SELECT h.ts, g.grp, g.v
					FROM generate_series(
						TIMESTAMP '2024-01-01', TIMESTAMP '2024-12-31 23:00:00', INTERVAL 1 HOUR
					) h(ts)
					CROSS JOIN (VALUES ('a', 1.0), ('b', 2.0)) g(grp, v)
					WHERE NOT (h.ts >= TIMESTAMP '2024-03-10' AND h.ts < TIMESTAMP '2024-03-20')
					  AND NOT (h.ts >= TIMESTAMP '2024-06-01' AND h.ts < TIMESTAMP '2024-06-04')
				`);
				// One row a day through 2024, v = 1, every third day left out, and
				// no rows on March 10–19.
				await queryEngine.exec(`
					CREATE TABLE daily AS
					SELECT CAST(d AS DATE) AS day, 1.0 AS v
					FROM generate_series(DATE '2024-01-01', DATE '2024-12-31', INTERVAL 1 DAY) t(d)
					WHERE dayofyear(d) % 3 <> 0
					  AND NOT (d >= DATE '2024-03-10' AND d < DATE '2024-03-20')
				`);
				isLoaded = true;
			} catch (error) {
				console.error('Initialization error:', error);
				loadError = error.message;
			}
		})();
	});
</script>

{#if loadError}
	<div class="status">Error: {loadError}</div>
{:else if !isLoaded}
	<div class="status">Generating data...</div>
{:else}
	<div class="container">
		<h1>Time-range windows</h1>
		<button onclick={() => qlog.download('qlog-time-range-window.json')}>Save log</button>
		<p class="lede">
			Zoom any of charts 1–4 on its time axis (in the x margin) past a rebin, out to days and weeks
			and back to hours. Brush chart 1 to filter 2–4. The console should show no Binder Error and no
			preagg warning.
		</p>

		<h3>1. Rows per bin, one an hour a group (gaps: March 10–19, June 1–3). Brush here.</h3>
		<div class="panel">
			<ChartContainer xLabel="ts" yLabel="rows">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<MarginLabel />
				<Grid />
				<RectYMark table="hourly" x={bin('ts')} y={count()} fill="grp" inset={0.5} />
				<IntervalX selection="brush" />
			</ChartContainer>
		</div>

		<h3>2. ROWS 6 preceding: seven bins, whatever their size</h3>
		<p class="expect">
			Its level jumps ×24 from hourly to daily bins, and the March gap barely shows: the rows before
			it are still the seven before.
		</p>
		<div class="panel">
			<ChartContainer xLabel="ts" yLabel="sum, 7 bins">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<MarginLabel />
				<Grid />
				<LineMark
					table="hourly"
					x={bin('ts')}
					y={rowsHourly}
					stroke="grp"
					strokeWidth={1.5}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>3. RANGE 7 days preceding, a line</h3>
		<p class="expect">
			A calendar week at every bin size, both ends included: a = 169 on hourly bins, 192 on daily (8
			buckets); b twice that. The March gap has no buckets, so the line bridges it, then climbs from
			near 0 back to its level over the week after; after June 1–3 it dips by three days' worth (to
			97 for a on hourly bins) and recovers over the following week.
		</p>
		<div class="panel">
			<ChartContainer xLabel="ts" yLabel="sum, 7 days">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<MarginLabel />
				<Grid />
				<LineMark
					table="hourly"
					x={bin('ts')}
					y={rangeHourly()}
					stroke="grp"
					strokeWidth={1.5}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>4. RANGE 7 days preceding, bars (x1/x2)</h3>
		<p class="expect">The same values as chart 3, as bars.</p>
		<div class="panel">
			<ChartContainer xLabel="ts" yLabel="sum, 7 days">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<MarginLabel />
				<Grid />
				<RectYMark
					table="hourly"
					x={bin('ts')}
					y={rangeHourly()}
					fill="grp"
					inset={0.5}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>4b. The line of chart 3, one facet a group</h3>
		<p class="expect">
			Its only aggregate is its window, so its rows are not padded: runs, in two facets. Brushing
			chart 1 or a rebin should make each facet's line travel, as chart 3's does, not jump.
		</p>
		<div class="panel">
			<ChartContainer xLabel="ts" yLabel="sum, 7 days" fx="grp">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<MarginLabel />
				<Grid />
				<LineMark
					table="hourly"
					x={bin('ts')}
					y={rangeHourly()}
					strokeWidth={1.5}
					selection="brush"
				/>
			</ChartContainer>
		</div>

		<h3>5. Unbinned daily (every third day missing): RANGE 7 days preceding</h3>
		<p class="expect">
			The days with a row among the eight ending on each: 5 or 6, never 8. Right after the March gap
			(no rows in it) it climbs 1, 2, 3, 4 over the first days back, as it does in early January.
		</p>
		<div class="panel small">
			<ChartContainer xLabel="day" yLabel="days in week">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<MarginLabel />
				<Grid />
				<LineMark table="daily" x="day" y={rangeDaily} strokeWidth={1.5} />
			</ChartContainer>
		</div>

		<h3>6. The same, ROWS 7 preceding</h3>
		<p class="expect">8 everywhere: eight rows, however many days they span.</p>
		<div class="panel small">
			<ChartContainer xLabel="day" yLabel="rows in window">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<MarginLabel />
				<Grid />
				<LineMark table="daily" x="day" y={rowsDaily} strokeWidth={1.5} />
			</ChartContainer>
		</div>
	</div>
{/if}

<style>
	.container {
		max-width: 1000px;
		margin: 0 auto;
		padding: 16px;
	}
	.panel {
		height: 240px;
	}
	.panel.small {
		height: 180px;
	}
	.lede,
	.expect {
		color: #555;
	}
	.status {
		padding: 16px;
	}
</style>
