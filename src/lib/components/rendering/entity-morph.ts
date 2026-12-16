import { foldScaleKind } from '$lib/gpu/ScaleNormalize';
import {
	EntityColumns,
	type EntityChange,
	type EntityColumnsOptions,
	type EntityHost,
	type EntitySet,
	type EntitySources,
	type RowsKey
} from '$lib/gpu/EntityColumns';
import { untrack } from 'svelte';
import { rebased, type GpuColumn } from '$lib/gpu/gpu-column';
import { UploadedColumn } from '$lib/gpu/UploadedColumn';
import type { ChannelScale, ClockHost, CopiedFrom } from '$lib/gpu/MorphedChannels';
import type { EntityClockLease } from '$lib/animation/EntityClock';
import { paramsOf } from './column-switches';

/**
 * A mark drawn as one dot an entity, and its travel when its rows change.
 *
 * EntityColumns gathers each entity's row into a set; this is its owner. A
 * set gathered is travelled to from the one drawn (another period; another
 * column for x), or bound at once:
 * - the first set: there is nothing to travel from;
 * - a time column read again at another origin: the same instants. Also in
 *   mid-flight, which it lands: the two ends would count from two origins;
 * - nothing that moves changed (a colour).
 *
 * Every channel that moves goes on ONE clock, the morph's own: x and y in
 * pixels on their scales, the radius and the alpha as they are. While they
 * move, the renderer draws the morph's buffers; landed, the set itself, and
 * the morph lets go.
 *
 * A change of x replaces the mark's lifecycle, and for some frames there is
 * nothing to draw from, under another scale already. The entities' values are
 * this object's own, so they are still there: they are held on their pixels
 * (as ColumnSwitches holds a column's) until the new column is gathered, or
 * released to the same values where only the scale changed.
 *
 * Plain state, no runes: the driver calls `update` from its commit effect and
 * commits again when `changed` is called.
 */

/** A channel that moves: its binding, and the axis it is measured on (none: a plain mix). */
export interface EntityChannel {
	readonly channel: string;
	readonly binding: number;
	readonly axis?: 'x' | 'y';
}

/** What the driver draws entities from: the mark's (EntityRows.draw) with its columns. */
export interface EntityInput extends EntitySources {
	readonly key: RowsKey;
	readonly count: number;
	/** Bound at once, not travelled to: a result that catches a chart up as it comes into view. */
	readonly lands?: boolean;
	/** The result its columns were uploaded from (EntityUploads), told back on landing. */
	readonly result?: EntityResult;
}

/**
 * The same from a query's result, a row an entity: arrays, uploaded for the
 * entity step to read (EntityUploads).
 */
export interface EntityResult extends Pick<EntityInput, 'key' | 'count' | 'lands' | 'origins'> {
	readonly slots: Float32Array;
	readonly columns: Readonly<Record<string, Float32Array>>;
}

type Entry = CopiedFrom & { axis?: 'x' | 'y' };

const NO_ROWS = new Float32Array(0);

/**
 * A result's columns for its entities, or null: not all there yet, so what is
 * drawn stays. Of a result with no rows there is nothing to wait for: its
 * channels resolve to null, and here are empty, so every entity leaves.
 */
export function resultColumns(
	rows: number,
	columns: Readonly<Record<string, unknown>>
): Record<string, Float32Array> | null {
	const whole: Record<string, Float32Array> = {};
	for (const name in columns) {
		const data = rows === 0 ? NO_ROWS : columns[name];
		if (!(data instanceof Float32Array) || data.length !== rows) return null;
		whole[name] = data;
	}
	return whole;
}

/** Whether entities are drawn from a query's result, and not a table's columns. */
export function isEntityResult(given: EntityInput | EntityResult): given is EntityResult {
	return given.slots instanceof Float32Array;
}

