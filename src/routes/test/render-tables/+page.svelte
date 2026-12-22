<script>
	/**
	 * render() calls that name one table: with the same data they share it, with
	 * other data the second is refused while the first is on the page, and once
	 * that is destroyed its data is replaced. The bars say which data a chart
	 * has: "first" is 1, 2, 3 and "second" 3, 2, 1.
	 */
	import { render } from '$lib/spec';

	const DATA = {
		first: [1, 2, 3],
		second: [3, 2, 1]
	};
	let boxes = $state({ left: null, right: null });
	let said = $state({ left: '', right: '' });
	let handles = $state.raw({ left: null, right: null });

	async function draw(side, which) {
		destroy(side);
		said[side] = '…';
		try {
			const handle = await render(boxes[side], {
				data: {
					sales: {
						type: 'inline',
						values: DATA[which].map((n, i) => ({ region: 'ABC'[i], n }))
					}
				},
				plot: {
					width: 360,
					height: 240,
					marks: [{ mark: 'barY', table: 'sales', x: 'region', y: 'sum(n)' }]
				}
			});
			handles = { ...handles, [side]: handle };
			said[side] = `drawn from the ${which} data`;
		} catch {
			// Said in the chart's place, by render().
			said[side] = 'refused';
		}
	}

	function destroy(side) {
		handles[side]?.destroy();
		handles = { ...handles, [side]: null };
		said[side] = '';
	}
</script>

<div class="page">
	<h2>render() calls naming one table, "sales"</h2>
	<ol>
		<li>Left: first data. Right: first data. Both show 1, 2, 3.</li>
		<li>
			Right: second data. The error, in the chart's place, until its × or another render; the left
			chart is as it was.
		</li>
		<li>Left: destroy. Right: second data. The error goes, and it shows 3, 2, 1.</li>
	</ol>
	<div class="row">
		{#each ['left', 'right'] as side (side)}
			<div class="side">
				<h3>{side}</h3>
				<button onclick={() => draw(side, 'first')}>First data</button>
				<button onclick={() => draw(side, 'second')}>Second data</button>
				<button disabled={!handles[side]} onclick={() => destroy(side)}>Destroy</button>
				<p>{said[side]}</p>
				<div bind:this={boxes[side]}></div>
			</div>
		{/each}
	</div>
</div>

<style>
	.page {
		padding: 20px;
	}
	.row {
		display: flex;
		gap: 32px;
	}
	.side {
		width: 400px;
	}
	p {
		min-height: 3em;
		font-size: 13px;
	}
</style>
