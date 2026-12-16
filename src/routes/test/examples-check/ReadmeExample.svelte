<script>
	import {
		initFjader,
		ChartContainer,
		AxisLeft,
		AxisBottom,
		Grid,
		BarMarkY,
		stack
	} from '$lib';
	import { count, loadParquet } from '@uwdata/mosaic-sql';
	import { onMount } from 'svelte';

	const { queryEngine } = initFjader();
	let loaded = $state(false);

	// DuckDB-WASM fetches only full URLs; a bare path means its own file system.
	onMount(async () => {
		const url = new URL('/data/penguins.parquet', location.href).href;
		await queryEngine.exec([loadParquet('penguins', url).toString()]);
		loaded = true;
	});
</script>

{#if loaded}
	<div style="height: 400px">
		<ChartContainer xLabel="island" yLabel="count">
			<AxisLeft />
			<AxisBottom />
			<Grid />
			<BarMarkY table="penguins" x="island" y={count()} fill="species" transforms={[stack()]} />
		</ChartContainer>
	</div>
{/if}
