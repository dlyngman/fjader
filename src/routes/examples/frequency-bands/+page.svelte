<script>
	/**
	 * A 100% stacked area of levels: each store's monthly incident count put
	 * into one of four levels (0, 1–4, 5–10, 11+), and the share of stores at
	 * each level per month. The levels are pinned on the fill, in the order
	 * they mean and with a shade each, light to dark: the bands stack in that
	 * order, first at the base, and the legend lists them the same way.
	 * Unpinned, the levels take their sorted order as text, where `11+` comes
	 * before `1–4`. The data is generated: 1 500 stores over 36 months.
	 */
	import { count } from '@uwdata/mosaic-sql';
	import { initFjader, stackY } from '$lib';
	import { bin } from '$lib/sql/bin';
	import { onMount } from 'svelte';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		AreaMarkY,
		BarMarkY,
		Legend
	} from '$lib/components';
	import { Grid } from '$lib/components/guides';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);

	/** The levels in the order they mean, and a shade each, light to dark. */
	const LEVELS = ['0', '1–4', '5–10', '11+'];
	const SHADES = ['#deebf7', '#9ecae1', '#4292c6', '#08519c'];

	/** Pinned (the levels' order) or not (their sorted order as text). */
	let pinned = $state(true);
	const fill = $derived(
		pinned ? { field: 'level', domain: LEVELS, range: SHADES } : { field: 'level', scheme: 'blues' }
	);

	/** Built once: a new array or bin would rebuild the marks. */
	const EXPAND = [stackY({ offset: 'expand' })];
	/** A month a bin: an area over time counts per time bucket. */
	const MONTHS = bin('month', { interval: 'month' });

	onMount(async () => {
		try {
			// Each store has a risk of its own (most low, a few high); its monthly
			// count follows the risk, the season and a slow decline, and is
			// bucketed into a level. Deterministic: the same table every load.
			await queryEngine.exec(`
				CREATE TABLE store_months AS
				WITH stores AS (
					SELECT s AS store,
						0.15 + 14 * pow((hash(s, 'risk') % 1000000) / 1000000.0, 3) AS risk
					FROM range(1500) t(s)
				),
				months AS (
					SELECT m, (DATE '2022-01-01' + to_months(m::INT)) AS month FROM range(36) t(m)
				),
				counts AS (
					SELECT st.store, mo.month, mo.m,
						floor(
							st.risk * (1 + 0.45 * sin(2 * pi() * (mo.m + 3) / 12) - 0.012 * mo.m)
							* 2 * ((hash(st.store, mo.m, 'n') % 1000000) / 1000000.0)
						)::INT AS incidents
					FROM stores st CROSS JOIN months mo
				)
				SELECT month, store, incidents,
					CASE
						WHEN incidents = 0 THEN '0'
						WHEN incidents <= 4 THEN '1–4'
						WHEN incidents <= 10 THEN '5–10'
						ELSE '11+'
					END AS level,
					year(month)::VARCHAR || ' Q' || quarter(month)::VARCHAR AS quarter
				FROM counts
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
		<h1>Incidents per store and month, by level</h1>
		<p class="desc">
			Each store's incident count for a month falls into one of four levels: none, 1–4, 5–10 or 11
			and more. The charts show the share of the 1 500 stores at each level, month by month and
			quarter by quarter. The levels are pinned on the fill in the order they mean, with a shade
			each:
		</p>
		<pre
			class="code">fill={'{'}{'{'} field: 'level', domain: ['0', '1–4', '5–10', '11+'], range: [...] }}</pre>
		<p class="desc">
			The bands stack in that order, the first at the base, and the legend lists them the same way.
			Unpinned, the levels take their order as text, where <code>11+</code> sorts before
			<code>1–4</code>.
		</p>
		<label class="toggle">
			<input type="checkbox" bind:checked={pinned} />
			Pin the levels' order
		</label>

		<div class="charts">
			<section>
				<h2>By month (100% stacked area)</h2>
				<div class="chart">
					<ChartContainer xLabel="month" yLabel="share of stores">
						<Legend color="level" />
						<Frame />
						<Grid />
						<AxisLeft tickFormat=".0%" />
						<AxisBottom />
						<AreaMarkY
							table="store_months"
							x={MONTHS}
							y={count()}
							{fill}
							transforms={EXPAND}
							tooltip
						/>
					</ChartContainer>
				</div>
			</section>
			<section>
				<h2>By quarter (100% stacked bars)</h2>
				<div class="chart">
					<ChartContainer xLabel="quarter" yLabel="share of stores (bars)">
						<Frame />
						<Grid />
						<AxisLeft tickFormat=".0%" />
						<AxisBottom />
						<BarMarkY
							table="store_months"
							x="quarter"
							y={count()}
							{fill}
							transforms={EXPAND}
							tooltip
						/>
					</ChartContainer>
				</div>
			</section>
		</div>
	</div>
{/if}

<style>
	.container {
		max-width: 1100px;
		margin: 0 auto;
		padding: 24px 16px;
		font-family:
			system-ui,
			-apple-system,
			sans-serif;
	}
	h1 {
		font-size: 1.4rem;
		margin: 0 0 8px;
	}
	h2 {
		font-size: 1rem;
		margin: 0 0 8px;
	}
	.desc {
		color: #555;
		max-width: 75ch;
		line-height: 1.5;
	}
	.code {
		background: #f5f5f5;
		padding: 8px 12px;
		border-radius: 4px;
		overflow-x: auto;
		font-size: 0.85rem;
	}
	.toggle {
		display: inline-flex;
		gap: 6px;
		align-items: center;
		margin: 8px 0 16px;
	}
	.charts {
		display: grid;
		gap: 24px;
	}
	.chart {
		height: 340px;
	}
	.status {
		padding: 24px;
	}
	.error {
		color: #b91c1c;
	}
</style>
