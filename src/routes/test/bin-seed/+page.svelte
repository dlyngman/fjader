<script>
	/**
	 * A binned column switched under an x scale that survives the switch: the
	 * first bins of the new column must be planned for ITS range, not for the
	 * view the old column was zoomed to (Bins.seedInitialView reads the scale's
	 * view at setup). A scale survives a column switch when it is the chart's
	 * own (`xScale={false}`, a pinned `xDomain`) or a named group's; a default
	 * chart moves to the new column's scale, and is the control here.
	 *
	 * Zoom into a narrow range of bill_length (say 40–45) in every chart, then
	 * switch the column. Each chart should show body_mass across its whole
	 * range at once: no empty plot, no single bar, no flash of other bins.
	 *
	 * Save log writes binseed.json to ~/Downloads: every statement (each chart
	 * reads its own view of the table, so `table` names the chart), when the
	 * column was switched, and each chart's rebins since its last switch.
	 */
	import { count, loadParquet } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import { ChartContainer, RectYMark, Grid, AxisLeft, AxisBottom } from '$lib/components';
	import { bin } from '$lib/sql/bin';
	import { attachQueryLog } from '$lib/query-engine/debug/query-log';

	const { queryEngine } = initFjader();
	const qlog = attachQueryLog(queryEngine);

	/** One view of the table per chart: a chart's statements are told by their table. */
	const CASES = ['p_default', 'p_own', 'p_group', 'p_pin'];

	let isLoaded = $state(false);
	let loadError = $state(null);
	let col = $state('bill_length');

	/** A pin wide enough for either column's range. */
	const PINS = { bill_length: [30, 62], body_mass: [2500, 6500] };

	/** When the column was switched, and to what. Plain: written by the select, read by save. */
	const switches = [];
	/** Each chart's param surface, as its mark hands it over (a new one per lifecycle). */
	const surfaces = {};

	onMount(async () => {
		try {
			await queryEngine.exec(
				loadParquet('penguins', `${window.location.origin}/data/penguins.parquet`).toString()
			);
			for (const name of CASES) {
				await queryEngine.exec(`CREATE OR REPLACE VIEW ${name} AS SELECT * FROM penguins`);
			}
			isLoaded = true;
		} catch (error) {
			console.error('Initialization error:', error);
			loadError = error.message;
		}
	});

	function save() {
		const charts = {};
		for (const name of CASES) {
			const bins = surfaces[name]?.getDiagnostics?.().bins ?? null;
			charts[name] = bins && {
				binStep: bins.binStep,
				numVisibleBins: bins.numVisibleBins,
				history: bins.history
			};
		}
		qlog.download('binseed.json', { savedAt: performance.now(), col, switches, charts });
	}
</script>

{#snippet histogram(name)}
	<AxisLeft />
	<AxisBottom />
	<Grid />
	<RectYMark
		table={name}
		x={bin(col, { steps: 30 })}
		y={count()}
		fill="steelblue"
		onMarkLOD={(surface) => (surfaces[name] = surface)}
	/>
{/snippet}

{#if loadError}
	<p class="status">Error: {loadError}</p>
{:else if !isLoaded}
	<p class="status">Loading...</p>
{:else}
	<div class="container">
		<h1>Bin seeding on a column switch</h1>
		<p class="desc">
			Zoom every chart into a narrow range of bill_length (about 40–45), then switch the column.
			Each chart should show the new column across its whole range at once. Then Save log.
		</p>
		<label>
			Binned column
			<select bind:value={col} onchange={() => switches.push({ t: performance.now(), col })}>
				<option>bill_length</option>
				<option>body_mass</option>
			</select>
		</label>
		<button onclick={save}>Save log</button>

		<div class="grid">
			<div class="case">
				<h3>1. Default (control)</h3>
				<p class="desc">Keyed by table and column: the switch moves to another scale.</p>
				<div class="chart">
					<ChartContainer yLabel="Count">{@render histogram('p_default')}</ChartContainer>
				</div>
			</div>

			<div class="case">
				<h3>2. xScale=&#123;false&#125;</h3>
				<p class="desc">The chart's own scale: the same instance after the switch.</p>
				<div class="chart">
					<ChartContainer xScale={false} yLabel="Count">{@render histogram('p_own')}</ChartContainer
					>
				</div>
			</div>

			<div class="case">
				<h3>3. xScale="binseed"</h3>
				<p class="desc">A named group: the same instance after the switch.</p>
				<div class="chart">
					<ChartContainer xScale="binseed" yLabel="Count">
						{@render histogram('p_group')}
					</ChartContainer>
				</div>
			</div>

			<div class="case">
				<h3>4. Pinned xDomain</h3>
				<p class="desc">
					The chart's own scale, pinned to a range around the column: bins for that range.
				</p>
				<div class="chart">
					<ChartContainer xDomain={PINS[col]} yLabel="Count">
						{@render histogram('p_pin')}
					</ChartContainer>
				</div>
			</div>
		</div>
	</div>
{/if}

<style>
	.container {
		padding: 16px;
		max-width: 1100px;
	}
	.grid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 24px;
		margin-top: 16px;
	}
	.chart {
		height: 280px;
	}
	.desc {
		color: #666;
		margin: 4px 0 8px;
	}
	.status {
		padding: 2rem;
	}
	button {
		margin-left: 12px;
	}
</style>
