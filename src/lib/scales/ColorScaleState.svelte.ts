// src/lib/scales/ColorScaleState.svelte.ts
import { f32ForGpu } from '$lib/gpu/f32-fallback';
import { scaleOrdinal } from 'd3-scale';
import type { ScaleOrdinal } from 'd3-scale';
import {
	createD3Scale,
	createInterpolatorScale,
	getInterpolator,
	getOrdinalColors,
	sampleSchemeColors,
	sampleInterpolator,
	interpolateStops,
	isDynamicCssColor,
	bakeGradient,
	bakeInterpolator,
	bakePalette,
	getSchemeType,
	parseColorToRGBA,
	resolveColorScaleTypes,
	isTransformType,
	transformTypeToGPU,
	applyTransform,
	colorScaleTicks
} from './color-utils';
import type { RGBA, D3ColorScale, Interpolator } from './color-utils';
import type { SchemeSource } from './ThemeColors.svelte';
import { interpolateViridis } from 'd3-scale-chromatic';
import type { DimValue, FieldIdentity } from '$lib/query-engine/categorical-identity';
import { categoryFormatter } from './category-format';
import type { ColorDomainValue, ColorScaleType, ColorTransformType } from '$lib/types';
import type { ScaleRegistry } from './ScaleRegistry.svelte';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import { COLOR_RAMP_RESOLUTION } from '$lib/gpu/ColorScaleShaderLib';
import {
	COLOR_CONFIG_BYTES,
	COLOR_CONFIG_GROUP_SLOT_BASE_OFFSET,
	COLOR_CONFIG_SLOT_BASE_OFFSET,
	NO_SLOT_TABLE,
	NULL_COLOR_RANK,
	OTHER_COLOR_RANK
} from '$lib/gpu/ColorScaleShaderLib';
import { DEFAULT_MISSING_COLOR, THEME_SCHEME } from './theme';
import type { SlotSource } from '$lib/gpu/identity-slot-packing';
import type { GroupBlock } from '$lib/gpu/scale-resources';
import { countScaleRead, READ_COLOR } from './debug/scale-reads.svelte';

interface ColorScaleConfig {
	field: string;
	scheme?: string;
	type?: ColorScaleType;
	domain?: (string | number)[];
	reverse?: boolean;
	midpoint?: number;
	constant?: number; // symlog constant C (default 1)
	exponent?: number; // pow exponent (default 1)
	/** Explicit palette colours, in place of the scheme's. */
	range?: readonly string[] | null;
	/** Values pinned to palette positions: pinnedDomain[i] draws range[i]. */
	pinnedDomain?: readonly ColorDomainValue[] | null;
	/** The scheme is the theme's default for the type, not one a mark named: a type change takes the new type's. */
	schemeIsDefault?: boolean;
}

const NO_COLORS: readonly string[] = [];

interface ColorConfigParams {
	type: number;
	rampOffset?: number;
	paletteOffset?: number;
	paletteSize?: number;
	domainMin?: number;
	domainMax?: number;
	transformType?: number;
	transformParam?: number;
	/** Base into the shared identity slot table, or NO_SLOT_TABLE. */
	slotBase?: number;
}

/**
 * Reactive state for a GPU-backed color scale.
 *
 * Handles both continuous (sequential, diverging, cyclical) and discrete (ordinal) scales.
 * Manages GPU slot allocation and buffer uploads.
 */
export class ColorScaleState {
	// Identity
	#field: string;
	#registry: ScaleRegistry;
	#gpuCoordinator: GPUCoordinator | null;
	#id: string = crypto.randomUUID();

	// GPU slot indices (allocated from registry)
	#configSlot: number = -1;
	#rampSlot: number = -1; // Used by continuous scales
	#paletteSlot: number = -1; // Used by ordinal scales

	// Scale configuration (scheme is reactive so legends re-render on scheme change)
	#scheme: string = $state('');
	#scaleType: ColorScaleType = $state('sequential');
	#renderType: 'ordinal' | 'sequential' | 'diverging' | 'cyclical' = 'sequential';
	#transformType: ColorTransformType = 'linear';
	#reverse: boolean;
	#midpoint: number | undefined; // For diverging scales
	#constant: number; // symlog C parameter
	#exponent: number; // pow exponent

	// Reactive state
	domain: (string | number)[] = $state([]);
	ready: boolean = $state(false);

	// Bumped on any visual-config change (transform type, constant, exponent, scheme).
	// Legend components read this to know when to re-render the gradient.
	/** Bumped on any visual-config change. Read through the accessor, which the measuring counter sees (debug/scale-reads). */
	#version = $state(0);
	get _version(): number {
		countScaleRead(READ_COLOR);
		return this.#version;
	}
	set _version(value: number) {
		this.#version = value;
	}

	// D3 scale instance (for legends and CPU lookups)
	#d3Scale: D3ColorScale | null = null;

	// Ordinal category mapping (string -> 0-based index, -1 = null/unknown)
	/**
	 * value -> position in the domain, built on demand.
	 *
	 * Only one path reads it: an ordinal channel arriving as raw values rather
	 * than dim ids. That is the degraded case — a field no dim could be built
	 * for, or the window before identity lands — because an ordinary ordinal
	 * colour channel selects its dim's id column and reaches the GPU as a
	 * Float32Array that is handed straight through. Building it eagerly meant
	 * walking the domain on every palette upload to fill a map that, with
	 * identity present, nothing would ever read.
	 *
	 * Keyed on the domain ARRAY rather than a version counter, so it cannot
	 * miss a change: every writer of the domain assigns a fresh array, which
	 * the constructor now does too, so a reference comparison is exact.
	 */
	#categoryMap: Map<string | number, number> | null = null;
	#categoryMapFor: (string | number)[] | null = null;
	/**
	 * The engine's id <-> value bijection for this scale's field (step 3b).
	 * A live reference, never a copy — the dim appends when a second table
	 * registers the same field.
	 */
	#identity: FieldIdentity | null = null;
	/**
	 * id -> palette rank, ASSIGNED ONCE AND NEVER REASSIGNED.
	 *
	 * Not the position in the current domain, which is what the CASE encoded and
	 * what makes a colour move when its neighbours come and go. A category that
	 * is filtered out keeps its rank reserved, so when it returns it returns in
	 * the same colour. That is the whole point: a legend that reshuffles on
	 * every filter is worse than a gap in the palette.
	 *
	 * Ranks are handed out in domain order on first sight, so an untouched chart
	 * still gets palette colours 0, 1, 2... in order. Churn leaves gaps, and
	 * enough churn walks past the palette's 32 entries and wraps — the same wrap
	 * a chart with more than 32 categories already gets, reached sooner.
	 *
	 * Cleared only when identity itself is replaced (a data reload), where ids
	 * stop meaning anything and holding colours to them would be wrong.
	 */
	#paletteRank: Map<number, number> = new Map();
	/**
	 * Explicit palette colours (`range` on the colour prop), or null for the
	 * scheme's. Ordinal only.
	 */
	#range: readonly string[] | null = null;
	/**
	 * Values pinned to palette positions (`domain` on the colour prop): value i
	 * takes rank i, in place of its position in the sorted domain. Values outside
	 * it draw the null colour. Null when ranks follow the domain, the default.
	 */
	#pinned: readonly ColorDomainValue[] | null = null;
	/**
	 * The type the scale was given (the field's: ordinal for a text column,
	 * sequential for a numeric one), or null. See #typeFor.
	 */
	#declaredType: ColorScaleType | null = null;
	/**
	 * Whether the scheme is the theme's default for the type (no mark named
	 * one): a type change then takes the new type's default (a diverging
	 * scale, the diverging ramp). A scheme a mark names (setScheme) stays.
	 */
	#schemeIsDefault = false;