/** What it needs of the renderer (BaseGPURenderer). */
export interface EntityRenderer {
	holdColumns(count: number, entries: readonly Entry[]): boolean;
	releaseColumns(entries: readonly (readonly [binding: number, to: GPUBuffer])[]): void;
	whenMorphLands(fn: (() => void) | null): void;
	dropColumnMorph(binding: number): void;
	bindColumn(binding: number, column: GpuColumn | null): void;
	/** The clock the next hold runs on (BaseGPURenderer.columnClock); absent: always its own. */
	columnClock?(host: ClockHost | null): void;
}

export interface EntityMorphHost {
	readonly gpu: EntityHost;
	/** Unique to its mark. */
	readonly label: string;
	readonly charts: () => readonly string[];
	readonly renderer: () => EntityRenderer | null;
	readonly scale: (axis: 'x' | 'y') => ChannelScale | null;
	/** What is drawn is another set, or bound otherwise: commit again. */
	readonly changed: () => void;
	/** Positions are held on their pixels, with no commit to follow: what reads them (the culling) reads the morph's. */
	readonly held: () => void;
	/** Ask for a frame: where a gather runs. */
	readonly invalidate: () => void;
	/** Run `fn` after the current task's work (a microtask). */
	readonly defer: (fn: () => void) => void;
	/** For tests: another way to make the columns. */
	readonly make?: (options: EntityColumnsOptions) => EntityColumns;
	/**
	 * The chart's clock for these entities (ChartConfig.entityClocks), shared
	 * with the chart's other marks drawn by them; null or absent: the morph's
	 * own.
	 */
	readonly clockFor?: (key: RowsKey) => EntityClockLease | null;
	/**
	 * `set` is drawn and still (landed, or bound at once): what it was
	 * gathered from (`gatheredFrom`) is all it shows, the entities that left
	 * before it included.
	 */
	readonly landed?: (set: EntitySet) => void;
}

const NO_PARAMS = [0, 0, 0, 0];

/**
 * The columns a result's rows are uploaded to for the entity step: one set a
 * mark, as large as its entities, written again for each result.
 */
export class EntityUploads {
	#gpu: EntityHost;
	#label: string;
	#columns = new Map<string, UploadedColumn>();
	#capacity = 0;
	#result: EntityResult | null = null;
	#input: EntityInput | null = null;

	constructor(gpu: EntityHost, label: string) {
		this.#gpu = gpu;
		this.#label = label;
	}

