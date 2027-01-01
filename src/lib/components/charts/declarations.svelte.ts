/**
 * What a chart draws because a component declared it, rather than rendered it
 * where it was placed: axes, parallel axes, the plot border, and SVG overlays.
 *
 * A declaration component registers its settings here. Where it is placed it
 * reads no CELL context (a cell's size, hover point, place in the grid: in a
 * facet grid a declaration sits in the hidden pass-through, in no cell), only
 * the chart's (`DeclarationChart`: its config and shared scales); what it
 * needs per cell runs in what each cell draws it with.
 *
 * GPU declarations (`AxisLeft`, `AxisBottom`, `ParallelAxes`, `Frame`)
 * register getters over their props, drawn in the cell's `WebGPUCanvas`
 * (`GpuAxis`, `GpuParallelAxes`, `PlotBorderRenderer`). Overlays
 * (`Crosshair`, `MarginLabel`, `AxisCenter`, `SvgLayer`, the brushes, `Toggle`)
 * register a snippet the cell renders in its foreground SVG (`declareOverlay`).
 *
 * One registry per chart (`ChartContainer`), and every declaration in it is
 * the chart's: a facet grid draws it in each cell. A declaring component is
 * placed as the chart's child. Inside what a cell renders per cell (an
 * `SvgLayer`'s content, marked by `InCell`) it would declare once per cell, so
 * there `declareInChart` skips it with a warning, and `getDeclarationChart`
 * throws.
 */
import { getContext, onDestroy, type Snippet } from 'svelte';
import type { AxisSpec, ParallelAxesSpec, TickFormat } from '../axes/axis-spec';
import type { ChartContext, ScaleStateInstance } from '$lib/types';
import type { ChartConfig } from '$lib/config';
import type { ColorUse } from '$lib/scales/ScaleRegistry.svelte';
import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';
import type { BrushWindow } from '$lib/scales/BrushWindow.svelte';

/** A plot border around the inner plot area (`<Frame/>`). */
export interface FrameSpec {
	readonly id: string;
}

/**
 * Where in a cell's foreground SVG an overlay draws: `clipped`, inside the plot
 * clip, under the hover dot and the hit target (Crosshair, AxisCenter,
 * SvgLayer); `interactors`, inside the clip, above the hit target, so a brush's
 * handles take pointer events (the brushes, Toggle); `margins`, unclipped, over
 * the plot and its margins, taking no pointer events (MarginLabel, SvgLayer
 * clip={false}).
 */
export type OverlaySlot = 'clipped' | 'interactors' | 'margins';

/** An overlay a chart asks about: the `Crosshair` or the `MarginLabel`. */
export type OverlayKind = 'crosshair' | 'margin-label';

/**
 * An SVG overlay (`declareOverlay`): a snippet each cell renders in its
 * foreground SVG, with the cell's chart context. Defined where the overlay is
 * declared, so it reads that component's props reactively; rendered in the
 * cell, so a component inside it reads the cell's context (its hover point,
 * scales, size).
 */
export interface OverlaySpec {
	readonly snippet: Snippet<[ChartContext]>;
	readonly slot: OverlaySlot;
	/** Draw order within the slot, lower first. Registration order breaks ties only. */
	readonly zIndex: number;
	/** What it is, for a chart that asks (`has`): the pointer's lines, or its values in the margins. */
	readonly what?: OverlayKind;
	/** For those, the pointer's axes it shows. */
	readonly show?: 'both' | 'x' | 'y';
}

/** Where a chart places a legend: above the plot, or to its right. */
export type LegendPosition = 'top' | 'right';

/**
 * A legend (`declareLegend`): HTML the chart renders once, outside its plot,
 * at `position`, with the chart's context. Several at one position render in
 * registration order.
 */
export interface LegendDeclaration {
	readonly snippet: Snippet;
	readonly position: LegendPosition;
	/** True when `<Legend>` infers its scale dynamically (no fixed `color` prop). */
	readonly inferred?: boolean;
	/** The scale it shows, or null: not known yet, or none. */
	readonly scale: ColorScaleState | null;
	/** Whether it lists what a band axis of its chart shows, and so speaks for that chart alone. */
	readonly followsAxis: boolean;
	/** What it draws, as plain values read now. */
	readonly view: () => LegendProps;
}

/** A legend as drawn (LegendView): plain values, none of its chart's. */
export interface LegendProps {
	scaleState: ColorScaleState | null;
	selection?: string;
	field: string | null;
	title?: string | null;
	columns?: number | null;
	swatchSize?: number;
	swatchRadius?: number;
	className?: string;
	orientation?: 'horizontal' | 'vertical';
}

interface Specs {
	axis: AxisSpec;
	parallel: ParallelAxesSpec;
	frame: FrameSpec;
	overlay: OverlaySpec;
	legend: LegendDeclaration;
}

export type DeclarationKind = keyof Specs;

export type ChartDeclaration = {
	[K in DeclarationKind]: {
		readonly kind: K;
		readonly spec: Specs[K];
	};
}[DeclarationKind];

