<script>
	/**
	 * A chart mounted before its table exists: does it get its columns' types
	 * once the table is made?
	 *
	 * The top chart mounts at once, on table `late` (made 1.5 s after the
	 * page loads): a DATE x and a number y. The bottom chart mounts only once
	 * the table is there, as a page usually does: the control. ?only=2 shows
	 * the control alone.
	 *
	 * Both x axes should read as dates (months), and both should draw the
	 * same dots. If the top one shows plain numbers or nothing, the schema
	 * the mark asked for before the table existed was kept.
	 */
	import { initFjader } from '$lib';
	import { page } from '$app/state';
	import { onMount } from 'svelte';
	import { ChartContainer, DotsMark, AxisBottom, AxisLeft } from '$lib/components';

	const { queryEngine } = initFjader();
	// ?only=2: the control alone, with no mark asking before the table exists.
	const early = page.url.searchParams.get('only') !== '2';
	let made = $state(false);
	let failed = $state(null);

	onMount(() => {
		const timer = setTimeout(async () => {
			try {
				await queryEngine.exec(
					`CREATE TABLE late AS
						SELECT DATE '2024-01-01' + i::INTEGER AS day, sin(i / 20.0) * 10 + i / 10.0 AS v
						FROM range(365) t(i)`
				);
				made = true;
			} catch (e) {
				failed = String(e);
			}
		}, 1500);
		return () => clearTimeout(timer);
	});
</script>

<div class="page">
	<h2>A chart mounted before its table</h2>
	<p>
		{#if failed}Failed: {failed}{:else if made}Table made.{:else}Making the table in 1.5 s…{/if}
	</p>

	{#if early}
		<h3>1. Mounted before the table</h3>
		<div class="chart">
			<ChartContainer xLabel="day" yLabel="v">
				<DotsMark table="late" x="day" y="v" r={2} />
				<AxisBottom />
				<AxisLeft />
			</ChartContainer>
		</div>
	{/if}

	<h3>2. Mounted after it (control)</h3>
	<div class="chart">
		{#if made}
			<ChartContainer xLabel="day" yLabel="v">
				<DotsMark table="late" x="day" y="v" r={2} />
				<AxisBottom />
				<AxisLeft />
			</ChartContainer>
		{/if}
	</div>
</div>

<style>
	.page {
		padding: 1rem;
	}
	.chart {
		width: 640px;
		height: 260px;
	}
</style>
