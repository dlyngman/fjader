<script lang="ts">
	import { declareInChart } from '../charts/declarations.svelte';
	import type { AxisSpec, TickFormat } from './axis-spec';

	/**
	 * The x axis, below the plot: its ticks, their labels, and its title (the
	 * scale's label, else its column). Drawn on the GPU in the chart's margins:
	 * this component declares the axis (charts/declarations), wherever it is
	 * placed, and the chart's canvas draws it (GpuAxis).
	 */
	interface Props {
		ticksNumber?: number;
		/**
		 * A function, or a d3-format specifier (`'+%'`): either becomes the
		 * scale's format too, for tooltips and the hover readout.
		 */
		tickFormat?: TickFormat | null;
		/**
		 * Draw the axis title (default): the scale's label, else the column its
		 * marks show. An axis showing an expression (`count()`, a date function) or
		 * several columns has no title without a label. An empty label or `false`
		 * draws none; with `false` a label still names the scale, so charts sharing
		 * it still link their zoom.
		 */
		title?: boolean;
		/**
		 * Where along the axis the title sits: `'center'` (default), or at the plot's
		 * `'start'` (left) or `'end'` (right) edge.
		 */
		titleAnchor?: 'start' | 'center' | 'end';
		/**
		 * Rows of tick labels. Over marks grouped side by side (`group`), the axis
		 * names the groups in a row of their own, above the bands', where no mark
		 * is coloured by them. `1` keeps the bands' row alone; `2` names the groups
		 * whatever the colours.
		 *
		 * A time axis writes its ticks in one row (`Feb`) and the period they are in
		 * under it, once (`2024`). `1`, or a `tickFormat` with no line break, keeps
		 * one row; so does a `margin.bottom` with no room for two, unless `rows` is
		 * `2`. A `tickFormat` of `'%b\n%Y'` says both rows.
		 */
		rows?: 1 | 2;
		/**
		 * On a time axis in two rows, say the period that began before the plot at
		 * the plot's left edge, until the next one pushes it out (default). `false`:
		 * a period is said only under the tick it begins at (`2024` under `Jan`), so
		 * a view with no such tick says none.
		 */
		stickyPeriod?: boolean;
	}

	let {
		ticksNumber = 5,
		tickFormat = null,
		title = true,
		titleAnchor = 'center',
		rows = undefined,
		stickyPeriod = true
	}: Props = $props();
	// A pure declaration: it reads no chart context here. What the axis does
	// per cell, including handing a custom tickFormat to the scale (for
	// tooltips and MarginLabel), runs in GpuAxis.
	const spec: AxisSpec = {
		id: `axis-bottom-${crypto.randomUUID().slice(0, 8)}`,
		side: 'bottom',
		get ticksNumber() {
			return ticksNumber;
		},
		get tickFormat() {
			return tickFormat;
		},
		get title() {
			return title;
		},
		get titleAnchor() {
			return titleAnchor;
		},
		get rows() {
			return rows;
		},
		get stickyPeriod() {
			return stickyPeriod;
		},
		titlePlacement: 'side'
	};
	declareInChart('axis', spec);
</script>