export const DECLARATION_REGISTRY = 'declaration-registry';
/**
 * Set by `ChartContainer`: what a declaration may read of its chart
 * (`DeclarationChart`). Not the 'chart' context, which is a cell's or the facet
 * pass-through's depending on where the declaration is placed, and so holds
 * cell fields (innerWidth, the hover point) that would be wrong in a grid.
 */
export const DECLARATION_CHART = 'declaration-chart';

/** A chart as a declaration sees it: what every cell shares, nothing of one cell. */
export interface DeclarationChart {
	readonly chartId: string;
	/** The chart's config: what a selection's own-chart rule (`chart:`) names. */
	readonly config: ChartConfig;
	readonly xScaleState: ScaleStateInstance | null | undefined;
	readonly yScaleState: ScaleStateInstance | null | undefined;
	/** The column the x scale reads, when one does (shared scales: the same in every cell). */
	readonly xColumnName: string | null;
	readonly yColumnName: string | null;
	readonly xLabel: string | null | undefined;
	readonly yLabel: string | null | undefined;
	/** A parallel coordinates chart's axes (shared scales), or null. */
	readonly parallelScales: ChartContext['parallelScales'];
	/**
	 * A brush on `axis`, writing filter group `selection`: announces it, with
	 * its window, to the charts following it (ChartScales.registerBrushTarget).
	 * Returns the release.
	 */
	registerBrushTarget(
		axis: 'x' | 'y',
		window: BrushWindow,
		selection?: string
	): (() => void) | undefined;
	/** The color scales the chart's marks color by, one entry per scale (reactive). */
	readonly colorScales: readonly ColorUse[];
}

/**
 * Set by `InCell` around what a cell renders per cell (its overlays): a
 * declaring component placed there (in an `SvgLayer`'s content) would declare
 * once per cell, multiplying in a facet grid.
 */
export const IN_CELL = 'declaration-in-cell';

const warnedInCell = new Set<string>();

/** Whether this component is inside what a cell renders per cell. */
function inCell(): boolean {
	return getContext<boolean | undefined>(IN_CELL) === true;
}

/** The chart this declaration is placed in. Call during component initialisation. */
export function getDeclarationChart(component: string): DeclarationChart {
	if (inCell())
		throw new Error(
			`<${component}> declares itself in a chart: place it as a child of <ChartContainer>, ` +
				'not inside an overlay (an SvgLayer), which every cell renders.'
		);
	const chart = getContext<DeclarationChart | undefined>(DECLARATION_CHART);
	if (!chart)
		throw new Error(
			`<${component}> declares itself in a chart: place it inside a <ChartContainer>.`
		);
	return chart;
}

export class DeclarationRegistry {
	/**
	 * Raw: the list is replaced, never changed in place, and its declarations
	 * must stay the objects that were registered. Deep state would hand them
	 * back as proxies, which a release cannot match against what it registered
	 * (it removed nothing), and the specs' live values are getters either way.
	 */
	declarations = $state.raw<ChartDeclaration[]>([]);
	/**
	 * The same list, plain: what the next one is made from. Never from the state,
	 * which a component being destroyed reads as it was before the update: where one
	 * declaration takes another's place (a {#key}), the new one registers first,
	 * and the old one's release would write back a list without it.
	 */
	#list: ChartDeclaration[] = [];

	register(declaration: ChartDeclaration): () => void {
		this.#set([...this.#list, declaration]);
		return () => this.#set(this.#list.filter((d) => d !== declaration));
	}

