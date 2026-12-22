<!-- Why a spec was not drawn, in the room its chart would have had. -->
<script lang="ts">
	import ProblemBox from '$lib/components/charts/ProblemBox.svelte';

	interface Props {
		message: string;
		width?: number;
		height?: number;
	}

	const { message, width, height }: Props = $props();
</script>

<div
	class="render-problem"
	style:width={width ? `${width}px` : null}
	style:height={height ? `${height}px` : null}
>
	<ProblemBox severity="fatal" lines={[message]} place="fills" />
</div>

<style>
	.render-problem {
		display: flex;
		max-width: 100%;
	}
</style>
