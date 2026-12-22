<script>
	/**
	 * Shapes on a band axis, and what a mark does with rows at one place.
	 *
	 * 1. Penguins by island and species: stacked, or `stack={false}`, each
	 *    species' bar from 0 over the ones before it.
	 * 2. A table with one row a bar and no value near 0, `stack={false}`: the
	 *    bars still start at 0, though the axis shows a column, not an aggregate.
	 *
	 * 3. Flipper length by species, density curves: overlaid, each of area 1 (or
	 *    one total for the three), or stacked.
	 */
	import { count } from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';
	import { bin, initFjader, kde, stackY } from '$lib';
	import {
		AreaMarkY,
		AxisBottom,
		AxisLeft,
		BarMarkY,
		ChartContainer,
		Frame,
		Legend
	} from '$lib/components';

	const { queryEngine } = initFjader();

	let isLoaded = $state(false);
	let loadError = $state(null);
	let stacked = $state(true);

	/** Chart 3's transforms, made once: another array rebuilds the mark. */
	const CURVES = {
		overlaid: [kde()],
		'overlaid, one total': [kde({ common: true })],
		stacked: [kde(), stackY()]
	};
	let curves = $state('overlaid');

	onMount(async () => {
		try {
			const url = `${location.origin}/data/penguins.parquet`;
			await queryEngine.exec(`
				CREATE TABLE shapes_penguins AS SELECT * FROM read_parquet('${url}');
				CREATE TABLE shapes_values AS
				SELECT * FROM (VALUES ('a', 80), ('b', 90), ('c', 100)) AS t(name, value)
			`);
			isLoaded = true;
		} catch (error) {
			loadError = error.message;
		}
	});
</script>

{#if loadError}
	<div>Error: {loadError}</div>
{:else if !isLoaded}
	<div>Loading penguins...</div>
{:else}
	<div class="container">
		<h1>Band shapes</h1>

		<h3>1. Penguins by island and species</h3>
		<p>
			Stacked: Biscoe reaches 167. Not stacked: every bar starts at 0 and the axis fits the tallest
			species (123).
		</p>
		<label><input type="checkbox" bind:checked={stacked} /> stacked</label>
		<div class="panel">
			<ChartContainer xLabel="island" yLabel="penguins">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<BarMarkY
					table="shapes_penguins"
					x="island"
					y={count()}
					fill="species"
					stack={stacked ? undefined : false}
					opacity={stacked ? 1 : 0.5}
				/>
				<Legend color="species" />
			</ChartContainer>
		</div>

		<h3>2. One row a bar, not stacked</h3>
		<p>Three bars of 80, 90 and 100, starting at 0: a is four fifths the height of c.</p>
		<div class="panel">
			<ChartContainer xLabel="name" yLabel="value">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<BarMarkY table="shapes_values" x="name" y="value" stack={false} />
			</ChartContainer>
		</div>

		<h3>3. Flipper length by species</h3>
		<p>
			Overlaid: three curves of area 1, Gentoo apart at the right, Chinstrap (the fewest penguins)
			about as tall as the others. One total: Chinstrap is much lower. Stacked: the three add up to
			area 1.
		</p>
		{#each Object.keys(CURVES) as name (name)}
			<label><input type="radio" value={name} bind:group={curves} /> {name}</label>
		{/each}
		<div class="panel">
			<ChartContainer xLabel="flipper length (mm)" yLabel="density">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<AreaMarkY
					table="shapes_penguins"
					x={bin('flipper_length', { steps: 100 })}
					y={count()}
					fill="species"
					transforms={CURVES[curves]}
				/>
				<Legend color="species" />
			</ChartContainer>
		</div>
	</div>
{/if}

<style>
	.container {
		max-width: 900px;
		margin: 0 auto;
		padding: 16px;
	}
	.panel {
		height: 260px;
	}
</style>