	#set(list: ChartDeclaration[]): void {
		this.#list = list;
		this.declarations = list;
	}

	of<K extends DeclarationKind>(kind: K): Specs[K][] {
		const out: Specs[K][] = [];
		for (const d of this.declarations) if (d.kind === kind) out.push(d.spec as Specs[K]);
		return out;
	}

	get axes(): AxisSpec[] {
		return this.of('axis');
	}

	/** Whether the chart leaves an axis out though it is declared (a figure's neighbour says it). Set by the chart. */
	leavesOut: (axis: 'x' | 'y') => boolean = () => false;

	/** Whether a legend is not this chart's to draw: its figure's, or one whose scale the figure waits for. Set by the chart. */
	figureDraws: (legend: LegendDeclaration) => boolean = () => false;

	/** Whether the figure says the pointer's value on this axis, once for its charts. Set by the chart. */
	figureSaysValue: (axis: 'x' | 'y') => boolean = () => false;

	/** Whether this chart is the one that says it. Set by the chart. */
	saysFigureValue: (axis: 'x' | 'y') => boolean = () => false;

	/** Whether the pointer's value is said in this chart's margin: the figure's, or its own `MarginLabel`'s where the figure says none. */
	hasValue(axis: 'x' | 'y'): boolean {
		return (
			this.saysFigureValue(axis) || (this.has('margin-label', axis) && !this.figureSaysValue(axis))
		);
	}

	/** The axes to draw, and to keep room for. One left out still formats its scale's values (`axisFormat`). */
	get drawnAxes(): AxisSpec[] {
		return this.axes.filter((a) => !this.leavesOut(a.side === 'bottom' ? 'x' : 'y'));
	}

	/**
	 * The chart's tickFormat for an axis (its AxisBottom's for x, its
	 * AxisLeft's for y), or null: what its margin label and tooltip format that
	 * axis's values in too. The chart's, not the scale's, which another chart
	 * may share and format otherwise.
	 */
	axisFormat(axis: 'x' | 'y'): TickFormat | null {
		const side = axis === 'x' ? 'bottom' : 'left';
		for (const spec of this.axes) if (spec.side === side && spec.tickFormat) return spec.tickFormat;
		return null;
	}

	get parallel(): ParallelAxesSpec[] {
		return this.of('parallel');
	}

	get frames(): FrameSpec[] {
		return this.of('frame');
	}

	/** Whether the chart declares an overlay of this kind (for `axis`, when given). */
	has(what: OverlayKind, axis?: 'x' | 'y'): boolean {
		return this.of('overlay').some(
			(o) => o.what === what && (!axis || !o.show || o.show === 'both' || o.show === axis)
		);
	}

	/** The overlays each cell draws in `slot`, in draw order (orderOverlays). */
	overlays(slot: OverlaySlot): OverlaySpec[] {
		return orderOverlays(this.of('overlay').filter((o) => o.slot === slot));
	}

	/**
	 * The legends the chart draws at `position`, in registration order. A legend is the
	 * chart's, not a cell's: the chart renders each one once.
	 */
	legends(position: LegendPosition): LegendDeclaration[] {
		const drawn = (l: LegendDeclaration) => l.position === position && !this.figureDraws(l);
		const out: LegendDeclaration[] = [];
		for (const d of this.declarations) {
			if (d.kind === 'legend' && drawn(d.spec)) out.push(d.spec);
		}
		return out;
	}
}

/**
 * Overlays in draw order: by zIndex, and by registration order among equals.
 * Registration order alone is not stable: an overlay in a toggled {#if}
 * registers again at the end. A zIndex is the only guaranteed order. A new
 * array; the specs themselves, so a keyed {#each} keeps each overlay mounted.
 */
export function orderOverlays(overlays: readonly OverlaySpec[]): OverlaySpec[] {
	return overlays
		.map((o, i) => [o, i] as const)
		.sort(([a, i], [b, j]) => a.zIndex - b.zIndex || i - j)
		.map(([o]) => o);
}

/**
 * Declare an SVG overlay in the chart this component is placed in: `snippet`
 * renders in every cell's foreground SVG, in
 * `slot`, with the cell's chart context. `options` may hold getters (it is read
 * on every use). Call during component initialisation.
 */
export function declareOverlay(
	snippet: Snippet<[ChartContext]>,
	options: { readonly slot: OverlaySlot; readonly zIndex?: number } & Pick<
		OverlaySpec,
		'what' | 'show'
	>
): void {
	// Read through the options on every use, so options given as getters over
	// props (SvgLayer's clip and zIndex) move and reorder the overlay live.
	declareInChart('overlay', {
		snippet,
		get slot() {
			return options.slot;
		},
		get zIndex() {
			return options.zIndex ?? 0;
		},
		what: options.what,
		get show() {
			return options.show;
		}
	});
}

/**
 * Declare a legend in the chart this component is placed in: the chart renders
 * `snippet` once, at `options.position` (read on every use, so it may be a
 * getter over a prop). Call during component initialisation.
 */
export function declareLegend(snippet: Snippet, options: Omit<LegendDeclaration, 'snippet'>): void {
	declareInChart('legend', {
		snippet,
		get position() {
			return options.position;
		},
		get inferred() {
			return options.inferred;
		},
		get scale() {
			return options.scale;
		},
		get followsAxis() {
			return options.followsAxis;
		},
		view: options.view
	});
}

/**
 * Declare `spec` in the chart this component is placed in, until the component
 * is destroyed. Call during component initialisation.
 *
 * Outside a chart: a declaration that only declares (an axis, Frame, an
 * overlay) declares nothing and draws nothing, as its SVG ancestor did; one
 * that needs the chart to work (a Toggle: its registrations name the chart)
 * throws, through getDeclarationChart, since it could never do anything there.
 */
export function declareInChart<K extends DeclarationKind>(kind: K, spec: Specs[K]): void {
	// Inside what a cell renders per cell: it would declare once per cell, and
	// each cell would draw every copy. Skipped, with one warning per kind.
	if (inCell()) {
		if (!warnedInCell.has(kind)) {
			warnedInCell.add(kind);
			console.warn(
				`fjader: a ${kind} declared inside an overlay (an SvgLayer) is skipped: every cell ` +
					'renders an overlay, so it would declare once per cell. Place it as a child of ' +
					'<ChartContainer>.'
			);
		}
		return;
	}
	const registry = getContext<DeclarationRegistry | undefined>(DECLARATION_REGISTRY);
	const unregister = registry?.register({ kind, spec } as ChartDeclaration);
	onDestroy(() => unregister?.());
}