	/** `result` as the entity step reads it: the same object while the result is. */
	take(result: EntityResult): EntityInput | null {
		if (result === this.#result) return this.#input;
		const { device } = this.#gpu;
		if (!device) return null;
		// A row an entity at most, unless the table grew with nobody told: its
		// new entities have no slot, and their rows are read past.
		const needed = Math.max(result.count, result.slots.length);
		if (needed > this.#capacity) {
			this.clear();
			this.#capacity = needed;
		}
		const column = (name: string, data: Float32Array): UploadedColumn => {
			let held = this.#columns.get(name);
			if (!held) {
				held = new UploadedColumn(device, `${this.#label} ${name}`, this.#capacity);
				this.#columns.set(name, held);
			}
			held.write(data);
			return held;
		};
		const { slots, columns, ...rest } = result;
		this.#result = result;
		this.#input = {
			...rest,
			rows: slots.length,
			slots: column('slots', slots),
			columns: Object.fromEntries(
				Object.entries(columns).map(([name, data]) => [name, column(name, data)])
			),
			test: { kind: 'all' },
			rewritten: true,
			result
		};
		return this.#input;
	}

	clear(): void {
		for (const column of this.#columns.values()) column.destroy((b) => this.#gpu.retire(b));
		this.#columns.clear();
		this.#result = null;
		this.#input = null;
	}
}

/**
 * At the top of a driver's commit: what its entities are gathered from (a
 * result's rows, uploaded; or a table's columns) and the set to draw, or
 * null: the mark draws its rows. `pending`: with no input, there may be
 * one soon, so what is drawn stays (EntityMorph.update).
 */
export function takeEntities(
	morph: EntityMorph,
	uploads: EntityUploads,
	given: EntityInput | EntityResult | null,
	pending: boolean
): { input: EntityInput | null; set: EntitySet | null } {
	const input = !given ? null : isEntityResult(given) ? uploads.take(given) : given;
	// A table's columns, or no entities: nothing uploaded is read any more.
	if (input === given && !(given === null && pending)) uploads.clear();
	return { input, set: untrack(() => morph.update(input, pending)) };
}

/**
 * Whether `set` was gathered from `input`'s own columns for `channels`:
 * those read by a scale that may be the new one already (a colour, a size),
 * so what is drawn stays until they are. Positions are not waited for: they
 * are held on their pixels (EntityMorph).
 */
export function gatheredFrom(
	set: EntitySet,
	input: EntityInput | null,
	channels: readonly string[]
): boolean {
	return !!input && channels.every((channel) => input.columns[channel] === set.from[channel]);
}

export class EntityMorph {
	#host: EntityMorphHost;
	/** The channels that may move; one the mark has no column for is left out. */
	#channels: readonly EntityChannel[];
	#alpha: EntityChannel;

	#columns: EntityColumns | null = null;
	/**
	 * The columns before, where only the channels changed (a colour, a label):
	 * the set drawn is theirs, kept on the screen and travelled from, and let
	 * go of once the new set has landed.
	 */
	#retiring: EntityColumns | null = null;
	#id = '';
	/** What the entities are, the channels aside: another is another set of them. */
	#of = '';
	/** Columns made, so each registers its work under a key of its own (#retiring outlives its successor's start). */
	#made = 0;
	#count = 0;
	/** The set drawn, or travelled to. */
	#drawn: EntitySet | null = null;
	/** The bindings that draw the morph's buffers. */
	#moving = new Set<number>();
	/** Held on their pixels, with nowhere to go yet. */
	#held = false;
	/** Moves with every start and snap: a landing scheduled before is not theirs. */
	#generation = 0;
	/** The scales the positions were last committed under. */
	#scales: { x: ChannelScale | null; y: ChannelScale | null } = { x: null, y: null };
	#sources: EntityInput | null = null;
	/** What is held of them (#keep). */
	#kept: { release?(): void }[] = [];
	/** The chart's clock for the entities drawn, held while they are (clockFor). */
	#clock: EntityClockLease | null = null;

	constructor(host: EntityMorphHost, channels: readonly EntityChannel[], alpha: EntityChannel) {
		this.#host = host;
		this.#channels = channels;
		this.#alpha = alpha;
	}

	/** Whether `binding` draws the morph's buffer: the commit leaves it alone. */
	moving(binding: number): boolean {
		return this.#moving.has(binding);
	}
	/** Whether the entities are between two sets: which are there is then their alpha's to say. */
	get travelling(): boolean {
		return this.#moving.size > 0;
	}

	/**
	 * At the top of a commit: what the mark is drawn from now. Returns the set
	 * to draw, or null: the mark is not drawn by entity (yet), and draws its
	 * rows. `pending`: with no input, it may be soon, so what is drawn stays.
	 */
	update(input: EntityInput | null, pending: boolean): EntitySet | null {
		if (!input) {
			if (!pending || !this.#drawn || !this.#holdScales()) this.clear();
			return this.#drawn;
		}
		const channels = Object.keys(input.columns);
		const { table, tableVersion, order } = input.key;
		const of = JSON.stringify([table, tableVersion, order, input.count]);
		const id = JSON.stringify([of, channels]);
		if (id !== this.#id) {
			if (of === this.#of && this.#drawn && this.#columns) {
				// The same entities with other channels (a colour, a label): what is
				// drawn stays, and the new set travels from it.
				this.#retiring?.destroy();
				this.#retiring = this.#columns;
				// Its buffers stay drawn; it gathers no more (its sources would move
				// under it: a mask's bits, a result's uploads).
				this.#retiring.setSources(null);
				this.#columns = null;
			} else {
				this.clear();
				this.#clock = this.#host.clockFor?.(input.key) ?? null;
			}
			const make = this.#host.make ?? ((options) => new EntityColumns(options));
			const made: EntityColumns = make({
				host: this.#host.gpu,
				// Its own: the columns before, let go of later, remove only their work.
				label: `${this.#host.label}/${++this.#made}`,
				charts: this.#host.charts,
				key: input.key,
				entities: input.count,
				channels,
				// A gather deferred from columns since retired is not theirs to act on.
				onGathered: (to, _from, change) => {
					if (made === this.#columns) this.#gathered(to, change);
				},
				defer: this.#host.defer
			});
			this.#columns = made;
			this.#id = id;
			this.#of = of;
			this.#count = input.count;
		}
		if (input !== this.#sources) {
			this.#keep(input);
			this.#sources = input;
			this.#columns!.setSources(input);
			this.#host.invalidate();
		}
		if (this.#drawn) {
			if (!this.#holdScales()) {
				// An axis nothing can travel on: from the start again.
				this.clear();
				return this.update(input, pending);
			}
			// Only the scale changed: back to the same values, under it.
			if (this.#held && this.#columns!.current) this.#release(this.#drawn);
		}
		return this.#drawn;
	}

	/**
	 * Hold what the entities are gathered from, the bits included, and let go
	 * of what they were gathered from before. A mark's lifecycle releases it
	 * all when it is replaced (another scale type, another x), and its successor
	 * asks for most of it again: held by nobody, every column would be read
	 * from the database before the dots could move.
	 */
	#keep(input: EntityInput | null): void {
		const before = this.#kept;
		this.#kept = [];
		if (input) {
			const { slots, columns, test } = input;
			const bits = test.kind === 'bits' ? [test.bits] : [];
			for (const held of [slots, ...Object.values(columns), ...bits]) {
				if (held.hold?.()) this.#kept.push(held);
			}
		}
		for (const held of before) held.release?.();
	}

	/** After a commit of the set `update` gave: the scales it is drawn under. */
	noteDrawn(): void {
		this.#scales = { x: this.#host.scale('x'), y: this.#host.scale('y') };
	}

	/**
	 * A position whose scale is another one than it was drawn under is held on
	 * its pixels. False where it cannot be: an axis that is not continuous.
	 */
	#holdScales(): boolean {
		const entries: Entry[] = [];
		for (const { channel, binding, axis } of this.#channels) {
			if (!axis) continue;
			const now = this.#host.scale(axis);
			const then = this.#scales[axis];
			if (!now || !then || now === then) continue;
			if (foldScaleKind(now.scaleType) === null) return false;
			entries.push(this.#from(channel, binding, axis));
			this.#scales[axis] = now;
		}
		if (entries.length === 0) return true;
		if (!this.#hold(entries)) return false;
		this.#held = true;
		this.#host.held();
		return true;
	}

	/** Where `binding` starts: on the screen if it moves, else in the set drawn, under the scale it was drawn with. */
	#from(channel: string, binding: number, axis?: 'x' | 'y'): Entry {
		if (this.#moving.has(binding)) return { binding, axis, from: 'drawn' };
		const set = this.#drawn!;
		const buffer = (binding === this.#alpha.binding ? set.alpha : set.columns[channel]).buffer!;
		const scale = axis ? this.#scales[axis] : null;
		const kind = scale ? foldScaleKind(scale.scaleType) : null;
		if (!axis || !scale || !kind) return { binding, axis, from: { buffer, params: NO_PARAMS } };
		return { binding, axis, from: { buffer, params: paramsOf(scale, set.origins[axis]), kind } };
	}

	#hold(entries: readonly Entry[]): boolean {
		const renderer = this.#host.renderer();
		if (!renderer) return false;
		// On the chart's clock for these entities, from this hold to the landing.
		renderer.columnClock?.(this.#clock?.clock ?? null);
		if (!renderer.holdColumns(this.#count, entries)) return false;
		this.#generation++;
		for (const { binding } of entries) {
			if (this.#moving.has(binding)) continue;
			renderer.bindColumn(binding, null);
			this.#moving.add(binding);
		}
		return true;
	}

	/** Let what is held or moving go to `set`. */
	#release(set: EntitySet): void {
		const renderer = this.#host.renderer();
		if (!renderer) return;
		const to: [number, GPUBuffer][] = [];
		for (const { channel, binding } of this.#channels) {
			if (this.#moving.has(binding)) to.push([binding, set.columns[channel].buffer!]);
		}
		if (this.#moving.has(this.#alpha.binding)) to.push([this.#alpha.binding, set.alpha.buffer!]);
		renderer.releaseColumns(to);
		this.#held = false;
		const generation = this.#generation;
		// The waiter is called inside the frame's encode: what it binds waits.
		renderer.whenMorphLands(() => {
			// In the frame's encode: when, for a page that checks marks land together.
			if (generation === this.#generation) this.#clock?.clock.landed(this.#host.label);
			this.#host.defer(() => {
				if (generation === this.#generation) this.#bind(set);
			});
		});
	}

	/** A set was gathered, after the frame that did: travel to it, or bind it. */
	#gathered(to: EntitySet, change: EntityChange): void {
		const other = change.columns;
		const moves =
			change.rows || other.some(({ channel }) => this.#channels.some((c) => c.channel === channel));
		// Counted from another origin: a time column read again, or a result's.
		const from = this.#drawn?.origins;
		const swapped =
			other.some(({ before, after }) => rebased(before, after)) ||
			(!!from && (from.x !== to.origins.x || from.y !== to.origins.y));
		if (!this.#drawn || swapped || this.#sources?.lands) {
			return this.#bind(to);
		}
		// A colour alone: bound by the commit, what moves moving on.
		if (!moves && !this.#held) {
			if (!this.travelling) return this.#bind(to);
			return this.#host.changed();
		}
		const entries = this.#channels
			.filter(({ channel }) => to.columns[channel])
			.concat(this.#alpha)
			.map(({ channel, binding, axis }) => this.#from(channel, binding, axis));
		if (!this.#hold(entries)) return this.#bind(to);
		this.#drawn = to;
		this.#release(to);
		this.#host.changed();
	}

	/** `set` is what is drawn, where it is: landed, or snapped to. */
	#bind(set: EntitySet): void {
		this.#letGo();
		this.#drawn = set;
		this.#columns?.landed(set);
		// Nothing draws from the columns before any more.
		this.#retiring?.destroy();
		this.#retiring = null;
		this.#host.landed?.(set);
		this.#host.changed();
		// The sweep's frame.
		this.#host.invalidate();
	}

	#letGo(): void {
		this.#generation++;
		this.#held = false;
		if (this.#moving.size === 0) return;
		const renderer = this.#host.renderer();
		for (const binding of this.#moving) renderer?.dropColumnMorph(binding);
		this.#moving.clear();
		renderer?.columnClock?.(null);
	}

	/** The driver goes, its renderer with it: nothing is told to either. */
	destroy(): void {
		this.#moving.clear();
		this.clear();
	}

	/** Not drawn by entity any more: the morph and the columns given up. */
	clear(): void {
		this.#letGo();
		this.#columns?.destroy();
		this.#columns = null;
		this.#retiring?.destroy();
		this.#retiring = null;
		this.#drawn = null;
		this.#keep(null);
		this.#sources = null;
		this.#id = '';
		this.#of = '';
		this.#clock?.release();
		this.#clock = null;
	}
}
