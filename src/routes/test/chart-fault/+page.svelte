<script lang="ts">
	// One chart whose drawing throws leaves the others drawing (GPUCoordinator's
	// #fault): three charts on one shared x, the middle one broken by hand.
	import { onMount } from 'svelte';
	import { loadParquet } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { AxisBottom, AxisLeft, ChartContainer, DotsMark, Grid } from '$lib/components';
	import Breaker, { type Break } from './Breaker.svelte';

	const { queryEngine } = initFjader();

	let loaded = $state(false);
	let problem = $state<string | null>(null);
	let height = $state(220);
	let shown = $state('drawing');
	let breaker: { fail(how: Break): void; repair(): void } | null = null;

	function fail(how: Break) {
		shown = how === 'once' ? 'threw once' : `broken (${how})`;
		breaker?.fail(how);
	}
	function repair() {
		shown = 'drawing';
		breaker?.repair();
	}

	onMount(async () => {
		try {
			await queryEngine.exec(
				loadParquet('penguins', `${window.location.origin}/data/penguins.parquet`).toString()
			);
			loaded = true;
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
		}
	});
</script>

<div class="page">
	<h2>One broken chart among three</h2>
	<ol>
		<li>
			<b>Break its draw.</b> The middle chart goes blank and says why, in red. Pan and zoom the top chart:
			the bottom one follows smoothly. The console has one error, not one a frame.
		</li>
		<li>
			<b>Resize while broken.</b> The top and bottom charts resize; the middle one is still blank, with
			nothing more in the console.
		</li>
		<li><b>Repair.</b> The middle chart draws where the others are, and its message goes.</li>
		<li>
			<b>Break its placement,</b> and repair: the same, from a pass all three charts share.
		</li>
		<li>
			<b>Throw once.</b> The middle chart stays, with no message on it; at most it blinks. One error
			in the console, or none if the last one was the same.
		</li>
	</ol>
	<p>
		<button onclick={() => fail('draw')}>Break its draw</button>
		<button onclick={() => fail('placement')}>Break its placement</button>
		<button onclick={() => fail('once')}>Throw once</button>
		<button onclick={repair}>Repair</button>
		<button onclick={() => (height = height === 220 ? 280 : 220)}>Resize</button>
		The middle chart: <b>{shown}</b>
	</p>
	{#if problem}
		<p>Error: {problem}</p>
	{:else if loaded}
		{#each ['body_mass', 'flipper_length', 'bill_depth'] as y, i (y)}
			<div style:height="{height}px">
				<ChartContainer>
					<Grid />
					<AxisLeft />
					<AxisBottom />
					<DotsMark table="penguins" x="bill_length" {y} fill="species" r={3} />
					{#if i === 1}
						<Breaker onready={(b) => (breaker = b)} />
					{/if}
				</ChartContainer>
			</div>
		{/each}
	{/if}
</div>

<style>
	.page {
		padding: 1rem;
		max-width: 1100px;
	}
</style>
