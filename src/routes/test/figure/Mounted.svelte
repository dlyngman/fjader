<script lang="ts">
	import { onMount } from 'svelte';
	/** Tells the page that the chart it is in was made. */
	let { onmade }: { onmade: () => void } = $props();
	onMount(() => onmade());
</script>