	/**
	 * A scale's type from the one it was given and its scheme, when it is made
	 * and when its scheme changes: one rule for both. A categorical field stays
	 * categorical whatever its scheme (`blues` on levels samples the ramp), and
	 * a transform type (log, symlog, sqrt, pow) is kept, its render type taken
	 * from the scheme (resolveColorScaleTypes); otherwise the scheme's own type
	 * wins (a numeric field given `rdbu` is diverging, with its midpoint), else
	 * the given type, else sequential.
	 */
	static #typeFor(
		declared: ColorScaleType | null,
		schemeType: ColorScaleType | null
	): ColorScaleType {
		if (
			declared === 'ordinal' ||
			declared === 'log' ||
			declared === 'symlog' ||
			declared === 'sqrt' ||
			declared === 'pow'
		) {
			return declared;
		}
		return schemeType || declared || 'sequential';
	}

	/**
	 * What scheme `name` stands for: a theme's palette or ramp (the defaults,
	 * THEME_SCHEME, and the theme's named schemes), else a built-in scheme.
	 */
	#lookup(name: string): SchemeSource {
		return this.#registry.themeColors?.scheme(name) ?? { builtin: name };
	}

	/** The type of scheme `name`, a theme's included; null for a named palette or an unknown name. */
	#schemeTypeOf(name: string): 'ordinal' | 'sequential' | 'diverging' | 'cyclical' | null {
		const source = this.#lookup(name);
		return 'builtin' in source ? getSchemeType(source.builtin) : source.type;
	}

	/** Colours as d3 and the GPU read them: a theme's light-dark() and var() resolved for the page. */
	#resolve(colors: readonly string[]): readonly string[] {
		return this.#registry.themeColors?.resolveList(colors) ?? colors;
	}

	/**
	 * The scheme's ramp, reversed if the scale is: a built-in interpolator, or
	 * one through a theme's stops, resolved. What both the GPU ramp and the CPU
	 * scale (legend, tooltip) are built from, so they agree through a theme
	 * switch.
	 */
	#interpolator(): Interpolator {
		const source = this.#lookup(this.#scheme);
		let interpolator =
			'builtin' in source
				? getInterpolator(source.builtin)
				: interpolateStops(this.#resolve(source.colors));
		if (!interpolator) {
			console.warn(`Unknown scheme: ${this.#scheme}, falling back to viridis`);
			interpolator = interpolateViridis;
		}
		if (!this.#reverse) return interpolator;
		const forward = interpolator;
		return (t: number) => forward(1 - t);
	}
	#nextRank = 0;
	/**
	 * Where this field's colours start in its palette: the ranks of the fields
	 * declared before it on the same palette (ScaleRegistry.#assignColorBases),
	 * so two legends for different fields don't use the same colours for
	 * different meanings. 0 for a field that takes no part.
	 */
	#rankBase = 0;
	/**
	 * id -> rank as a dense array, packed into the shared identity slot table so
	 * the fragment shader can resolve a channel id to a palette index. -1 for an
	 * id this scale has never ranked.
	 *
	 * Ranks do not animate, so both ends of the "transition" are the same table
	 * at t = 1. `version` is bumped on every rebuild; the packer uploads only on
	 * a change.
	 */
	#slots = { count: 0, from: new Float32Array(0), to: new Float32Array(0), t: 1, version: 0 };

	/**
	 * Read by the packer every frame. The rank table covers the ids the field had
	 * when it was built, and the field's identity grows in place: another table
	 * appends categories, and a chart acquiring an Other bucket appends its id,
	 * any chart, since this scale is shared per field. An id past the table's end
	 * reads as unranked and draws transparent, so a grown identity rebuilds it
	 * here, once per growth.
	 */
	get slots(): SlotSource {
		const identity = this.#identity;
		if (identity?.present && identity.version !== this.#ranksVersion) this.#refreshRanks();
		return this.#slots;
	}
	/** The identity version the rank table was last built from. */
	#ranksVersion = -1;
	/**
	 * Bumped whenever the ranks change, so a reader of getColor (a legend's
	 * swatches) re-reads once identity lands. The ranks are a plain Map, and the
	 * domain usually arrives first: without this a legend kept the colours it
	 * computed before there were ranks.
	 */
	#ranksRevision = $state(0);

	/**
	 * Reactive: changes whenever the palette ranks are rebuilt, which is also when
	 * identity is adopted. A reader of `identityKey` or `getColor` in a derived
	 * reads this to re-run then.
	 */
	get ranksRevision(): number {
		return this.#ranksRevision;
	}
	/**
	 * Where this scale's block sits in the shared identity slot table. Assigned
	 * by the coordinator's packer.
	 *
	 * -1 until the packer has placed this scale. That is not a base the packer
	 * can hand out — the offsets it assigns are the empty block or a real one,
	 * never negative — so it reads unambiguously as "never received one", which
	 * is what `setSlotBase` leans on below.
	 */
	#slotBase: number = -1;

	/**
	 * Called by the packer when this scale's block moves, and told its own base
	 * rather than having it written into its config from outside.
	 *
	 * The config is uploaded when the scale changes, while the base can move on
	 * any frame a neighbouring scale resizes — so the two cannot be one write,
	 * and this patches the four bytes that moved. The offset belongs to
	 * ColorScaleShaderLib, which declares the struct; nothing here or in the
	 * coordinator restates it.
	 *
	 * SKIPS AN UNCHANGED BASE, which is what keeps a static chart from writing
	 * anything: the packer calls this every frame. The comparison is against
	 * this instance's own field, and that is the point. A chart that unmounts
	 * and remounts is rebuilt, and the new object carries the same scale id —
	 * the packer, a deterministic running sum over the same scales, hands that
	 * id the same base. A cache keyed on the ID would say "already delivered"
	 * and skip an instance that had never received one, leaving #slotBase at -1,
	 * which #buildColorConfig writes as NO_SLOT_TABLE: the shader then reads the
	 * channel's DIM ID as a palette index — wrong colours, silently, and
	 * disagreeing with the CPU legend. A fresh instance starts at -1 and so
	 * cannot match, which makes that unrepresentable rather than guarded.
	 */
	setSlotBase(base: number): void {
		if (this.#slotBase === base) return;
		this.#slotBase = base;
		// Before the scale has a config slot there is nothing to patch; whichever
		// upload path claims one writes the base with the rest of the struct.
		if (this.#configSlot >= 0) {
			this.#gpuCoordinator?.writeColorConfigSlotBase(this.#configSlot, this.#configSlotBase);
		}
	}

	/**
	 * The slot base the config carries: this scale's block while its channel
	 * carries ids, NO_SLOT_TABLE while it carries palette indices. The one rule
	 * for both writers (setSlotBase's patch and the full upload), so which wrote
	 * last cannot change what the GPU reads.
	 */
	get #configSlotBase(): number {
		return this.hasIdentity && this.#slotBase >= 0 ? this.#slotBase : NO_SLOT_TABLE;
	}

	// --- Sub-band slots (gpu/sub-band.ts) ---
	//
	// Where each category's sub-band is, for marks grouped by this field: its
	// place in `categoryIds`. Not the palette ranks above, which give NULL and
	// every Other bucket no place and start at the field's place in a shared
	// palette. A block of its own in the slot table, packed only while a mark
	// groups by the field.

	/** The marks grouped by this scale's field. */
	#groupUsers = 0;
	#groupSlots = { count: 0, from: new Float32Array(0), to: new Float32Array(0), t: 1, version: 0 };
	/** Where the packer placed the block; -1: nowhere, not yet or no more. */
	#groupSlotBase = -1;
	#groupVersion = 0;
	readonly #groupBlock: GroupBlock = {
		id: `${this.#id}:group`,
		slots: this.#groupSlots,
		setSlotBase: (base) => this.#setGroupSlotBase(base)
	};

	/** The block, for the packer; null while no mark groups by the field. */
	get groupBlock(): GroupBlock | null {
		return this.#groupUsers > 0 ? this.#groupBlock : null;
	}

	/**
	 * Moves when what a grouped row reads does, its slots or where they are.
	 * Plain: read in the frame, by what keeps rows it placed (DotsCull).
	 */
	get groupVersion(): number {
		return this.#groupVersion;
	}

	/** A mark is grouped by this scale's field, until the returned call. */
	holdGroupSlots(): () => void {
		if (this.#groupUsers++ === 0) this.#refreshGroupSlots();
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			// Its space may be another scale's from the next pack on.
			if (--this.#groupUsers === 0) this.#setGroupSlotBase(-1);
		};
	}

	/** Each category's slot by its id, -1 for one not in `categoryIds` (an id not shown). */
	#refreshGroupSlots(): void {
		if (this.#groupUsers === 0) return;
		const identity = this.#identity;
		const table = new Float32Array(identity?.present ? identity.values.length : 0).fill(-1);
		if (table.length > 0) this.#idsInOrder(identity!).forEach((id, slot) => (table[id] = slot));
		const slots = this.#groupSlots;
		slots.from = table;
		slots.to = table;
		slots.count = table.length;
		slots.version++;
		this.#groupVersion++;
	}

	/** As setSlotBase: the packer calls this every frame, and an unchanged base writes nothing. */
	#setGroupSlotBase(base: number): void {
		if (this.#groupSlotBase === base) return;
		this.#groupSlotBase = base;
		this.#groupVersion++;
		// Destroyed, its config slot may be another scale's.
		if (this.#configSlot >= 0 && !this.#destroyed) {
			this.#gpuCoordinator?.writeColorConfigSlotBase(
				this.#configSlot,
				this.#configGroupSlotBase,
				COLOR_CONFIG_GROUP_SLOT_BASE_OFFSET
			);
		}
	}

	get #configGroupSlotBase(): number {
		return this.#groupSlotBase >= 0 ? this.#groupSlotBase : NO_SLOT_TABLE;
	}

	// ViewManager integration - tracks tables this scale has registered columns for

	constructor(
		config: ColorScaleConfig,
		registry: ScaleRegistry,
		gpuCoordinator: GPUCoordinator | null
	) {
		this.#field = config.field;
		this.#scheme = config.scheme || 'viridis';
		this.#schemeIsDefault = config.schemeIsDefault ?? !config.scheme;
		this.#reverse = config.reverse ?? false;
		this.#midpoint = config.midpoint;
		this.#constant = config.constant ?? 1;
		this.#exponent = config.exponent ?? 1;
		this.#range = config.range?.length ? [...config.range] : null;
		this.#pinned = config.pinnedDomain?.length ? [...config.pinnedDomain] : null;
		this.#registry = registry;
		this.#gpuCoordinator = gpuCoordinator;

		this.#declaredType = config.type ?? null;
		const schemeType = this.#schemeTypeOf(this.#scheme);
		this.#scaleType = ColorScaleState.#typeFor(this.#declaredType, schemeType);

		// Resolve into render type (ramp vs palette) + transform type (normalization math)
		const resolved = resolveColorScaleTypes(this.#scaleType, this.#scheme, schemeType);
		this.#renderType = resolved.renderType;
		this.#transformType = resolved.transformType;

		// Set initial domain
		// Copied, not adopted: the domain array's identity is what #categoryMap
		// keys its cache on, so it has to be ours to promise it changes only
		// when the domain does.
		this.domain = config.domain ? [...config.domain] : [];

		// Allocate GPU slots
		this.#allocateSlots();

		// Initial GPU upload (if domain is ready)
		if (this.domain.length > 0) {
			this.#uploadToGPU();
		}
	}

	// ============================================================
	// GETTERS
	// ============================================================

	get field(): string {
		return this.#field;
	}

	/**
	 * The identity key of the dim this scale adopted, or null before it has one.
	 * Selection activity is kept per identity key, so this is what the packer
	 * points the scale's block at.
	 */
	get identityKey(): string | null {
		// Only while the channel carries ids: a key without them would route a
		// mark to dim by activity the shader cannot read.
		return this.hasIdentity ? this.#identity!.key || null : null;
	}

	get scheme(): string {
		return this.#scheme;
	}

	get scaleType(): ColorScaleType {
		return this.#scaleType;
	}

	get isOrdinal(): boolean {
		return this.#renderType === 'ordinal';
	}

	get isContinuous(): boolean {
		return this.#renderType !== 'ordinal';
	}

	/**
	 * GPU slot information for registry cleanup.
	 */
	get gpuSlots(): { configSlot: number; rampSlot: number; paletteSlot: number } {
		return {
			configSlot: this.#configSlot,
			rampSlot: this.#rampSlot,
			paletteSlot: this.#paletteSlot
		};
	}

	/**
	 * The config slot index (used by marks for colorScaleIndex).
	 */
	get gpuIndex(): number {
		return this.#configSlot;
	}

	/**
	 * D3 scale for legends and CPU-side color lookups.
	 */
	get d3Scale(): D3ColorScale | null {
		return this.#d3Scale;
	}

	/**
	 * The id the coordinator tracks this scale by, as it does every scale.
	 *
	 * Tracking is what puts the scale in front of the identity slot packer
	 * (see tracked-scales.ts). Without an id, its rank table and selection
	 * activity were never packed: the shader read the channel's dim id as a
	 * palette index, and selection dimming had nothing to read.
	 */
	get id(): string {
		return this.#id;
	}

	// ============================================================
	// SLOT ALLOCATION
	// ============================================================

	#allocateSlots(): void {
		// Always need a config slot
		this.#configSlot = this.#registry.allocateColorSlot();

		// Allocate type-specific slot
		if (this.isOrdinal) {
			this.#paletteSlot = this.#registry.allocatePaletteSlot();
		} else {
			this.#rampSlot = this.#registry.allocateRampSlot();
		}
	}

	/**
	 * Swap slots when changing between ordinal and continuous.
	 */
	#swapSlots(newTypeIsOrdinal: boolean): void {
		if (newTypeIsOrdinal) {
			this.#registry.releaseRampSlot(this.#rampSlot);
			this.#rampSlot = -1;
			this.#paletteSlot = this.#registry.allocatePaletteSlot();
		} else {
			this.#registry.releasePaletteSlot(this.#paletteSlot);
			this.#paletteSlot = -1;
			this.#rampSlot = this.#registry.allocateRampSlot();
		}
	}

	// ============================================================
	// DATA PROCESSING (Required by Marks)
	// ============================================================

	/**
	 * Converts raw data into GPU-ready values.
	 * - Ordinal: string -> 0-based index (-1 = null/unknown, 0+ = categories)
	 * - Continuous: number -> f32 value (pass-through)
	 *
	 * Fast path: If data is already a Float32Array (from ViewManager-derived view),
	 * returns it directly without processing.
	 */
	processDataForGPU(data: (string | number | null)[] | ArrayLike<number>): Float32Array | null {
		// Fast path: already Float32Array from derived view (zero-copy)
		if (data instanceof Float32Array) {
			return data;
		}

		if (this.isOrdinal) {
			if (this.hasIdentity) {
				// The query selects the id column CAST to REAL, so this arrives as
				// a Float32Array and returns above. Reaching here with raw values
				// means something upstream stopped selecting it — and mapping them
				// to domain positions would hand the shader positions where it
				// expects ids, which it would resolve as some other category's
				// rank rather than fail.
				console.error(
					`[ColorScaleState] "${this.#field}" has identity but received raw category ` +
						`values; the query should select its __dplot_*_idx column. Colours will be wrong.`
				);
			}
			const positions = this.#categoryPositions();
			const indices = new Float32Array(data.length);
			for (let i = 0; i < data.length; i++) {
				const val = data[i];
				// -1 = null/unknown, 0+ = valid categories (matches ViewManager convention)
				indices[i] = val == null ? -1 : (positions.get(val) ?? -1);
			}
			return indices;
		}

		// Continuous: a colour channel is cast to REAL in the query, and returned
		// above. Anything else is refused, and said.
		return f32ForGpu(data as ArrayLike<number>, `colour:${this.#field}`);
	}

	// ============================================================
	// GPU UPLOAD
	// ============================================================

	/**
	 * Domain clamped to valid values for the current transform.
	 * Log requires strictly positive bounds; other transforms pass through.
	 * The raw `domain` is preserved so the legend can show the full data range
	 * (with nullColor for out-of-domain values).
	 */
	#effectiveDomain(): number[] {
		const lo = this.domain[0] as number;
		const hi = this.domain[this.domain.length - 1] as number;
		if (this.#transformType === 'log') {
			const LOG_CLAMP = 1e-6;
			return [Math.max(lo, LOG_CLAMP), Math.max(hi, LOG_CLAMP)];
		}
		return [lo, hi];
	}

	#uploadToGPU(): void {
		// A destroyed scale's slots may already belong to another scale: a late
		// upload (identity landing after the chart unmounted) would overwrite them.
		if (this.#destroyed) return;
		if (!this.#gpuCoordinator) {
			console.warn('[ColorScaleState] No GPU coordinator, skipping upload');
			return;
		}

		if (this.domain.length === 0) {
			return;
		}

		if (this.isOrdinal) {
			// Ordinal: D3 scale needs the full categorical domain (strings).
			// effectiveDomain is only meaningful for continuous scales.
			//
			// The ranks have to be refreshed BEFORE this, because the CPU scale
			// is built to agree with them: d3's scaleOrdinal assigns colours by
			// position in its domain, and once a category's rank has outlived a
			// disappearance its rank and its domain position differ. Left alone,
			// the legend and the tooltip swatch would show one colour while the
			// GPU drew another — the two disagreeing quietly, on exactly the
			// charts the stable rank exists for.
			this.#refreshRanks();
			const source = this.#lookup(this.#scheme);
			this.#d3Scale = this.#hasRanks()
				? this.#buildRankedOrdinalScale()
				: this.#range ||
					  this.#pinned ||
					  !('builtin' in source) ||
					  getSchemeType(source.builtin) !== 'ordinal'
					? this.#buildExplicitOrdinalScale()
					: createD3Scale(source.builtin, this.domain as number[], { reverse: this.#reverse });
			this.#uploadOrdinal();
		} else {
			const effectiveDomain = this.#effectiveDomain();
			this.#d3Scale = createInterpolatorScale(
				this.#interpolator(),
				this.#renderType === 'diverging',
				effectiveDomain,
				{
					midpoint: this.#midpoint,
					transform: this.#scaleType,
					constant: this.#constant,
					exponent: this.#exponent
				}
			);
			this.#uploadContinuous(effectiveDomain);
		}

		this.ready = true;
	}

	#uploadContinuous(effectiveDomain: number[]): void {
		const hasTransform = this.#transformType !== 'linear';
		const isDiverging = this.#renderType === 'diverging';

		let rampData: Float32Array;

		if (hasTransform && !isDiverging) {
			// Non-linear sequential/cyclical: bake from raw interpolator so the ramp
			// is linearly spaced in color space.  The GPU shader applies the transform
			// to normalize data values before indexing into this ramp.
			rampData = bakeInterpolator(this.#interpolator(), COLOR_RAMP_RESOLUTION);
		} else {
			// Linear, or diverging+transform: bake from D3 scale.
			// For diverging, the D3 scale bakes the midpoint into the ramp, so the
			// GPU can use linear normalization. (Diverging+transform quantizes the
			// transform into 256 ramp stops — acceptable for typical diverging data.)
			rampData = bakeGradient(
				this.#d3Scale as Parameters<typeof bakeGradient>[0],
				COLOR_RAMP_RESOLUTION
			);
		}

		this.#gpuCoordinator!.writeColorRamp(this.#rampSlot, rampData as Float32Array<ArrayBuffer>);

		// For sequential/cyclical + transform: GPU does the transform, so upload
		// pre-transformed bounds.  For diverging + transform: GPU does linear
		// normalization (transform is baked into ramp), so upload raw bounds.
		const gpuTransformType =
			hasTransform && !isDiverging ? this.#transformType : ('linear' as const);
		const param = this.#transformType === 'symlog' ? this.#constant : this.#exponent;
		const domainMin = applyTransform(effectiveDomain[0], gpuTransformType, param);
		const domainMax = applyTransform(effectiveDomain[1], gpuTransformType, param);

		const config = this.#buildColorConfig({
			type: this.#getRenderTypeInt(),
			rampOffset: this.#rampSlot * COLOR_RAMP_RESOLUTION,
			domainMin,
			domainMax,
			transformType: transformTypeToGPU(gpuTransformType),
			transformParam: param
		});
		this.#gpuCoordinator!.writeColorConfig(this.#configSlot, config);
	}

	/**
	 * Adopt the engine's id <-> value bijection for this field.
	 *
	 * A different FieldIdentity object means a rebuilt dim (a data reload), so
	 * every rank is stale — the same object-swap signature BandScaleState uses,
	 * and for the same reason: ids from the old dim are still in range against
	 * the new one and simply mean other categories.
	 */
	setIdentity(identity: FieldIdentity): void {
		this.#warnIfDestroyed('setIdentity');
		const hadIdentity = this.hasIdentity;
		const previous = this.#identity;
		this.#identity = identity;
		this.#categoryType = identity.type;
		if (previous && previous !== identity && !previous.present) {
			this.#paletteRank.clear();
			this.#nextRank = 0;
		}
		// Identity landing after the config was uploaded, or going (a reload
		// empties it). The domain fetch and the identity columns are fetched in
		// parallel, so either can arrive first; the config's slot base, its palette
		// size and the CPU scale all depend on whether the channel carries ids,
		// so a change of that uploads again. The ranks are refreshed here either
		// way: they are CPU state, needed without a coordinator too.
		this.#refreshRanks();
		if (hadIdentity !== this.hasIdentity && this.domain.length > 0) this.#uploadToGPU();
	}

	/** The field's live id <-> value bijection, once adopted. */
	get identity(): FieldIdentity | null {
		return this.#identity ?? null;
	}

	/** What writes this scale's categories for a reader (BandScaleState.categoryFormat). */
	categoryFormat(): (value: unknown) => string {
		return categoryFormatter(this.categoryType);
	}

	/** The type of its categories in SQL, reactive (BandScaleState.categoryType). */
	get categoryType(): string | null {
		return this.#categoryType;
	}
	#categoryType: string | null = $state(null);

	/** True once this scale's channel carries dim ids rather than palette indices. */
	get hasIdentity(): boolean {
		return this.isOrdinal && (this.#identity?.present ?? false);
	}

	/**
	 * Its categories' dim ids in legend order: the pinned ones, then the rest of
	 * the domain. Null before it has an identity. Reactive: the domain and the
	 * identity arrive apart, and either may grow.
	 */
	get categoryIds(): readonly number[] | null {
		void this.#ranksRevision;
		const identity = this.#identity;
		if (!this.isOrdinal || !identity?.present || this.domain.length === 0) return null;
		return this.#idsInOrder(identity);
	}

	#idsInOrder(identity: FieldIdentity): number[] {
		const ids = new Set<number>();
		for (const value of [...(this.#pinned ?? []), ...this.domain]) {
			const id = ColorScaleState.#idOf(identity, value);
			if (id !== undefined) ids.add(id);
		}
		return [...ids];
	}

	/** The value -> position map, rebuilt only when the domain array changes. */
	#categoryPositions(): Map<string | number, number> {
		if (this.#categoryMap && this.#categoryMapFor === this.domain) return this.#categoryMap;
		const map = new Map<string | number, number>();
		// Pinned values index the palette directly; anything else maps to -1.
		const positions = (this.#pinned as (string | number)[] | null) ?? this.domain;
		positions.forEach((cat, i) => map.set(cat, i));
		this.#categoryMap = map;
		this.#categoryMapFor = this.domain;
		return map;
	}

	/**
	 * Hand a rank to every domain category that does not have one, then rebuild
	 * the dense table. Existing ranks are never touched, which is what makes a
	 * colour survive its category disappearing.
	 */
	#refreshRanks(): void {
		// Its sub-bands follow what the ranks do: the domain, the pin, the identity.
		this.#refreshGroupSlots();
		const identity = this.#identity;
		if (!identity?.present) return;
		this.#ranksVersion = identity.version;

		const pinned = this.#pinned;
		if (pinned) {
			// Pinned: value i takes rank i. Values that have not appeared yet keep
			// their rank reserved, the same way a filtered-out category does. A
			// pinned null is the one way the NULL category takes a palette colour.
			pinned.forEach((value, rank) => {
				const id = ColorScaleState.#idOf(identity, value);
				if (id !== undefined && !this.#paletteRank.has(id)) this.#paletteRank.set(id, rank);
			});
			this.#nextRank = Math.max(this.#nextRank, pinned.length);
		} else {
			for (const value of this.domain) {
				const id = identity.ids.get(value as never);
				if (id === undefined || this.#paletteRank.has(id)) continue;
				// The NULL category takes no palette slot (see below).
				if (id === identity.nullId) continue;
				this.#paletteRank.set(id, this.#nextRank++);
			}
		}

		const table = new Float32Array(identity.values.length);
		table.fill(-1);
		for (const [id, rank] of this.#paletteRank) {
			if (id >= 0 && id < table.length) table[id] = this.#rankBase + rank;
		}
		// The NULL category draws the null colour, and the Other buckets the Other
		// colour (the theme's: ThemeColors): no palette slot, so they read as
		// missing data or "the rest" and shift no category's colour. Not -1, which
		// the shader draws transparent: a category outside this scale's domain.
		// With a pinned domain, every category the pin leaves out draws the Other
		// colour: drawn, but plainly not one of the named ones.
		if (pinned) {
			for (const value of this.domain) {
				const id = identity.ids.get(value as never);
				if (id !== undefined && table[id] === -1) table[id] = OTHER_COLOR_RANK;
			}
		}
		if (identity.nullId !== null && !this.#paletteRank.has(identity.nullId)) {
			table[identity.nullId] = NULL_COLOR_RANK;
		}
		for (const id of identity.synthetic) if (id < table.length) table[id] = OTHER_COLOR_RANK;
		this.#ranksRevision++;
		const slots = this.#slots;
		slots.from = table;
		slots.to = table;
		slots.count = table.length;
		slots.version++;
		// Its block size may have changed: the registry places the fields again.
		// Optional: a test's registry stand-in may not place fields.
		this.#registry.reportColorField?.(this);
	}

	/**
	 * How many palette colours this field asks for: its ranks, when it is
	 * ordinal on its scheme (no explicit range or pinned values). 0 takes no
	 * part. Whether it fits its palette is the registry's call
	 * (ScaleRegistry.#placeColorFields); one that does not cycles from the
	 * palette's first colour, as before.
	 */
	get colorBlockSize(): number {
		if (!this.isOrdinal || !this.hasIdentity || this.#range || this.#pinned) return 0;
		return this.#nextRank;
	}

	/** How many colours its palette has: a placed block must fit within them. */
	get paletteLength(): number {
		return Math.min(this.#colors().length, 32);
	}

	/** The palette the block is taken from: fields on different ones don't share. */
	get paletteKey(): string {
		// A theme default naming a built-in scheme is that scheme's palette.
		const source = this.#lookup(this.#scheme);
		const name = 'builtin' in source ? source.builtin : this.#scheme;
		return this.#reverse ? `${name}:reversed` : name;
	}

	/** Set by the registry: where this field's colours start (see #rankBase). */
	setRankBase(base: number): void {
		if (base === this.#rankBase) return;
		this.#rankBase = base;
		this._version++;
		this.#refreshRanks();
		// The shader wraps ranks by the rank space, which now includes the base: the
		// config goes up again, as for a new range.
		if (this.domain.length > 0) {
			this.#uploadToGPU();
			this.#registry.invalidateChartsUsingScale?.(this);
		}
	}

	#hasRanks(): boolean {
		return this.hasIdentity && this.#paletteRank.size > 0;
	}

	/**
	 * The dim id of a pinned value. Dim values keep the driver's type (an
	 * INTEGER column's are numbers, a BIGINT's may be bigints), while a pinned
	 * domain is whatever the author wrote, or JSON produced: `0` against `0n`,
	 * `'1'` against `1`. An exact match wins; failing that, the first value with
	 * the same string form.
	 */
	static #idOf(identity: FieldIdentity, value: ColorDomainValue): number | undefined {
		const exact = identity.ids.get(value as DimValue);
		if (exact !== undefined) return exact;
		if (value === null) return identity.nullId ?? undefined;
		const key = String(value);
		const i = identity.values.findIndex((v) => v !== null && String(v) === key);
		return i < 0 ? undefined : i;
	}

	/**
	 * The palette's colours: the explicit range, else the scheme's; a ramp
	 * scheme (sequential, diverging, cyclical) sampled into one colour per
	 * category (sampleSchemeColors), as many as the pinned values, the domain
	 * or the ranks handed out need.
	 */
	#colors(): readonly string[] {
		const n = Math.max(this.#pinned?.length ?? 0, this.domain.length, this.#nextRank);
		const source = this.#lookup(this.#scheme);
		const colors = this.#range
			? this.#resolve(this.#range)
			: 'builtin' in source
				? (getOrdinalColors(source.builtin) ?? sampleSchemeColors(source.builtin, n) ?? [])
				: source.type === 'sequential' || source.type === 'diverging'
					? sampleInterpolator(interpolateStops(this.#resolve(source.colors)), n)
					: this.#resolve(source.colors);
		return this.#reverse ? [...colors].reverse() : colors;
	}

	/**
	 * The colours this scale reads that depend on the page (light-dark(),
	 * var()): its range's, else its theme palette's or ramp's. What its marks
	 * follow through theme switches (MarkColor), and what `refreshThemeColors`
	 * is called for. Reactive on the scheme, the range and the page's palette.
	 */
	get dynamicColors(): readonly string[] {
		void this._version;
		const source = this.#lookup(this.#scheme);
		const colors = this.#range ?? ('colors' in source ? source.colors : NO_COLORS);
		const dynamic = colors.filter(isDynamicCssColor);
		// The theme's null and Other colours, which this scale's marks draw too:
		// followed through theme switches with the palette's.
		const theme = this.#registry.themeColors;
		if (theme) {
			for (const css of [theme.nullColor, theme.otherColor]) {
				if (isDynamicCssColor(css) && !dynamic.includes(css)) dynamic.push(css);
			}
		}
		return dynamic;
	}

	/**
	 * The page's colours changed (a theme switch, the page's palette read):
	 * bake the palette or ramp again from them, as the legend reads them.
	 */
	refreshThemeColors(): void {
		if (this.#destroyed) return;
		this._version++;
		// The page's palette may be another length: the fields are placed again.
		this.#registry.reportColorField?.(this);
		if (this.domain.length > 0) {
			this.#uploadToGPU();
			this.#registry.invalidateChartsUsingScale(this);
		}
	}

	/**
	 * The CPU scale for an explicit range or pinned domain before identity has
	 * landed, indexed the way #categoryPositions indexes the GPU's palette.
	 */
	#buildExplicitOrdinalScale(): ScaleOrdinal<string, string> {
		const colors = this.#colors();
		const positions = this.#pinned ?? this.domain;
		return scaleOrdinal<string, string>()
			.domain(positions.map(String))
			.range(positions.map((_, i) => colors[i % colors.length]));
	}

	/**
	 * An ordinal scale whose range is permuted to match the palette ranks, so
	 * `getColor(value)` returns the colour the GPU actually draws.
	 *
	 * d3 would otherwise index its range by domain position. Handing it an
	 * explicit range indexed the same way, with each entry taken at that
	 * category's rank, makes the two agree by construction rather than by both
	 * happening to be domain order.
	 */
	#buildRankedOrdinalScale(): ScaleOrdinal<string, string> {
		const colors = this.#colors();
		const identity = this.#identity!;

		const range = this.domain.map((value) => {
			const id = identity.ids.get(value as never);
			const rank = id === undefined ? undefined : this.#paletteRank.get(id);
			// Same wrap the shader applies, so an over-32 palette agrees too.
			return rank === undefined
				? this.#unrankedColor(id)
				: colors[(this.#rankBase + rank) % colors.length];
		});

		// No .unknown(): it widens d3's third type param past D3ColorScale, and
		// the unranked case is already handled by the range entries below. An
		// out-of-domain value therefore cycles the range exactly as it does on
		// the scale this replaces.
		return scaleOrdinal<string, string>().domain(this.domain.map(String)).range(range);
	}

	/**
	 * Source value for a channel id — the decode side of the encode the query
	 * performs, for tooltips and legends. Undefined without identity, where the
	 * channel carries a palette index and the caller should read the domain.
	 */
	categoryAt(id: number): string | number | null | undefined {
		if (!this.hasIdentity) return undefined;
		return this.#identity!.values[id] as string | number | null | undefined;
	}

	/** Called from #uploadToGPU only, which has refreshed the ranks. */
	#uploadOrdinal(): void {
		// Bake and upload the palette: #colors(), the list getColor reads, so the
		// GPU draws what the legend and tooltip show (a ramp scheme sampled, a
		// range, a categorical palette). Reversed there already.
		const paletteData = bakePalette(this.#colors());
		this.#gpuCoordinator.writeColorPalette(
			this.#paletteSlot,
			paletteData as Float32Array<ArrayBuffer>
		);

		// Build and upload config struct
		// paletteSize is the modulus the shader wraps a rank with, so it has to
		// span the RANK space, not the current domain. Ranks outlive the
		// categories that earned them, so after any churn nextRank exceeds
		// domain.length — and wrapping a rank of 5 over a domain of 3 lands it on
		// rank 2's colour, undoing exactly the stability the ranks are for.
		//
		// Capped at 32, the palette's size, so a chart with more categories than
		// that wraps as it always has. Floored at 1: this is a u32 modulus and 0
		// is undefined behaviour in WGSL.
		// The field's block starts at #rankBase, so the rank space spans it too.
		const rankSpace = this.hasIdentity
			? this.#rankBase + this.#nextRank
			: (this.#pinned?.length ?? this.domain.length);
		const config = this.#buildColorConfig({
			type: 0, // ORDINAL
			paletteOffset: this.#paletteSlot * 32,
			paletteSize: Math.min(Math.max(rankSpace, 1), 32),
			slotBase: this.#configSlotBase
		});
		this.#gpuCoordinator.writeColorConfig(this.#configSlot, config);
	}

	/**
	 * Get integer type code for the render type (matches GPU constants).
	 */
	#getRenderTypeInt(): number {
		switch (this.#renderType) {
			case 'ordinal':
				return 0;
			case 'sequential':
				return 1;
			case 'diverging':
				return 2;
			case 'cyclical':
				return 3;
			default:
				return 1;
		}
	}

	/**
	 * Build the ColorConfig struct as ArrayBuffer.
	 * Uses DataView for correct binary layout (mixed f32/u32).
	 *
	 * THE LAYOUT IS NOT RESTATED HERE. It is declared once, in
	 * ColorScaleShaderLib: the WGSL struct, COLOR_CONFIG_BYTES and
	 * COLOR_CONFIG_SLOT_BASE_OFFSET. A copy of it lived in this comment and had
	 * already drifted — it listed eight fields, omitted `slotBase` and both
	 * pads, and called the struct 32 bytes when it is 48 — which is the exact
	 * failure the constants were introduced to stop. Read the struct there.
	 */
	#buildColorConfig(params: ColorConfigParams): ArrayBuffer {
		const buffer = new ArrayBuffer(COLOR_CONFIG_BYTES);
		const view = new DataView(buffer);
		const LE = true; // Little Endian (WebGPU standard)

		// f32 fields
		view.setFloat32(0, params.domainMin ?? 0, LE);
		view.setFloat32(4, params.domainMax ?? 0, LE);

		// u32 fields
		view.setUint32(8, params.rampOffset ?? 0, LE);
		view.setUint32(12, params.paletteOffset ?? 0, LE);
		view.setUint32(16, params.paletteSize ?? 0, LE);
		view.setUint32(20, params.type ?? 0, LE);
		view.setUint32(24, params.transformType ?? 0, LE);
		view.setFloat32(28, params.transformParam ?? 0, LE);
		view.setUint32(COLOR_CONFIG_SLOT_BASE_OFFSET, params.slotBase ?? NO_SLOT_TABLE, LE);
		view.setUint32(COLOR_CONFIG_GROUP_SLOT_BASE_OFFSET, this.#configGroupSlotBase, LE);

		return buffer;
	}

	// ============================================================
	// DOMAIN UPDATES
	// ============================================================

	/** Update the domain. Triggers GPU re-upload. */
	setDomain(newDomain: (string | number)[]): void {
		this.#warnIfDestroyed('setDomain');
		if (!newDomain || newDomain.length === 0) return;

		// Check if domain actually changed
		const domainChanged =
			newDomain.length !== this.domain.length || newDomain.some((v, i) => v !== this.domain[i]);

		if (!domainChanged) return;

		this.domain = [...newDomain];
		this.#uploadToGPU();
	}

	/**
	 * Update the scheme. Triggers GPU re-upload.
	 */
	setScheme(newScheme: string): void {
		this.#schemeIsDefault = false;
		if (newScheme === this.#scheme) return;

		const wasOrdinal = this.isOrdinal;

		// Re-resolve render/transform types with new scheme
		// If the scale type is a transform type (log/symlog/etc.), keep it;
		// otherwise infer from the new scheme.
		// As the constructor resolves it (#typeFor).
		const schemeType = this.#schemeTypeOf(newScheme);
		const effectiveType =
			this.#transformType !== 'linear'
				? this.#scaleType
				: ColorScaleState.#typeFor(this.#declaredType, schemeType);
		const resolved = resolveColorScaleTypes(effectiveType, newScheme, schemeType);
		const nowOrdinal = resolved.renderType === 'ordinal';

		// Swap slots if changing between ordinal and continuous
		if (wasOrdinal !== nowOrdinal) {
			this.#swapSlots(nowOrdinal);
		}

		this.#scheme = newScheme;
		this.#scaleType = effectiveType;
		this.#renderType = resolved.renderType;
		this.#transformType = resolved.transformType;
		this._version++;
		// Filed under its palette: another scheme places the field again.
		this.#registry.reportColorField?.(this);

		if (this.domain.length > 0) {
			this.#uploadToGPU();
			// Trigger re-render - registry will invalidate charts using this scale
			this.#registry.invalidateChartsUsingScale(this);
		}
	}

	/**
	 * Set explicit palette colours and pinned values, or clear them with nulls.
	 * Triggers GPU re-upload.
	 *
	 * The ranks are cleared: they were handed out under the old mapping, and a
	 * new pin means the author has just said which value takes which colour.
	 */
	setRange(
		range: readonly string[] | null,
		pinnedDomain: readonly ColorDomainValue[] | null
	): void {
		const nextRange = range?.length ? [...range] : null;
		const nextPinned = pinnedDomain?.length ? [...pinnedDomain] : null;
		if (sameList(nextRange, this.#range) && sameList(nextPinned, this.#pinned)) return;

		this.#range = nextRange;
		this.#pinned = nextPinned;
		this.#paletteRank.clear();
		this.#nextRank = 0;
		this.#categoryMap = null;
		this._version++;
		// CPU state, rebuilt here rather than left to the upload, which needs a
		// coordinator: a legend reads the ranks too.
		this.#refreshRanks();

		if (this.domain.length > 0) {
			this.#uploadToGPU();
			this.#registry.invalidateChartsUsingScale(this);
		}
	}

	/** The explicit palette colours, or null for the scheme's. */
	get range(): readonly string[] | null {
		return this.#range;
	}

	/** The pinned values, or null when ranks follow the domain's sorted order. */
	get pinnedDomain(): readonly ColorDomainValue[] | null {
		return this.#pinned;
	}

	/**
	 * The pinned values' dim ids, in pinned order: the order a stack takes its
	 * series in (MarkConfig.seriesOrder). A pinned value the dim does not hold
	 * is left out. Null with no pinned domain, or before identity has landed
	 * (the channel carries raw values then, not ids).
	 */
	get pinnedIds(): readonly number[] | null {
		const pinned = this.#pinned;
		const identity = this.#identity;
		if (!pinned || !identity?.present) return null;
		const ids: number[] = [];
		for (const value of pinned) {
			const id = ColorScaleState.#idOf(identity, value);
			if (id !== undefined && !ids.includes(id)) ids.push(id);
		}
		return ids;
	}

	/**
	 * Set the scale's type, as a mark's colour channel declares it: a
	 * transform (log, symlog, sqrt, pow) or a render type (sequential,
	 * diverging, cyclical), on this one continuous scale, which keeps its
	 * domain and GPU slot. Resolved as the constructor and setScheme resolve
	 * it (#typeFor): a scheme with a type of its own (`rdbu`) still decides
	 * the render type. A scheme that is the theme's default for the old type
	 * becomes the new type's (a diverging scale draws the diverging ramp).
	 * An ordinal scale is not changed here: a categorical field's channel
	 * declares no type, and its palette is its own.
	 */
	setTransform(scaleType: ColorScaleType, constant?: number, exponent?: number): void {
		if (this.isOrdinal || this.#declaredType === 'ordinal') return;
		const scheme = this.#schemeIsDefault
			? scaleType === 'diverging'
				? THEME_SCHEME.diverging
				: THEME_SCHEME.sequential
			: this.#scheme;
		const schemeType = this.#schemeTypeOf(scheme);
		const effectiveType = isTransformType(scaleType)
			? scaleType
			: ColorScaleState.#typeFor(scaleType, schemeType);
		const resolved = resolveColorScaleTypes(effectiveType, scheme, schemeType);
		if (resolved.renderType === 'ordinal') return;

		// No change — bail
		if (
			resolved.transformType === this.#transformType &&
			resolved.renderType === this.#renderType &&
			scheme === this.#scheme &&
			(constant ?? 1) === this.#constant &&
			(exponent ?? 1) === this.#exponent
		) {
			this.#declaredType = scaleType;
			return;
		}

		const schemeChanged = scheme !== this.#scheme;
		this.#scheme = scheme;
		this.#scaleType = effectiveType;
		this.#declaredType = scaleType;
		this.#renderType = resolved.renderType;
		this.#transformType = resolved.transformType;
		this.#constant = constant ?? 1;
		this.#exponent = exponent ?? 1;
		this._version++;
		// Filed under its palette, as setScheme files it.
		if (schemeChanged) this.#registry.reportColorField?.(this);

		if (this.domain.length > 0) {
			this.#uploadToGPU();
			this.#registry.invalidateChartsUsingScale(this);
		}
	}

	// ============================================================
	// MARK REGISTRATION (for domain aggregation)
	// ============================================================

	/**
	 * Register a mark's data extent with this scale.
	 */
	addMark(extent: (string | number)[], _markId: string): void {
		// For now, simple domain overwrite
		// TODO: Aggregate across multiple marks if needed
		this.setDomain(extent);
	}

	/**
	 * Unregister a mark from this scale.
	 */
	removeMark(_markId: string): void {
		// TODO: Remove mark's contribution to domain
	}

	// ============================================================
	// CPU-SIDE COLOR LOOKUP & TICKS
	// ============================================================

	/**
	 * Generate transform-aware tick values for the legend.
	 *
	 * For log/sqrt/pow: delegates to a d3 log/pow scale's .ticks() which
	 * produces decade-spaced values.
	 * For symlog: mirrors SymlogScaleState.getTicks() — D3 symlog's .ticks()
	 * is linear, so we delegate to scaleLog for each half ± zero.
	 * For linear: uses d3-array's linear ticks.
	 */
	ticks(count: number = 5): number[] {
		if (this.domain.length < 2) return [];
		const lo = this.domain[0] as number;
		const hi = this.domain[this.domain.length - 1] as number;
		if (!isFinite(lo) || !isFinite(hi) || lo >= hi) return [];

		return colorScaleTicks(lo, hi, count, this.#transformType, this.#constant, this.#exponent);
	}

	/** fjader's own null and Other colour, when the theme and the page set none. */
	static readonly NULL_COLOR = DEFAULT_MISSING_COLOR;

	/** The theme's null colour (ThemeColors.nullColor), as d3 parses it: what the GPU draws too. */
	#nullCss(): string {
		const theme = this.#registry.themeColors;
		return theme ? theme.resolve(theme.nullColor) : DEFAULT_MISSING_COLOR;
	}

	/** The theme's Other colour (ThemeColors.otherColor), as d3 parses it. */
	#otherCss(): string {
		const theme = this.#registry.themeColors;
		return theme ? theme.resolve(theme.otherColor) : DEFAULT_MISSING_COLOR;
	}

	/**
	 * A category this scale gives no palette colour, as the shader draws it
	 * (#uploadRanks): an Other bucket, or one a pinned domain leaves out, in
	 * the Other colour; anything else (the NULL category, a value with no id)
	 * in the null colour.
	 */
	#unrankedColor(id: number | undefined): string {
		const identity = this.#identity;
		if (id === undefined || !identity || id === identity.nullId) return this.#nullCss();
		if (identity.synthetic.has(id) || this.#pinned) return this.#otherCss();
		return this.#nullCss();
	}

	/**
	 * Get color for a value (CPU-side lookup).
	 * Returns NULL_COLOR for values that are unmappable under the current
	 * transform (e.g. non-positive values under log), mirroring the GPU shader.
	 */
	getColor(value: string | number | null): string {
		// With palette ranks, the colour is exactly the shader's: value -> id ->
		// rank -> palette, and the null colour for the NULL category and the Other
		// buckets. Not through the d3 scale, whose domain is stringified: a null
		// (or a number) would miss it, and d3 would hand the value the next
		// palette colour.
		void this.#ranksRevision;
		// And again when the scheme, transform or render type changes (setScheme,
		// setTransform): a tooltip's or legend's swatch follows the dots.
		void this._version;
		if (this.#hasRanks()) return this.#rankedColor(value);
		// No value to colour: the null colour, as the shader draws a NaN. d3
		// would read null as 0 and hand it the ramp's colour there.
		if (value === null || (typeof value === 'number' && Number.isNaN(value))) {
			return this.#nullCss();
		}
		if (!this.#d3Scale) return '#000000';
		if (this.#transformType === 'log' && typeof value === 'number' && value <= 0) {
			return this.#nullCss();
		}
		return (this.#d3Scale as (v: string | number) => string)(value as string | number);
	}

	#rankedColor(value: string | number | null): string {
		const id = this.#identity!.ids.get(value as never);
		return id === undefined ? this.#nullCss() : this.#colorOfId(id);
	}

	/**
	 * The colour the shader draws for identity id `id`: the only way to an
	 * Other bucket's, which no value names (its label is not a value). For a
	 * legend that lists ids, and a tooltip whose colour column carries them.
	 * Without palette ranks, the colour of the value the id stands for.
	 */
	getColorById(id: number): string {
		void this.#ranksRevision;
		if (!this.#hasRanks()) {
			return this.getColor((this.#identity?.values[id] ?? null) as string | number | null);
		}
		return this.#colorOfId(id);
	}

	#colorOfId(id: number): string {
		const rank = this.#paletteRank.get(id);
		if (rank === undefined) return this.#unrankedColor(id);
		const colors = this.#colors();
		// Same wrap the shader applies, so an over-32 palette agrees too.
		return colors.length ? colors[(this.#rankBase + rank) % colors.length] : this.#nullCss();
	}

	/**
	 * Get color as RGBA array (0-1 range).
	 */
	getColorRGBA(value: string | number): RGBA {
		const cssColor = this.getColor(value);
		return parseColorToRGBA(cssColor);
	}

	/** Its animation recolours, and moves no shape (AnimatedSource). */
	readonly _appearance = true;

	/**
	 * Charts drawing this scale. Asked of the registry, as BandScaleState does,
	 * so it is current when charts come and go.
	 */
	get _affectedChartsArray(): string[] {
		return this.#registry?.chartsUsing(this) ?? ColorScaleState.#noCharts;
	}

	static #noCharts: string[] = [];

	// ============================================================
	// CLEANUP
	// ============================================================

	/**
	 * Marks the scale dead. Clears nothing, deliberately — see
	 * BandScaleState.destroy for the full argument.
	 *
	 * The short version: the registry calls this when chart-id usage hits zero
	 * and then drops the instance from storage, so it can never be handed out
	 * again and its state cannot leak into a future chart. Clearing therefore
	 * buys nothing, while a component still holding the reference loses
	 * everything — and here that is worse than for a band scale, because
	 * nulling #d3Scale makes getColor return black for every category rather
	 * than failing.
	 *
	 * The GPU config, ramp and palette slots ARE released, by the registry from
	 * gpuSlots. That release is real and has to stay, which is also why a
	 * still-referenced colour scale is dangerous beyond its own rendering: its
	 * slots can be reallocated to a different scale, and it would then write
	 * its palette over that one's.
	 */
	destroy(): void {
		this.#destroyed = true;
	}

	/** True once the registry has torn this scale down. */
	get isDestroyed(): boolean {
		return this.#destroyed;
	}

	#destroyed = false;
	#warnedAfterDestroy = false;

	#warnIfDestroyed(what: string): void {
		if (!this.#destroyed || this.#warnedAfterDestroy) return;
		this.#warnedAfterDestroy = true;
		console.warn(
			`[ColorScaleState] "${this.#field}": ${what} after destroy(). The registry dropped ` +
				`this scale when its chart-id usage hit zero and released its GPU slots, which may ` +
				`now belong to another scale. Register the holder's chart id.`
		);
	}
}

function sameList<T>(a: readonly T[] | null, b: readonly T[] | null): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((v, i) => v === b[i]);
}
