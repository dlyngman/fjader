<script lang="ts">
	import { count } from '@uwdata/mosaic-sql';
	import {
		ChartContainer,
		RectMark,
		AxisLeft,
		AxisBottom,
		Grid,
		Frame,
		Legend,
		Crosshair
	} from '$lib/components';
	import { bin } from '$lib/sql/bin';
	import type { ChartConfig } from '$lib/config';
	import type { MarkSpec } from '$lib/spec/types';
	import ConfigCapture from './ConfigCapture.svelte';

	let mainConfig = $state<ChartConfig | null>(null);
	let legendConfig = $state<ChartConfig | null>(null);
	let facetConfig = $state<ChartConfig | null>(null);

	const HEATMAP_SPEC: MarkSpec = {
		mark: 'rect',
		table: 'points_2d',
		x: { bin: 'x', steps: 28 },
		y: { bin: 'y', steps: 28 },
		fill: { aggregate: 'count' },
		scheme: 'blues',
		inset: 0.5,
		tooltip: true
	};

	// Single-hue blue matching the `blues` count() heatmap: low alpha lets
	// overplotted density naturally mirror the heatmap's intensity gradient.
	const SCATTER_SPEC_BLUE: MarkSpec = {
		mark: 'dot',
		table: 'points_2d',
		x: 'x',
		y: 'y',
		fill: '#2171b5',
		r: 2,
		opacity: 0.12,
		tooltip: true
	};

	// Column-keyed categorical fill for Chart 2's inferred legend swap proof.
	const SCATTER_SPEC_CLUSTER: MarkSpec = {
		mark: 'dot',
		table: 'points_2d',
		x: 'x',
		y: 'y',
		fill: 'cluster',
		r: 2,
		opacity: 0.18,
		tooltip: true
	};

	const COLUMN_HEATMAP_SPEC: MarkSpec = {
		mark: 'rect',
		table: 'bins_2d',
		x1: 'x1',
		x2: 'x2',
		y1: 'y1',
		y2: 'y2',
		fill: 'density',
		scheme: 'viridis',
		inset: 0.5,
		tooltip: true
	};

	const FATAL_SCATTER_SPEC: MarkSpec = {
		mark: 'dot',
		table: 'points_2d',
		x: 'missing_column_xyz',
		y: 'y',
		fill: 'cluster',
		r: 2.5,
		opacity: 0.5
	};

	const EMPTY_SCATTER_SPEC: MarkSpec = {
		mark: 'dot',
		table: 'points_empty',
		x: 'x',
		y: 'y',
		fill: 'cluster',
		r: 3,
		opacity: 0.7
	};

	/** Active non-derived, non-exiting mark currently intended on `config`. */
	function activeMark(config: ChartConfig | null) {
		if (!config) return null;
		for (const entry of config.entries.values()) {
			if (entry.derived || entry.hidden || config.isDynamicLayerExiting(entry.id)) continue;
			return entry;
		}
		return null;
	}

	const mainActive = $derived(activeMark(mainConfig));
	const legendActive = $derived(activeMark(legendConfig));
	const facetActive = $derived(activeMark(facetConfig));

	function toggle(config: ChartConfig | null, heatmapSpec: MarkSpec, scatterSpec: MarkSpec) {
		const active = activeMark(config);
		if (!config || !active) return;
		const nextSpec = active.markType === 'rect' ? scatterSpec : heatmapSpec;
		const label = active.markType === 'rect' ? 'Switch to scatter' : 'Switch to heatmap';
		config.checkpoint(label);
		config.replaceMark(active.id, nextSpec);
	}

	function triggerFatal() {
		const active = activeMark(mainConfig);
		if (!mainConfig || !active) return;
		mainConfig.checkpoint('Switch to broken scatter');
		mainConfig.replaceMark(active.id, FATAL_SCATTER_SPEC);
	}

	function triggerEmpty() {
		const active = activeMark(mainConfig);
		if (!mainConfig || !active) return;
		mainConfig.checkpoint('Switch to empty scatter');
		mainConfig.replaceMark(active.id, EMPTY_SCATTER_SPEC);
	}

	function handleKeydown(event: KeyboardEvent) {
		if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z') return;
		if (!mainConfig) return;
		if (event.shiftKey) {
			if (mainConfig.redo()) event.preventDefault();
		} else if (mainConfig.undo()) {
			event.preventDefault();
		}
	}
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="page">
	<header class="page-header">
		<h1>Crossfade Handoff — 2D Heatmap ↔ Scatter</h1>
		<p>
			Verifies outgoing-waits-for-incoming-rest crossfades, deferred dynamic-layer removal,
			interruptible ⌘Z reversal, inferred legend handoff, empty-result rest, and fatal-error revert.
		</p>
	</header>

	<section class="panel">
		<div class="panel-head">
			<div>
				<h2>1. Single chart: 2D binned heatmap ↔ 50K culled scatter</h2>
				<p class="note">
					Expression fill (<code>count()</code>) carries the existing legend-inference warning while
					the heatmap is active. Press ⌘Z / ⇧⌘Z mid-crossfade to verify smooth reversal.
				</p>
			</div>
			<div class="controls">
				<button
					type="button"
					onclick={() => toggle(mainConfig, HEATMAP_SPEC, SCATTER_SPEC_BLUE)}
					disabled={!mainActive}
				>
					{mainActive?.markType === 'rect' ? 'Switch to Scatter' : 'Switch to Heatmap'}
				</button>
				<button type="button" onclick={() => mainConfig?.undo()} disabled={!mainConfig?.canUndo}>
					Undo (⌘Z)
				</button>
				<button type="button" onclick={() => mainConfig?.redo()} disabled={!mainConfig?.canRedo}>
					Redo (⇧⌘Z)
				</button>
				<button type="button" onclick={triggerEmpty} disabled={!mainActive}>
					Switch to Empty (0 rows)
				</button>
				<button type="button" class="warn" onclick={triggerFatal} disabled={!mainActive}>
					Test Fatal Revert
				</button>
			</div>
		</div>
		<div class="diag">
			<span
				>Intent: <strong>{mainActive ? `${mainActive.markType} (${mainActive.id})` : 'none'}</strong
				></span
			>
			<span>Dynamic intent: <strong>{mainConfig?.dynamicLayers.length ?? 0}</strong></span>
			<span>Dynamic mounted: <strong>{mainConfig?.mountedDynamicLayers.length ?? 0}</strong></span>
		</div>
		<div class="chart-box">
			<ChartContainer xScale={false} yScale={false} xLabel="x" yLabel="y">
				<Frame />
				<Grid />
				<AxisLeft />
				<AxisBottom />
				<RectMark
					table="points_2d"
					x={bin('x', { steps: 28 })}
					y={bin('y', { steps: 28 })}
					fill={count()}
					scheme="blues"
					inset={0.5}
					tooltip
				/>
				<Crosshair />
				<ConfigCapture onConfig={(cfg) => (mainConfig = cfg)} />
			</ChartContainer>
		</div>
	</section>

	<section class="panel">
		<div class="panel-head">
			<div>
				<h2>2. Legend handoff: two column-keyed fills (density ramp ↔ cluster palette)</h2>
				<p class="note">
					Inferred <code>&lt;Legend /&gt;</code> swaps between continuous <code>density</code>
					(heatmap) and ordinal <code>cluster</code> (scatter) on the frame the incoming mark rests.
				</p>
			</div>
			<div class="controls">
				<button
					type="button"
					onclick={() => toggle(legendConfig, COLUMN_HEATMAP_SPEC, SCATTER_SPEC_CLUSTER)}
					disabled={!legendActive}
				>
					{legendActive?.markType === 'rect' ? 'Switch to Scatter' : 'Switch to Heatmap'}
				</button>
				<button
					type="button"
					onclick={() => legendConfig?.undo()}
					disabled={!legendConfig?.canUndo}
				>
					Undo
				</button>
				<button
					type="button"
					onclick={() => legendConfig?.redo()}
					disabled={!legendConfig?.canRedo}
				>
					Redo
				</button>
			</div>
		</div>
		<div class="diag">
			<span
				>Intent: <strong
					>{legendActive ? `${legendActive.markType} (${legendActive.id})` : 'none'}</strong
				></span
			>
			<span>Dynamic mounted: <strong>{legendConfig?.mountedDynamicLayers.length ?? 0}</strong></span
			>
		</div>
		<div class="chart-box">
			<ChartContainer xScale={false} yScale={false} xLabel="x" yLabel="y">
				<Legend position="top" />
				<Frame />
				<Grid />
				<AxisLeft />
				<AxisBottom />
				<RectMark
					table="bins_2d"
					x1="x1"
					x2="x2"
					y1="y1"
					y2="y2"
					fill="density"
					scheme="viridis"
					inset={0.5}
					tooltip
				/>
				<Crosshair />
				<ConfigCapture onConfig={(cfg) => (legendConfig = cfg)} />
			</ChartContainer>
		</div>
	</section>

	<section class="panel">
		<div class="panel-head">
			<div>
				<h2>3. Faceted chart: 2D heatmap ↔ scatter (fx="region")</h2>
				<p class="note">Same handoff across facet cells (North / South).</p>
			</div>
			<div class="controls">
				<button
					type="button"
					onclick={() => toggle(facetConfig, HEATMAP_SPEC, SCATTER_SPEC_BLUE)}
					disabled={!facetActive}
				>
					{facetActive?.markType === 'rect' ? 'Switch to Scatter' : 'Switch to Heatmap'}
				</button>
				<button type="button" onclick={() => facetConfig?.undo()} disabled={!facetConfig?.canUndo}>
					Undo
				</button>
				<button type="button" onclick={() => facetConfig?.redo()} disabled={!facetConfig?.canRedo}>
					Redo
				</button>
			</div>
		</div>
		<div class="chart-box faceted">
			<ChartContainer fx="region" xScale={false} yScale={false} xLabel="x" yLabel="y">
				<Frame />
				<Grid />
				<AxisLeft />
				<AxisBottom />
				<RectMark
					table="points_2d"
					x={bin('x', { steps: 24 })}
					y={bin('y', { steps: 24 })}
					fill={count()}
					scheme="blues"
					inset={0.5}
				/>
				<ConfigCapture onConfig={(cfg) => (facetConfig = cfg)} />
			</ChartContainer>
		</div>
	</section>
