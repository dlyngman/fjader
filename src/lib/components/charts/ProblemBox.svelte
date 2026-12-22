<!--
	What is wrong, said where the chart is: the one look for it, for a chart's
	own problems (ChartContainer) and for one that never came to be (render()).
	Muted for a warning, red for a fatal one. Text a reader can select and copy.
-->
<script lang="ts">
	import type { ProblemSeverity } from '$lib/config';

	interface Props {
		severity: ProblemSeverity;
		/** A problem a line. */
		lines: readonly string[];
		/** How many more there are than `lines` says. */
		more?: number;
		/**
		 * `strip`: in the layout, above a plot that stays. `over`: covers the plot
		 * area it is laid in. `grid`: covers a faceted chart's cells. `fills`: in
		 * place of what would have been drawn.
		 */
		place: 'strip' | 'over' | 'grid' | 'fills';
		/** Puts it away: its reader has read it. Without, it cannot be. */
		ondismiss?: () => void;
	}

	const { severity, lines, more = 0, place, ondismiss }: Props = $props();
	const fatal = $derived(severity === 'fatal');
</script>

<div
	class="chart-problem {place}"
	class:fatal
	class:dismissable={!!ondismiss}
	role={fatal ? 'alert' : 'status'}
>
	<div class="chart-problem-lines">
		{#each lines as line, i (i)}
			<p>{line}</p>
		{/each}
		{#if more > 0}
			<p>And {more} more: see the console.</p>
		{/if}
	</div>
	{#if ondismiss}
		<button
			type="button"
			class="chart-problem-dismiss"
			aria-label="Dismiss"
			title="Dismiss"
			onclick={ondismiss}>×</button
		>
	{/if}
</div>

<style>
	.chart-problem {
		box-sizing: border-box;
		flex: 0 0 auto;
		padding: 10px 12px;
		border-radius: 4px;
		font-size: 12px;
		line-height: 1.45;
		color: var(--fjader-text-muted, #6b7280);
		overflow-wrap: anywhere;
		user-select: text;
	}

	.chart-problem.fatal {
		color: var(--fjader-error-text, #b00020);
		background: var(--fjader-error-bg, rgba(176, 0, 32, 0.06));
	}

	p {
		margin: 0;
	}

	p + p {
		margin-top: 4px;
	}

	.chart-problem-lines {
		min-width: 0;
	}

	.strip {
		display: flex;
		align-items: flex-start;
		gap: 8px;
	}

	.strip .chart-problem-lines {
		flex: 1;
	}

	.fills,
	.over,
	.grid {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		text-align: center;
		flex: 1;
		min-width: 0;
		position: relative;
		overflow: auto;
	}

	/* Room for the button in the corner. */
	.fills.dismissable,
	.over.dismissable,
	.grid.dismissable {
		padding-right: 28px;
		padding-left: 28px;
	}

	.grid {
		position: absolute;
		inset: 0;
		z-index: 2;
	}

	.chart-problem-dismiss {
		flex: 0 0 auto;
		margin: -4px -4px 0 0;
		padding: 2px 6px;
		border: none;
		border-radius: 4px;
		background: none;
		color: inherit;
		font: inherit;
		font-size: 14px;
		line-height: 1;
		cursor: pointer;
		opacity: 0.7;
	}

	.fills .chart-problem-dismiss,
	.over .chart-problem-dismiss,
	.grid .chart-problem-dismiss {
		position: absolute;
		top: 6px;
		right: 6px;
		margin: 0;
	}

	.chart-problem-dismiss:hover,
	.chart-problem-dismiss:focus-visible {
		opacity: 1;
		background: color-mix(in srgb, currentColor 12%, transparent);
	}
</style>
