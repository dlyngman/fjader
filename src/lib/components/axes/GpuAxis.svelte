<script lang="ts">
	import { getContext, onDestroy, untrack } from 'svelte';
	import { hasEntered } from '$lib/scales/entered';
	import { guideOrigin } from '$lib/scales/time-origin';
	import { hasDateRows } from '$lib/scales/date-rows';
	import { TimeScaleState } from '$lib/scales/TimeScaleState.svelte';
	import AxisRenderer from '../rendering/AxisRenderer.svelte';
	import { dimsBySelection } from '$lib/components/rendering/activity-reads';
	import { clearTitleOffset, defaultTitleOffset, textWidth } from './axis-title';
	import {
		fitLabels,
		GROUP_COLUMN_GAP,
		GROUP_COLUMN_WIDTH,
		groupToName,
		LABEL_ROW_HEIGHT,
		nameRoom,
		titleWithGroup
	} from './group-row';
	import { columnTitle } from '$lib/scales/ChartScales.svelte';
	import { subBandEdges } from '$lib/gpu/sub-band';
	import { PeriodHold, type PeriodLabel } from './period-hold';
	import { EasedValue } from '$lib/animation/EasedValue';
	import { getGPUContext } from '$lib/gpu';
	import type { AxisSpec, AxisTitle } from './axis-spec';
	import type { TextAtlas, TextStyle } from '$lib/gpu/text/TextAtlas.svelte';
	import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
	import type { ChartContext, ContinuousScaleState, WebGPUCanvasContext } from '$lib/types';
	import { GuideHandoff } from '../guides/guide-handoff.svelte';
	import type { FilterGroupRegistry } from '$lib/query-engine/FilterGroupRegistry.svelte';

	/**
	 * One declared axis (charts/declarations), drawn on the GPU (AxisRenderer).
	 *
	 * What it computes, whenever the axis changes: per tick its position, its
	 * opacity and its label's atlas slot. The same sources the SVG axes read:
	 * a continuous scale's `tickFrame` (live ticks, or two sets crossfading in
	 * place), a band scale's `bandTicks` with each label's opacity (travel and
	 * selection dimming). No DOM: a few numbers per tick, written to the GPU.
	 *
	 * Labels: each distinct string is acquired from the chart's text atlas once
	 * and kept while a tick shows it; a new string draws once the atlas paints
	 * it (its entry is empty until then, which draws nothing), as a new tick's
	 * crossfade starts transparent anyway.
	 */

	interface Props {
		spec: AxisSpec;
	}

	let { spec }: Props = $props();

	const c = getContext<ChartContext>('chart');
	const atlas = getContext<TextAtlas>('text-atlas');
	const canvas = getContext<WebGPUCanvasContext>('webgpu-canvas');
	const filterGroups = getContext<FilterGroupRegistry | undefined>('filter-groups');

	const axis = untrack(() => (spec.side === 'bottom' ? 'x' : 'y'));
	const STYLE: TextStyle = { fontSize: 10, fontWeight: 'normal', fontFamily: null };
	/**
	 * The axes' colour, as the SVG axes drew them, and following it: a theme
	 * switch or a changed custom property reaches the GPU through the atlas's
	 * swatch for it (TextAtlas.watchColor).
	 */
	const AXIS_COLOR = 'var(--fjader-text-secondary, #6b7280)';
	const colorWatch = atlas.watchColor(
		AXIS_COLOR,
		canvas.getCssColor('--fjader-text-secondary', '#6b7280')
	);

	const scale = $derived(axis === 'x' ? c.xScaleState : c.yScaleState);
	/** No mark draws on this axis and no domain is pinned on it: nothing to label. */
	const withoutMarks = $derived(c.axisWithoutMarks?.(axis) ?? false);
	const band = $derived(c.scaleTypes?.[axis] === 'band');
	/**
	 * The labels' formatter: one per set of ticks (tickFormatFor), not a new
	 * closure per frame of a pan, so formatted labels are kept until the ticks
	 * change. Returned as is: wrapping it would make a new function each time.
	 */
	const formatter: (value: unknown) => string = $derived.by(() => {
		// The axis's format, string or function, applied by the scale's
		// formatter, as the chart's tooltip and margin label pass it too
		// (ChartContext.axisFormat): a time axis hands a function the instant,
		// as a Date. Passed, not set on the scale, which charts may share. For as
		// many ticks as are drawn: their step gives the decimals.
		const s = scale;
		// Not on a placeholder (axisWithoutMarks), which is a number axis whatever
		// the one to come is: a date format throws there.
		if (s && !withoutMarks && 'tickFormatFor' in s)
			return (s as ContinuousScaleState).tickFormatFor(spec.ticksNumber, spec.tickFormat) as (
				value: unknown
			) => string;
		return String;
	});

	/** A held period's glide to its tick once the axis rests: critically damped, there in about 150 ms. */
	const GLIDE = { stiffness: 1700, precision: 0.01 };

	/** Whether this is a time axis written in two rows (date-rows.ts). Bottom axis only. */
	const dateRows: boolean = $derived.by(() => {
		const s = scale;
		if (axis !== 'x' || !(s instanceof TimeScaleState)) return false;
		return hasDateRows({
			rows: spec.rows,
			format: s.axisFormat(spec.tickFormat),
			margin: c.margin.bottom,
			titled: spec.title && !!c.xTitle
		});
	});

	// --- Label strings → atlas slots ---

	/** Acquired strings, and whether this pass used each. */
	const held = new Map<string, { slot: number; used: boolean }>();
	/** Formatted strings by value, for the formatter they were made with. */
	let formatted = new Map<unknown, string>();
	let formattedWith: unknown = null;

	function labelOf(value: unknown, format: (value: unknown) => string): string {
		if (formattedWith !== format) {
			formatted = new Map();
			formattedWith = format;
		}
		let s = formatted.get(value);
		if (s === undefined) {
			s = String(format(value));
			if (formatted.size > 4096) formatted.clear();
			formatted.set(value, s);
		}
		return s;
	}

	function slotOf(text: string): number {
		const entry = held.get(text);
		if (entry) {
			entry.used = true;
			return entry.slot;
		}
		const slot = atlas.acquire(text, STYLE);
		held.set(text, { slot, used: true });
		return slot;
	}

	/** Release what this pass did not use; mark the rest unused for the next. */
	function sweep(): void {
		for (const [text, entry] of held) {
			if (!entry.used) {
				atlas.release(entry.slot);
				held.delete(text);
			} else entry.used = false;
		}
	}

	// --- Selection dimming on a band axis, as the SVG labels did ---

	/** The filter groups of the chart's marks that dim: a label dims with them. */
	const groups = $derived.by(() => {
		if (!filterGroups) return [];
		const indices: number[] = [];
		for (const entry of c.config.entries.values()) {
			if (!dimsBySelection(entry.selectionResponse)) continue;
			const index = filterGroups.get(entry.selection).index;
			if (!indices.includes(index)) indices.push(index);
		}
		return indices;
	});

	// --- The row naming the sub-bands of a grouped mark's bands ---

	/** The groups to name: the group's categories by id, and their names. */
	interface GroupNames {
		/** The group's identity key, for its selection's dimming. */
		key: string;
		ids: readonly number[];
		/** Empty until they are known. */
		names: readonly string[];
	}

	/** What the inner row says, as it fits; null texts where it does not, and is not drawn. */
	interface InnerRow {
		key: string;
		ids: readonly number[];
		texts: readonly string[] | null;
	}

	/** The group this axis names, or null for an axis of one row (on the left, column). */
	const namedGroup = $derived(band ? groupToName(c.config, axis, spec.rows, c.isFaceted) : null);

	/** Its names, whatever room there is for them. */
	const groupNames: GroupNames | null = $derived.by(() => {
		const group = namedGroup;
		if (!group) return null;
		const key = group.key!;
		const scaleOf = group.scale;
		const ids = scaleOf?.categoryIds;
		const identity = scaleOf?.identity;
		if (!ids?.length || !identity) return { key, ids: [], names: [] };
		const format = scaleOf!.categoryFormat();
		const names = ids.map((id) => {
			const value = identity.values[id];
			return identity.synthetic.has(id) ? String(value) : format(value);
		});
		return { key, ids, names };
	});

	/**
	 * What each name has room for (nameRoom), or null before the bands are laid
	 * out. From the band's width in whole px: a transition moves it by the frame.
	 */
	const roomForName: number | null = $derived.by(() => {
		const count = groupNames?.ids.length ?? 0;
		if (count === 0 || !scale) return null;
		const size = axis === 'x' ? c.innerWidth : c.innerHeight;
		const bandWidth = Math.floor((scale as BandScaleState).bandwidth(size));
		return bandWidth > 0 ? nameRoom(axis, subBandEdges(0, bandWidth, 1, count)[0]) : null;
	});

	/**
	 * Worked out again only when the names or their room change: beside a left
	 * axis not on a resize, until the names start or stop fitting. Said for the
	 * whole row, so no name stands without its neighbours.
	 */
	const innerRow: InnerRow | null = $derived.by(() => {
		if (!groupNames) return null;
		const { key, ids, names } = groupNames;
		if (roomForName === null) return { key, ids: [], texts: [] };
		return { key, ids, texts: fitLabels(names, roomForName, textWidth) };
	});
	/**
	 * How far the axis's own labels move out for it. By the room kept for it while
	 * it is on its way, and not at all where it does not fit. Beside a left axis
	 * by the widest name, which leaves no hole after short ones.
	 */
	const innerShift: number = $derived.by(() => {
		const inner = innerRow;
		if (!inner?.texts) return 0;
		if (axis === 'x') return LABEL_ROW_HEIGHT;
		if (inner.texts.length === 0) return GROUP_COLUMN_WIDTH;
		return Math.ceil(Math.max(...inner.texts.map(textWidth))) + GROUP_COLUMN_GAP;
	});
	/** Each of its categories' opacity under the selections, reused. */
	const innerOpacity: number[] = [];

	/** Sub-bands a band as the committed ticks name them, and how far that moves the axis's own labels. */
	let subBandCount = $state(0);
	let outerShift = $state(0);

	// --- Per tick, whenever the axis changes ---

	/**
	 * The tick data the renderer has, and a second buffer each pass writes into:
	 * swapped in only when it differs. While a domain animates, the tick frame
	 * is the same values every frame (data values, placed by the scale on the
	 * GPU): no upload, and no allocation per frame. Grown, never shrunk.
	 */
	let ticks = $state(new Float32Array(64));
	let back = new Float32Array(64);
	let count = $state(0);
	let plotSpace = $state(false);
	/**
	 * What the committed ticks' values are counted from, on a time scale (the
	 * axis's own origin near the view, guideOrigin): its renderer draws them
	 * through the scale's params counted from it. Null on any other scale: the
	 * values as they are, through the chart's params.
	 */
	let tickOrigin = $state<number | null>(null);
	/** Each committed tick's label string, and the next pass's: what a frozen layer re-acquires. */
	let texts: string[] = [];
	let backTexts: string[] = [];

	function ensureBack(n: number): Float32Array<ArrayBuffer> {
		if (back.length < n * 4) back = new Float32Array(Math.max(n * 4, back.length * 2));
		return back;
	}

	/** Whether entry i says where the held label before it stands, and is none itself (AxisRenderer). */
	const isHeldPart = (t: Float32Array, i: number) => t[i * 4 + 3] < -2.5;

	/** Swap in `back` (its first n ticks) when it differs from what is drawn. */
	function commitTicks(n: number, plot: boolean, origin: number | null): void {
		let same =
			n === count && plot === plotSpace && origin === tickOrigin && back.length === ticks.length;
		for (let i = 0; same && i < n * 4; i++) {
			const a = back[i];
			const b = ticks[i];
			if (a !== b && !(a !== a && b !== b)) same = false;
		}
		if (same) return;
		const drawn = ticks;
		ticks = back;
		back = drawn.length >= ticks.length ? drawn : new Float32Array(ticks.length);
		count = n;
		plotSpace = plot;
		tickOrigin = origin;
		const drawnTexts = texts;
		texts = backTexts;
		backTexts = drawnTexts;
		backTexts.length = 0;
	}

	/**
	 * The widest label the title has to clear (titleOffset 'auto'): of the
	 * current scale, reset when the scale changes, as the SVG axis measured it.
	 */
	let widest = $state(0);
	let widestScale: unknown = null;
	function measure(text: string, scaleNow: unknown): void {
		if (scaleNow !== widestScale) {
			widestScale = scaleNow;
			widest = 0;
		}
		const w = textWidth(text);
		if (w > widest) widest = w;
	}

	// --- A scale swap hands the axis off (a column switch) ---

	/** What an outgoing axis draws while it fades, and the atlas slots it holds until then. */
	interface FrozenAxis {
		ticks: Float32Array;
		count: number;
		title: AxisTitle | null;
		slots: number[];
	}
	const handoff = new GuideHandoff<FrozenAxis>((f) => {
		for (const slot of f.slots) atlas.release(slot);
	});

	/**
	 * The continuous scale the committed ticks were drawn with. When the
	 * chart's scale for this axis is another one (a column switch: scale
	 * identity is table and column), the axis drawn for the old one is frozen
	 * where it is and fades out, and the new one fades in: a layer handoff, on
	 * the layer fade. Not on the chart's first draw (nothing was drawn), not
	 * to or from a band axis, and not on a pan, zoom or rebin (the scale is
	 * the same one).
	 */
	let drawnWith: ContinuousScaleState | null = null;
	$effect(() => {
		const s = scale;
		const isBand = band;
		untrack(() => {
			const before = drawnWith;
			drawnWith =
				!isBand && s && hasEntered(s) && 'tickFrame' in s ? (s as ContinuousScaleState) : null;
			if (!before || !drawnWith || before === drawnWith || count === 0) return;
			// An incoming axis not shown yet is at alpha 0: nothing to freeze or fade
			// out. It simply takes the newer scale, still waiting for its labels.
			const live = handoff.live;
			if (live.incoming && shownId !== live.id) return;
			handoff.handOff(freeze(before));
		});
	});

	/**
	 * The ticks as drawn, at fixed places: each value as a fraction of the plot
	 * under the domain the old scale drew it with (exact after a pan, on every
	 * continuous kind), its opacity, and its label held again for the fade.
	 */
	function freeze(old: ContinuousScaleState): FrozenAxis {
		const n = count;
		const out = new Float32Array(n * 4);
		const slots: number[] = [];
		const convert = 'scaleDataToScreen' in old;
		const place = (v: number) =>
			plotSpace || !convert
				? v
				: (old as unknown as { scaleDataToScreen(v: number, r: number): number }).scaleDataToScreen(
						v + lastOrigin,
						1
					);
		for (let i = 0; i < n; i++) {
			out[i * 4] = place(ticks[i * 4]);
			if (isHeldPart(ticks, i)) {
				// Where a held label stands: no label of its own.
				for (let k = 1; k < 4; k++) out[i * 4 + k] = ticks[i * 4 + k];
				continue;
			}
			out[i * 4 + 1] = ticks[i * 4 + 1];
			const text = texts[i];
			const slot = text !== undefined ? atlas.acquire(text, STYLE) : -1;
			if (slot >= 0) slots.push(slot);
			out[i * 4 + 2] = slot;
			out[i * 4 + 3] = ticks[i * 4 + 3];
		}
		// The title as it was drawn: by now the live title may be the new column's.
		let frozenTitle: AxisTitle | null = null;
		if (drawnTitle && drawnTitleText) {
			const slot = atlas.acquire(drawnTitleText, STYLE);
			slots.push(slot);
			frozenTitle = { ...drawnTitle, slot };
		}
		return { ticks: out, count: n, title: frozenTitle, slots };
	}

	/** The scale the committed ticks are of: an incoming axis waits for its own. */
	let committedScale = $state.raw<unknown>(null);

	/** The continuous frame and formatter the ticks were last written from. */
	let lastFrame: unknown = null;
	/** The origin the committed ticks' values are less (the axis's own, guideOrigin; 0 off a time scale). */
	let lastOrigin = 0;
	let lastFormat: unknown = null;
	let lastDateRows = false;

	// --- A time axis's periods while it moves (period-hold.ts) ---

	const hold = new PeriodHold();
	/** How far held labels have glided to their ticks. */
	let glide = $state(0);
	const glider = new EasedValue(0, {
		loop: getGPUContext(),
		stiffness: GLIDE.stiffness,
		precision: GLIDE.precision,
		charts: () => [c.chartId],
		write: (value) => (glide = value)
	});
	onDestroy(() => glider.stop());
	/** Bumped when labels are let go: the ticks are written again without them. */
	let released = $state(0);
	let lastReleased = 0;
	const moving = $derived(dateRows && scale instanceof TimeScaleState && scale.moving);

	/** A value's place on the plot as drawn now, a fraction of it. */
	function placeOnPlot(value: number): number {
		const [min, max] = (scale as TimeScaleState).domain.current;
		return (value - min) / (max - min);
	}

	// The axis starts to move: labels gliding go on from where they are. It rests:
	// those away from their ticks glide to them, and are let go. Before the ticks
	// are written, which then hold the labels, or do not.
	let wasMoving = false;
	let holding = $state(false);
	$effect(() => {
		const now = moving;
		untrack(() => {
			if (now === wasMoving) return;
			wasMoving = now;
			if (now) {
				if (hold.active) {
					const [min, max] = (scale as TimeScaleState).domain.current;
					hold.interrupt(glide, placeOnPlot, (at) => min + at * (max - min));
				}
				glider.set(0);
				holding = true;
				released++;
			} else if (dateRows && hold.away(placeOnPlot)) glider.easeTo(1, letGo);
			else letGo();
		});
	});
	function letGo(): void {
		hold.clear();
		holding = false;
		released++;
	}

	$effect(() => {
		const s = scale;
		const isBand = band;
		const n = spec.ticksNumber;
		void formatter;
		// No scale yet, or not entered: no ticks. Cleared, not left: ticks of the
		// scale before (a band axis switched to a numeric one) would otherwise be
		// drawn through the new one.
		if (
			!s ||
			withoutMarks ||
			!c.scaleTypes ||
			(!isBand && (!hasEntered(s) || !('tickFrame' in s)))
		) {
			lastFrame = null;
			untrack(() => {
				sweep();
				commitTicks(0, false, null);
				subBandCount = 0;
				outerShift = 0;
			});
			return;
		}
		if (isBand) {
			lastFrame = null;
			const b = s as BandScaleState;
			const list = b.bandTicks();
			const key = b.identityKey ?? b.sourceField;
			const gs = groups;
			// Tracked: a selection's fade moves label opacities with no change to
			// the ticks, and a morph's frame moves them (one dependency, read once;
			// the per-tick opacities below are read untracked).
			void b.morphFrame;
			// Tracked: the axis's format, and the categories' type, can both change
			// with no change to the ticks.
			const format = b.categoryFormat(spec.tickFormat);
			const inner = innerRow;
			const shift = innerShift;
			const names = inner?.texts ?? [];
			for (let k = 0; k < names.length; k++) {
				innerOpacity[k] = filterGroups?.opacityOfId(inner!.key, gs, inner!.ids[k]) ?? 1;
			}
			const total = list.length * (1 + names.length);
			const out = ensureBack(total);
			for (let i = 0; i < list.length; i++) {
				const tick = list[i];
				const selected = !filterGroups
					? 1
					: b.hasIdentity
						? filterGroups.opacityOfId(key, gs, tick.key)
						: filterGroups.opacityOfValue(key, gs, tick.value);
				out[i * 4] = tick.key;
				out[i * 4 + 1] = selected;
				out[i * 4 + 3] = -1;
			}
			untrack(() => {
				backTexts.length = 0;
				for (let i = 0; i < list.length; i++) {
					out[i * 4 + 1] *= b.tickOpacity(list[i].key);
					const { key: id, value } = list[i];
					// Not through the kept labels, which are by value: a category
					// can have the bucket's name.
					const text = b.isBucket(id) ? String(value) : labelOf(value, format);
					measure(text, s);
					out[i * 4 + 2] = slotOf(text);
					backTexts.push(text);
				}
				// Then each band's sub-bands: at the band's own place, and moved to
				// the sub-band's middle on the GPU, so a reorder and a resize
				// write nothing.
				let at = list.length;
				for (let k = 0; k < names.length; k++) {
					const slot = slotOf(names[k]);
					for (let i = 0; i < list.length; i++, at++) {
						out[at * 4] = out[i * 4];
						// The least visible of the two, as the marks dim (markActivity).
						out[at * 4 + 1] = Math.min(out[i * 4 + 1], innerOpacity[k]);
						out[at * 4 + 2] = slot;
						out[at * 4 + 3] = k;
						backTexts.push(names[k]);
					}
				}
				sweep();
				commitTicks(total, false, null);
				subBandCount = names.length;
				outerShift = shift;
				committedScale = s;
			});
			return;
		}
		const cs = s as ContinuousScaleState;
		const frame = cs.tickFrame(n);
		const crossfading = cs.crossfading;
		const format = formatter;
		const inRows = dateRows;
		const again = released;
		// What a tick's value is sent less: on a time scale an origin of the
		// axis's own near the view as drawn (guideOrigin, which keeps it within 64
		// widths), chosen as the ticks are written; else 0. Read untracked: the
		// ticks are written again whenever the drawn view moves them.
		const time = 'queryOriginNow' in cs;
		const origin = time
			? untrack(() => {
					const [min, max] = cs.domain.current;
					return guideOrigin(lastOrigin, min, max);
				})
			: 0;
		// At rest the same frame is the same ticks (tickFrame): nothing to do on
		// a pan frame that keeps them. A crossfade moves opacities every frame.
		if (
			!crossfading &&
			frame === lastFrame &&
			format === lastFormat &&
			inRows === lastDateRows &&
			again === lastReleased &&
			origin === lastOrigin
		) {
			return;
		}
		lastFrame = frame;
		lastFormat = format;
		lastDateRows = inRows;
		lastReleased = again;
		lastOrigin = origin;
		untrack(() => {
			// The rows are the ticks' at rest: an outgoing one of a crossfade is in none.
			const drawn = inRows ? frame.filter((t) => t.target) : [];
			const rows =
				inRows && cs instanceof TimeScaleState
					? cs.tickRows(
							drawn.map((t) => t.value),
							n,
							cs.axisFormat(spec.tickFormat) as string | null
						)
					: null;
			const write = rows ? (rows.format as (value: unknown) => string) : format;
			const periods = rows?.periods ?? [];
			// Held while the axis moves; not in a crossfade, whose ticks stand still.
			const held = holding && !crossfading;
			if (held) {
				// Another column's labels are not this one's to go on from.
				if (committedScale !== s) hold.clear();
				hold.update(
					periods.map(
						({ tick, text, begins }): PeriodLabel => ({ text, begins, first: drawn[tick].value })
					),
					placeOnPlot
				);
			}
			const out = ensureBack(frame.length + periods.length * 2);
			backTexts.length = 0;
			for (let i = 0; i < frame.length; i++) {
				const t = frame[i];
				const text = labelOf(t.value, write);
				backTexts.push(text);
				if (t.target) measure(text, s);
				out[i * 4] = crossfading ? t.position : t.value - origin;
				out[i * 4 + 1] = t.alpha;
				out[i * 4 + 2] = slotOf(text);
				out[i * 4 + 3] = -1;
			}
			// Then the periods, each a label alone under its first tick.
			let at = frame.length;
			for (const { tick, text } of periods) {
				const t = drawn[tick];
				backTexts.push(text);
				out[at * 4] = crossfading ? t.position : t.value - origin;
				out[at * 4 + 1] = t.alpha;
				out[at * 4 + 2] = slotOf(text);
				out[at * 4 + 3] = -2;
				at++;
				const by = held ? hold.get(text) : undefined;
				if (!by) continue;
				backTexts.push('');
				out[at * 4] = by.anchor - origin;
				out[at * 4 + 1] = by.cap;
				out[at * 4 + 2] = by.begins ? 1 : 0;
				out[at * 4 + 3] = -3;
				at++;
			}
			sweep();
			commitTicks(at, crossfading, time ? origin : null);
			subBandCount = 0;
			outerShift = 0;
			committedScale = s;
		});
	});

	/**
	 * The live incoming layer has faded in: from when its own scale's ticks
	 * are committed (`committedScale`: before that, `ticks` are the old
	 * scale's, already painted) and their labels and title are painted (a
	 * label not painted is not drawn, and its tick waits for it). Then for
	 * good, whatever labels come later. After the tick commit's effect, which
	 * it waits on. Only the live layer is ever waited for: one id.
	 */
	let shownId = $state(-1);
	$effect(() => {
		const live = handoff.live;
		if (!live.incoming || shownId === live.id) return;
		if (committedScale !== scale) return;
		void atlas.paintVersion;
		const n = count;
		const t = ticks;
		const slot = title?.slot ?? -1;
		if (n === 0 && slot < 0) return;
		untrack(() => {
			if (slot >= 0 && !atlas.isRasterized(slot)) return;
			for (let i = 0; i < n; i++) {
				if (isHeldPart(t, i)) continue;
				const label = t[i * 4 + 2];
				if (label >= 0 && !atlas.isRasterized(label)) return;
			}
			shownId = live.id;
		});
	});

	// --- The title ---

	let titleSlot = -1;
	let titleText: string | null = null;
	// The label, else the column the axis shows (ChartScales.xTitle): a title
	// needs no label, so a label is only written to rename the axis. It is
	// display only: sharing is by table and column, or a named group.
	// One that names groups says their column too, whether or not the names fit
	// now: the bands are split by it either way, and a resize does not change it.
	const titleString = $derived.by(() => {
		if (!spec.title) return null;
		const title = axis === 'x' ? c.xTitle : c.yTitle;
		const label = axis === 'x' ? c.xLabel : c.yLabel;
		return titleWithGroup(title, label != null, namedGroup && columnTitle(namedGroup.field));
	});
	const titleSlotNow = $derived.by(() => {
		const text = titleString;
		return untrack(() => {
			if (text === titleText) return titleSlot;
			if (titleSlot >= 0) atlas.release(titleSlot);
			titleText = text;
			titleSlot = text ? atlas.acquire(text, STYLE) : -1;
			return titleSlot;
		});
	});

	const title: AxisTitle | null = $derived.by(() => {
		const slot = titleSlotNow;
		if (slot < 0) return null;
		if (axis === 'x') {
			const mode = spec.titleAnchor === 'start' ? 1 : spec.titleAnchor === 'end' ? 2 : 0;
			// Below both rows, whether or not the inner one fits now: a resize does
			// not move it.
			return { slot, mode, offset: groupNames || dateRows ? 20 + LABEL_ROW_HEIGHT : 20 };
		}
		if (spec.titlePlacement === 'top') return { slot, mode: 4, offset: 10 };
		// Past the column's whole room, as below: a resize does not move it.
		const column = groupNames ? GROUP_COLUMN_WIDTH : 0;
		const offset =
			spec.titleOffset === 'auto'
				? clearTitleOffset(column + widest, c.margin.left)
				: (spec.titleOffset ?? defaultTitleOffset(column, c.margin.left));
		return { slot, mode: 3, offset };
	});

	/**
	 * The title as committed, and its string: what a hand-off freezes. Recorded
	 * after the hand-off's effect, which runs first in a flush and so still sees
	 * the title of the scale before.
	 */
	let drawnTitle: AxisTitle | null = null;
	let drawnTitleText: string | null = null;
	$effect(() => {
		const t = title;
		untrack(() => {
			drawnTitle = t;
			drawnTitleText = titleText;
		});
	});

	onDestroy(() => {
		handoff.destroy();
		for (const entry of held.values()) atlas.release(entry.slot);
		held.clear();
		if (titleSlot >= 0) atlas.release(titleSlot);
		atlas.unwatchColor(colorWatch);
	});
</script>

{#if c.isReady && c.scaleTypes && !withoutMarks}
	<!-- One invocation for live and frozen alike: a layer frozen on a hand-off keeps its component and renderer. -->
	{#each handoff.layers as layer (layer.id)}
		<AxisRenderer
			{axis}
			ticks={layer.frozen ? layer.frozen.ticks : ticks}
			count={layer.frozen ? layer.frozen.count : count}
			plotSpace={layer.frozen ? true : plotSpace}
			origin={layer.frozen ? null : tickOrigin}
			title={layer.frozen ? layer.frozen.title : title}
			subBandCount={layer.frozen ? 0 : subBandCount}
			outerShift={layer.frozen ? 0 : outerShift}
			glide={layer.frozen ? 0 : glide}
			color={colorWatch.rgba}
			fadeFrom={layer.incoming ? 0 : 1}
			fadeTo={layer.frozen ? 0 : !layer.incoming || shownId === layer.id ? 1 : 0}
			onFaded={layer.frozen ? () => handoff.faded(layer.id) : undefined}
		/>
	{/each}
{/if}