</div>

<style>
	.page {
		max-width: 1100px;
		margin: 0 auto;
		padding: 20px;
		display: flex;
		flex-direction: column;
		gap: 24px;
	}
	.page-header h1 {
		margin: 0 0 6px;
		font-size: 20px;
	}
	.page-header p {
		margin: 0;
		color: #555;
		font-size: 13px;
	}
	.panel {
		border: 1px solid #e5e7eb;
		border-radius: 8px;
		padding: 16px;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.panel-head {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 16px;
		flex-wrap: wrap;
	}
	.panel-head h2 {
		margin: 0 0 4px;
		font-size: 15px;
	}
	.note {
		margin: 0;
		color: #666;
		font-size: 12px;
	}
	.controls {
		display: flex;
		gap: 8px;
		flex-wrap: wrap;
	}
	.controls button {
		padding: 6px 12px;
		border: 1px solid #d1d5db;
		border-radius: 5px;
		background: #fff;
		cursor: pointer;
		font-size: 12px;
	}
	.controls button:hover:not(:disabled) {
		background: #f3f4f6;
	}
	.controls button:disabled {
		opacity: 0.45;
		cursor: default;
	}
	.controls button.warn {
		border-color: #f59e0b;
		color: #92400e;
	}
	.diag {
		display: flex;
		gap: 18px;
		font-size: 12px;
		color: #555;
		flex-wrap: wrap;
	}
	.chart-box {
		height: 360px;
		width: 100%;
	}
	.chart-box.faceted {
		height: 320px;
	}
</style>
