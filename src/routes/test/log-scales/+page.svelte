<script>
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import MainView from './MainView.svelte';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state(null);

	onMount(async () => {
		try {
			// Generate data for log/symlog scale testing
			await queryEngine.exec(`
				CREATE TABLE log_data AS
				WITH RECURSIVE
					points AS (
						SELECT 0 as idx
						UNION ALL
						SELECT idx + 1 FROM points WHERE idx < 499
					)
				SELECT
					idx as id,
					-- Exponentially distributed x values (1 to ~150,000)
					POWER(10, idx * 5.0 / 499) as population,
					-- Exponential y for log-y line/area charts
					POWER(10, idx * 3.0 / 499) * (1.0 + 0.3 * sin(idx * 0.1)) as value,
					-- Some noisy linear-ish y (for log-x scatter)
					50 + 20 * sin(idx * 0.05) + 10 * random() as gdp,
					-- Values that cross zero (for symlog): linear spread from -1000 to +1000
					(idx - 250) * 4.0 as profit,
					-- Large-magnitude zero-crossing (for symlog with custom constant)
					(idx - 250) * 400.0 as revenue,
					-- Near-zero values for boundary testing (1e-12 to 1e-8)
					POWER(10, -12 + idx * 4.0 / 499) as tiny,
					-- Categorical
					CASE WHEN idx % 3 = 0 THEN 'A' WHEN idx % 3 = 1 THEN 'B' ELSE 'C' END as category
				FROM points
			`);

			// Uniform along a log axis, and enough rows for a brush's preagg table
			// (its size guard wants four rows a group).
			await queryEngine.exec(`
				CREATE TABLE log_many AS
				SELECT
					POWER(10, i * 5.0 / 200000) AS size,
					random() AS noise,
					CASE i % 3 WHEN 0 THEN 'A' WHEN 1 THEN 'B' ELSE 'C' END AS category
				FROM range(200000) r(i)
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
		<div class="status">Error: {loadError}</div>
	{:else if !isLoaded}
		<div class="status">Generating log scale test data...</div>
	{:else}
		<MainView />
	{/if}
</div>

<style>
	.app-container {
		padding: 20px;
		font-family: system-ui, sans-serif;
	}
	.status {
		padding: 20px;
		text-align: center;
		color: #666;
	}
</style>
