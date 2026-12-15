<script>
	/**
	 * Bars coloured by a field, every way the example and the tests do it.
	 * In 0.11.0 each drew nothing: a bar's series (its fill, for a stack's
	 * order) made its setup wait for a series scale that only lines and areas
	 * attach (ChannelRoles.seriesScale). No fill and a constant fill drew.
	 *
	 * Every case should draw bars. After 4 s the page saves bar-fill-setup.json
	 * by itself: per case its status (onstatus: loading, problems), whether its
	 * chart has a rects layer and has entered (GPUCoordinator.debugCharts),
	 * and its colour scales (ScaleRegistry.colorScalesOf: ready, categories).
	 */
	import { loadParquet, min, max, count } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { onMount, tick } from 'svelte';
	import { ChartContainer, AxisLeft, AxisBottom, BarMarkX, BarMarkY } from '$lib/components';

	const { queryEngine, gpuCoordinator, scaleRegistry } = initFjader();
	let loaded = $state(false);
	let status = $state('loading penguins…');
	/** Each case's last status from onstatus. */
	const statuses = {};
	const onstatus = (name) => (s) => {
		statuses[name] = { loading: s.loading, problems: s.problems.map((p) => ({ ...p })) };
	};

	// As /examples/bar-chart: undefined at mount, set after.
	let lateFill = $state(undefined);
	let lateScheme = $state(undefined);

	/**
	 * Each case: `fill` and `scheme` (`late`: undefined at mount, then species
	 * and tableau10, as the example sets them); `count` for x = count() in
	 * place of min/max ends; `vertical` for a BarMarkY.
	 */
	const CASES = [
		{ name: 'example', what: 'fill species, tableau10, both set after mount', late: true },
		{ name: 'no-fill', what: 'no fill, no scheme' },
		{
			name: 'fill-scheme',
			what: 'fill species, tableau10, at mount',
			fill: 'species',
			scheme: 'tableau10'
		},
		{ name: 'fill', what: 'fill species, no scheme', fill: 'species' },
		{ name: 'island', what: 'fill island (not the band field)', fill: 'island' },
		{ name: 'numeric', what: 'fill body_mass (continuous)', fill: 'body_mass' },
		{ name: 'count-fill', what: 'x = count(), fill species', count: true, fill: 'species' },
		{
			name: 'vertical',
			what: 'BarMarkY, y = count(), fill island',
			vertical: true,
			fill: 'island'
		},
		{ name: 'colour', what: 'fill a constant colour', fill: 'steelblue' }
	];

	const caseOf = (canvas) => canvas?.closest('[data-case]')?.getAttribute('data-case') ?? null;

	onMount(async () => {
		await queryEngine.exec([
			loadParquet('penguins', `${window.location.origin}/data/penguins.parquet`).toString()
		]);
		loaded = true;
		await tick();
		lateFill = 'species';
		lateScheme = 'tableau10';
		status = 'waiting 4 s…';
		await new Promise((r) => setTimeout(r, 4000));
		const charts = gpuCoordinator.debugCharts(caseOf).map((c) => ({
			case: c.name,
			drawsBars: c.registeredLayers.includes('rects'),
			entered: c.entranceStarted,
			status: statuses[c.name] ?? null,
			colour: scaleRegistry.colorScalesOf(c.chartId).map(({ scale }) => ({
				ordinal: scale.isOrdinal,
				ready: scale.ready,
				categories: scale.domain?.length ?? null
			}))
		}));
		const failing = charts.filter((c) => !c.drawsBars).map((c) => c.case);
		const blob = new Blob([JSON.stringify({ page: 'bar-fill-setup', failing, charts }, null, 1)], {
			type: 'application/json'
		});
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = 'bar-fill-setup.json';
		a.click();
		URL.revokeObjectURL(a.href);
		status = failing.length
			? `Done: saved bar-fill-setup.json. No bars: ${failing.join(', ')}`
			: 'Done: saved bar-fill-setup.json. Every case draws bars.';
	});
</script>

<p class="status">{status}</p>
{#if loaded}
	<div class="grid">
		{#each CASES as c (c.name)}
			<div class="case" data-case={c.name}>
				<h4>{c.name}: {c.what}</h4>
				<ChartContainer
					xLabel={c.vertical ? 'island' : 'x'}
					yLabel={c.vertical ? 'count' : 'species'}
					onstatus={onstatus(c.name)}
				>
					<AxisLeft />
					<AxisBottom />
					{#if c.vertical}
						<BarMarkY table="penguins" x="island" y={count()} fill={c.fill} />
					{:else}
						<BarMarkX
							table="penguins"
							x={c.count ? count() : undefined}
							x1={c.count ? undefined : min('bill_length')}
							x2={c.count ? undefined : max('bill_length')}
							y="species"
							fill={c.late ? lateFill : c.fill}
							scheme={c.late ? lateScheme : c.scheme}
						/>
					{/if}
				</ChartContainer>
			</div>
		{/each}
	</div>
{/if}

<style>
	.status {
		margin: 8px 20px;
		color: #666;
	}
	.grid {
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		gap: 16px;
		padding: 0 20px;
	}
	.case {
		height: 300px;
	}
	.case h4 {
		margin: 0 0 4px;
		font: 12px sans-serif;
		color: #444;
	}
</style>
