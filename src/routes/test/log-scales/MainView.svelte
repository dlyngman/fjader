<script>
	import { count } from '@uwdata/mosaic-sql';
	import {
		ChartContainer,
		BarMarkY,
		Grid,
		Crosshair,
		DotsMark,
		LineMark,
		AreaMarkY,
		AxisBottom,
		AxisLeft,
		MarginLabel,
		IntervalX
	} from '$lib/components';
</script>

<div class="main-view-container">
	<h2>Log and Symlog Scale Test</h2>

	<div class="charts-grid">
		<!-- 1. Original: Log X, Linear Y scatter -->
		<div class="chart-wrapper">
			<h3>Log X, Linear Y (scatter)</h3>
			<p>
				X axis should show powers of 10. Pan/zoom should feel uniform. Drag to brush: the brush
				moves with the pointer and keeps its width; Shift+scroll on it grows it to both sides.
			</p>
			<ChartContainer xLabel="population_1" yLabel="gdp_1">
				<AxisBottom />
				<AxisLeft />
				<MarginLabel />

				<Grid />
				<DotsMark
					table="log_data"
					x="population"
					y="gdp"
					fill="category"
					r={4}
					preferredXScaleType="log"
				/>

				<IntervalX selection="log-scales-1" />
				<Crosshair />
			</ChartContainer>
		</div>

		<!-- 2. Original: Log-Log scatter -->
		<div class="chart-wrapper">
			<h3>Log-Log (both axes log)</h3>
			<p>Both axes should have log ticks. Power-law data should appear linear.</p>
			<ChartContainer xScale={false} yScale={false} xLabel="population_2" yLabel="gdp_2">
				<AxisBottom />
				<AxisLeft />
				<MarginLabel />

				<Grid />
				<DotsMark
					table="log_data"
					x="population"
					y="gdp"
					fill="category"
					r={4}
					preferredXScaleType="log"
					preferredYScaleType="log"
				/>

				<Crosshair />
			</ChartContainer>
		</div>

		<!-- 3. Original: Symlog X (crosses zero) -->
		<div class="chart-wrapper">
			<h3>Symlog X (data crosses zero)</h3>
			<p>
				Handles negative, zero, and positive values. Linear near zero, log far from zero. Drag to
				brush, as on the first chart.
			</p>
			<ChartContainer yScale={false} xLabel="profit_3" yLabel="gdp_3">
				<AxisBottom />
				<AxisLeft />
				<MarginLabel />

				<Grid />
				<DotsMark
					table="log_data"
					x="profit"
					y="gdp"
					fill="category"
					r={4}
					preferredXScaleType="symlog"
				/>

				<IntervalX selection="log-scales-3" />
				<Crosshair />
			</ChartContainer>
		</div>

		<!-- 4. NEW: LineMark with log Y axis -->
		<div class="chart-wrapper">
			<h3>LineMark with Log Y</h3>
			<p>
				Line chart with exponential data on a log Y axis. Should appear roughly linear with noise.
			</p>
			<ChartContainer xLabel="id_4" yLabel="value_4">
				<AxisBottom />
				<AxisLeft />
				<MarginLabel />

				<Grid />
				<LineMark table="log_data" x="id" y="value" stroke="category" preferredYScaleType="log" />

				<Crosshair />
			</ChartContainer>
		</div>

		<!-- 5. NEW: AreaMarkY with log Y axis -->
		<div class="chart-wrapper">
			<h3>AreaMarkY with Log Y</h3>
			<p>Area chart with exponential data. Explicit y1=1 baseline (log-safe). No stack.</p>
			<ChartContainer xScale={false} xLabel="id_5" yLabel="value_5">
				<AxisBottom />
				<AxisLeft />
				<MarginLabel />

				<Grid />
				<AreaMarkY table="log_data" x="id" y2="value" y1={1} preferredYScaleType="log" />

				<Crosshair />
			</ChartContainer>
		</div>

		<!-- 6. NEW: Mixed log X + symlog Y -->
		<div class="chart-wrapper">
			<h3>Mixed: Log X + Symlog Y</h3>
			<p>Tests different nonlinear scale types on each axis simultaneously.</p>
			<ChartContainer xScale={false} yScale={false} xLabel="population_6" yLabel="profit_6">
				<AxisBottom />
				<AxisLeft />
				<MarginLabel />

				<Grid />
				<DotsMark
					table="log_data"
					x="population"
					y="profit"
					fill="category"
					r={4}
					preferredXScaleType="log"
					preferredYScaleType="symlog"
				/>

				<Crosshair />
			</ChartContainer>
		</div>

		<!-- 7. NEW: Symlog with large magnitude data -->
		<div class="chart-wrapper">
			<h3>Symlog X (large magnitude, -100K to +100K)</h3>
			<p>Symlog with wider data range. Verify uniform pan/zoom and correct tick formatting.</p>
			<ChartContainer yScale={false} xLabel="revenue_7" yLabel="gdp_7">
				<AxisBottom />
				<AxisLeft />
				<MarginLabel />

				<Grid />
				<DotsMark
					table="log_data"
					x="revenue"
					y="gdp"
					fill="category"
					r={4}
					preferredXScaleType="symlog"
				/>

				<Crosshair />
			</ChartContainer>
		</div>

		<!-- 8. NEW: Near-zero boundary data with log scale -->
		<div class="chart-wrapper">
			<h3>Log scale near clamp boundary</h3>
			<p>Data from 1e-12 to 1e-8. Tests behavior near LOG_MIN_CLAMP (1e-10).</p>
			<ChartContainer yScale={false} xLabel="tiny_8" yLabel="gdp_8">
				<AxisBottom />
				<AxisLeft />
				<MarginLabel />

				<Grid />
				<DotsMark
					table="log_data"
					x="tiny"
					y="gdp"
					fill="category"
					r={4}
					preferredXScaleType="log"
				/>

				<Crosshair />
			</ChartContainer>
		</div>

		<!-- 9. A brush on a log axis, read by an aggregated mark -->
		<div class="chart-wrapper">
			<h3>Brush on a log axis, counted (200k rows, uniform along the axis)</h3>
			<p>
				Drag to brush about a decade, then slide the brush along the axis: the bars below hold
				still, at a fifth of the rows. Change the axis's type in the palette (right click) and brush
				again.
			</p>
			<ChartContainer xLabel="size_9" yLabel="noise_9">
				<AxisBottom />
				<AxisLeft />
				<Grid />
				<DotsMark
					table="log_many"
					x="size"
					y="noise"
					r={1}
					opacity={0.2}
					preferredXScaleType="log"
				/>
				<IntervalX selection="log-scales-9" />
			</ChartContainer>
		</div>
		<div class="chart-wrapper">
			<h3>Rows in the brush above</h3>
			<ChartContainer yLabel="count_9">
				<AxisBottom />
				<AxisLeft />
				<Grid />
				<BarMarkY table="log_many" x="category" y={count()} selection="log-scales-9" />
			</ChartContainer>
		</div>
	</div>
</div>

<style>
	.main-view-container {
		max-width: 1200px;
		margin: 0 auto;
	}

	.charts-grid {
		display: flex;
		flex-direction: column;
		gap: 32px;
	}

	.chart-wrapper {
		height: 350px;
	}

	.chart-wrapper h3 {
		margin: 0 0 4px 0;
		font-size: 14px;
	}

	.chart-wrapper p {
		margin: 0 0 8px 0;
		font-size: 12px;
		color: #666;
	}

	h2 {
		margin: 0 0 20px 0;
	}
</style>
