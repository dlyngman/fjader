<script lang="ts">
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import MainView from './MainView.svelte';

	const { queryEngine } = initFjader();
	let isLoaded = $state(false);
	let loadError = $state<string | null>(null);

	onMount(async () => {
		try {
			// 50K 2D points across 3 clusters and 2 facet regions, plus a pre-binned
			// column-fill heatmap table (for inferred legend swap without expression
			// warnings) and a 0-row table (to prove empty results still report rest).
			await queryEngine.exec(`
				CREATE TABLE points_2d AS
				WITH RECURSIVE seq(i) AS (
					SELECT 0
					UNION ALL
					SELECT i + 1 FROM seq WHERE i < 49999
				),
				raw AS (
					SELECT
						i,
						CASE (i % 3)
							WHEN 0 THEN 'Alpha'
							WHEN 1 THEN 'Beta'
							ELSE 'Gamma'
						END AS cluster,
						CASE WHEN (i % 2) = 0 THEN 'North' ELSE 'South' END AS region,
						CASE (i % 3)
							WHEN 0 THEN 25.0
							WHEN 1 THEN 55.0
							ELSE 75.0
						END AS cx,
						CASE (i % 3)
							WHEN 0 THEN 30.0
							WHEN 1 THEN 70.0
							ELSE 40.0
						END AS cy,
						(random() + random() + random() - 1.5) * 14.0 AS dx,
						(random() + random() + random() - 1.5) * 14.0 AS dy
					FROM seq
				)
				SELECT
					CASE
						WHEN region = 'North' THEN cx + dx
						ELSE 100.0 - cx + dx * 0.85
					END AS x,
					CASE
						WHEN region = 'North' THEN cy + dy
						ELSE 100.0 - cy + dy * 0.85
					END AS y,
					cluster,
					region
				FROM raw
			`);

			await queryEngine.exec(`
				CREATE TABLE bins_2d AS
				SELECT
					floor(x / 4.0) * 4.0 AS x1,
					floor(x / 4.0) * 4.0 + 4.0 AS x2,
					floor(y / 4.0) * 4.0 AS y1,
					floor(y / 4.0) * 4.0 + 4.0 AS y2,
					count(*)::DOUBLE AS density
				FROM points_2d
				GROUP BY 1, 2, 3, 4
			`);

			await queryEngine.exec(`
				CREATE TABLE points_empty AS
				SELECT x, y, cluster, region FROM points_2d WHERE 1 = 0
			`);

			isLoaded = true;
		} catch (error) {
			console.error('Initialization error:', error);
			loadError = error instanceof Error ? error.message : String(error);
		}
	});
</script>

<div class="app-container">
	{#if loadError}
		<div class="status error">Error: {loadError}</div>
	{:else if !isLoaded}
		<div class="status">Generating 50K 2D points...</div>
	{:else}
		<MainView />
	{/if}
</div>

<style>
	.app-container {
		width: 100%;
		min-height: 100vh;
		display: flex;
		flex-direction: column;
	}
	.status {
		display: flex;
		justify-content: center;
		align-items: center;
		min-height: 200px;
		padding: 2rem;
	}
	.status.error {
		color: #b00020;
	}
</style>
