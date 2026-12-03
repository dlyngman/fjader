<script>
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import MainView from './MainView.svelte';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);

	onMount(async () => {
		try {
			// The flights data with two categories it does not carry (it has
			// delay, distance and time only): an origin airport for the bar's x
			// axis and a carrier to colour by, each cycling with the row number on
			// its own period, so the two do not line up.
			const url = `${window.location.origin}/data/flights-200k.parquet`;
			await queryEngine.exec(`
				CREATE TABLE flights AS
				SELECT
					delay, distance, "time",
					['ATL', 'ORD', 'DFW', 'DEN', 'LAX', 'JFK'][1 + (n % 6)::INT] AS origin,
					['AA', 'DL', 'UA', 'WN', 'B6'][1 + (n % 5)::INT] AS carrier
				FROM (SELECT *, row_number() OVER () AS n FROM read_parquet('${url}'))
			`);

			isLoaded = true;
		} catch (error) {
			console.error('Initialization error:', error);
			loadError = error.message;
		}
	});
</script>

<div class="app-container">
	{#if loadError}
		<div class="error-container">Error loading data: {loadError}</div>
	{:else if !isLoaded}
		<div class="loading-container">Loading flights data...</div>
	{:else}
		<MainView />
	{/if}
</div>

<style>
	.app-container {
		width: 100%;
		min-height: 100vh;
	}

	.loading-container,
	.error-container {
		display: flex;
		justify-content: center;
		align-items: center;
		min-height: 200px;
		padding: 2rem;
	}
</style>
