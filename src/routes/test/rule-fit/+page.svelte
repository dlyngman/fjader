<script>
	/**
	 * A rule's fitDomain with no axis named fits its extent axis when it has
	 * one, else its position axis.
	 *
	 * 1. RuleMarkY y="i" x1="lo" x2="hi" fitDomain: horizontal segments, row i
	 *    spanning [3i, 3i + 20]. x is fitted: zoom or pan y alone (the wheel
	 *    or a drag over the left axis's labels) and, once it settles, x shows
	 *    only the segments in view. A wheel over the plot zooms x too, which a
	 *    fit then leaves alone (fitSuppressed): it is the user's.
	 * 2. RuleMarkX x="i" fitDomain, no extent: vertical lines. x is fitted to
	 *    them (their whole range), no longer a y the rule does not have.
	 */
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import { ChartContainer, RuleMarkX, RuleMarkY, AxisBottom, AxisLeft } from '$lib/components';

	const { queryEngine } = initFjader();
	let loaded = $state(false);

	onMount(async () => {
		await queryEngine.exec(`
			CREATE TABLE rf AS SELECT i::DOUBLE AS i, (i * 3)::DOUBLE AS lo, (i * 3 + 20)::DOUBLE AS hi
			FROM range(100) t(i)
		`);
		loaded = true;
	});
</script>

<div class="page">
	<h2>A rule's fitDomain</h2>
	{#if loaded}
		<h3>1. RuleMarkY with an x extent: x follows the y view</h3>
		<div class="chart">
			<ChartContainer xLabel="lo to hi" yLabel="i">
				<RuleMarkY table="rf" y="i" x1="lo" x2="hi" fitDomain />
				<AxisBottom />
				<AxisLeft />
			</ChartContainer>
		</div>
		<h3>2. RuleMarkX without extent: x fitted</h3>
		<div class="chart">
			<ChartContainer xLabel="i" yLabel="">
				<RuleMarkX table="rf" x="i" fitDomain />
				<AxisBottom />
				<AxisLeft />
			</ChartContainer>
		</div>
	{/if}
</div>

<style>
	.page {
		padding: 1rem;
	}
	.chart {
		width: 640px;
		height: 280px;
	}
</style>
