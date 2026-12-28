import { onDestroy, getContext, setContext } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import {
	alignedMargins,
	figureRects,
	naturalHeight,
	type FigureNode,
	type FigureRect,
	type Track
} from '$lib/layout/figure-layout';
import type { Margin } from '$lib/types';

/** Context key: the figure, row or column a chart is a child of. */
export const FIGURE_GROUP = 'fjader-figure-group';

/** Between a figure's charts, px, unless it says otherwise. */
export const FIGURE_GAP = 8;

/** Where its figure put a chart, and the margins that line its plot up (null: a facet grid's). */
export interface PlacedChart {
	rect: FigureRect;
	margin: Margin | null;
}

/** A child of a group: a chart, or a group. It is laid out once its element is on the page. */
abstract class FigureChild {
	/** Where it is on the page: its place among its group's children. */
	element = $state.raw<Element | null>(null);
	abstract readonly node: FigureNode<ChartSlot>;
}

/** A chart's place in its figure. */
export class ChartSlot extends FigureChild {
	readonly node: FigureNode<ChartSlot> = { kind: 'chart', id: this };
	readonly #group: FigureGroup;
	/** The margins the chart needs by itself, or null: it lines up with none. */
	readonly asked: () => Margin | null;

	constructor(group: FigureGroup, asked: () => Margin | null) {
		super();
		this.#group = group;
		this.asked = asked;
	}

	/** Null until the figure has a size. */
	get placed(): PlacedChart | null {
		return this.#group.figure.placedOf(this);
	}

	attach: Attachment = (element) => {
		this.element = element;
		return () => (this.element = null);
	};

	remove = (): void => this.#group.remove(this);
}

/** What lays a group's children out, from its component's props. */
export interface GroupProps {
	/** Children a row; null: all of them. */
	columns: () => number | null;
	widths?: () => readonly Track[] | undefined;
	heights?: () => readonly Track[] | undefined;
	/** Undefined: its parent's. */
	gap: () => number | undefined;
}

/**
 * The children of a figure, a row or a column, in the order they are on the
 * page. Not the order they were made in: a keyed `{#each}` that reorders moves
 * their elements and tells nobody, so the group's own element is watched.
 */
export class FigureGroup extends FigureChild {
	readonly figure: FigureState;
	readonly #parent: FigureGroup | null;
	readonly #props: GroupProps;
	#children = $state.raw<readonly FigureChild[]>([]);
	/**
	 * The same, plain: what the next one is made from. A component being
	 * destroyed reads state as it was before the update, and would write back a
	 * list without the one that took its place (DeclarationRegistry has it too).
	 */
	#list: readonly FigureChild[] = [];
	/** Bumped when the group's element gains, loses or moves a child element. */
	#moved = $state(0);

	constructor(figure: FigureState | null, parent: FigureGroup | null, props: GroupProps) {
		super();
		this.figure = figure ?? parent!.figure;
		this.#parent = parent;
		this.#props = props;
	}

	readonly #ordered = $derived.by(() => {
		void this.#moved;
		return this.#children.filter((c) => c.element !== null).sort((a, b) => inPageOrder(a, b));
	});

	get gap(): number {
		return this.#props.gap() ?? this.#parent?.gap ?? FIGURE_GAP;
	}

	readonly node: FigureNode<ChartSlot> = $derived.by(() => {
		const children = this.#ordered.map((c) => c.node);
		return {
			kind: 'grid',
			columns: this.#props.columns() ?? Math.max(1, children.length),
			children,
			widths: this.#props.widths?.(),
			heights: this.#props.heights?.(),
			gap: this.gap
		};
	});

	addChart(asked: () => Margin | null): ChartSlot {
		const slot = new ChartSlot(this, asked);
		this.add(slot);
		return slot;
	}

	add(child: FigureChild): void {
		this.#set([...this.#list, child]);
	}

	remove(child: FigureChild): void {
		this.#set(this.#list.filter((c) => c !== child));
	}

	#set(list: readonly FigureChild[]): void {
		this.#list = list;
		this.#children = list;
	}

	/** Its own children alone, not what changes inside a chart. */
	attach: Attachment = (element) => {
		this.element = element;
		const observer = new MutationObserver(() => this.#moved++);
		observer.observe(element, { childList: true });
		return () => {
			observer.disconnect();
			this.element = null;
		};
	};
}

function inPageOrder(a: FigureChild, b: FigureChild): number {
	const position = a.element!.compareDocumentPosition(b.element!);
	return position & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
}

/** A figure: the size it has, its charts' rectangles in it, and their lined-up margins. */
export class FigureState {
	width = $state(0);
	height = $state(0);
	readonly root: FigureGroup;

	constructor(props: GroupProps) {
		this.root = new FigureGroup(this, null, props);
	}

	/** Its height when it is given none. */
	readonly naturalHeight = $derived.by(() => naturalHeight(this.root.node));

	readonly #placed: ReadonlyMap<ChartSlot, PlacedChart> = $derived.by(() => {
		const placed = new Map<ChartSlot, PlacedChart>();
		if (!(this.width > 0 && this.height > 0)) return placed;
		const rects = figureRects(this.root.node, this.width, this.height);
		const asked = new Map<ChartSlot, Margin>();
		for (const slot of rects.keys()) {
			const margin = slot.asked();
			if (margin) asked.set(slot, margin);
		}
		const margins = alignedMargins(rects, asked);
		for (const [slot, rect] of rects) placed.set(slot, { rect, margin: margins.get(slot) ?? null });
		return placed;
	});

	placedOf(slot: ChartSlot): PlacedChart | null {
		return this.#placed.get(slot) ?? null;
	}
}

/** A `<Row>` or `<Col>`: a group in the one it is placed in, or null outside a figure, with a warning. */
export function nestGroup(name: string, props: GroupProps): FigureGroup | null {
	const parent = getContext<FigureGroup | undefined>(FIGURE_GROUP);
	if (!parent) {
		console.warn(
			`[fjader] <${name}> lays charts out inside a <Figure>; outside one it does nothing.`
		);
		return null;
	}
	const group = new FigureGroup(null, parent, props);
	parent.add(group);
	onDestroy(() => parent.remove(group));
	setContext(FIGURE_GROUP, group);
	return group;
}
