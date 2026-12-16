import type { ChannelScale, CopiedFrom, ResolvedColumn } from '$lib/gpu/MorphedChannels';
import { foldScaleKind } from '$lib/gpu/ScaleNormalize';
import type { GpuColumn } from '$lib/gpu/gpu-column';
import type { RowsKey } from '$lib/gpu/EntityColumns';
import type { CullColumn } from './dots-cull';

/**
 * A column switch that travels: a resident x or y switching to another
 * column of the same table, each dot moving from where it was drawn to its
 * place on the new column, in screen space.
 *
 * The mark's lifecycle is replaced as x changes, and releases its columns at
 * once; the new column takes a few frames to be read. So:
 * - the driver holds (retains) each table column it binds, and the outgoing
 *   one stays held through the teardown and the read;
 * - at the switch, the renderer holds the dots where they are drawn
 *   (holdColumns), under whatever the chart's scale does meanwhile;
 * - when the new column is on the GPU they travel to it (releaseColumns);
 * - when they land, the new column is bound where it is again, shared, and
 *   the morph lets go: at rest, nothing of it remains.
 * The scale may change kind with the column (a linear column to a log one):
 * the dots travel in pixels from one to the other (ResolveShader's two
 * kinds). So does a change of the scale alone on the same column (the
 * command palette's x scale, linear to log): the column is held, and the
 * dots travel back to it under the new scale.
 * Anything else (another table or table version, another row count, an axis
 * that is not continuous, faceted, a band axis) snaps: the mark draws
 * nothing until the new columns are there, as when it had no driver for them.
 *
 * An input missing for a moment is a change of position only if the scale it
 * is drawn under changed with it: a lifecycle replaced for another reason (a
 * fill) brings the same column back, and what is drawn meanwhile stays right.
 *
 * Plain state, no runes: the driver calls it from its commit effect, and
 * tests call it directly.
 */

/**
 * A column a switch travels between: on the GPU, and said what its rows are.
 * Two travel when their rows are the same ones in the same order: a table's
 * by rowid (`TableColumn`), or its entities by slot (`EntityColumn`).
 */
export interface SwitchColumn extends GpuColumn {
	readonly key: RowsKey & {
		/** What a column holds apart from its origin (TableColumnKey.base). */
		readonly base?: string;
	};
}

/** Whether two columns' rows are of one table in one order; its version is asked apart (release). */
function sameRows(a: SwitchColumn, b: SwitchColumn): boolean {
	return a.key.table === b.key.table && a.key.order === b.key.order;
}

/** What a switch needs of the renderer (BaseGPURenderer). */
export interface SwitchRenderer {
	holdColumns(count: number, entries: readonly (CopiedFrom & { axis: 'x' | 'y' })[]): boolean;
	releaseColumns(entries: readonly (readonly [binding: number, to: GPUBuffer])[]): void;
	whenMorphLands(fn: (() => void) | null): void;
	dropColumnMorph(binding: number): void;
	resolvedColumn(binding: number): ResolvedColumn | null;
	invalidateLayer(): void;
}

/** What a switch needs of the driver around it. */
export interface SwitchHost {
	/** Bind a table's column where it is, shared, to `binding` (the driver's binding records too). */
	bindShared(binding: number, column: SwitchColumn): void;
	/** `binding` is no longer bound to a shared column (it binds the morph's resolved buffer). */
	unbindShared(binding: number): void;
	/** What the culling reads `binding`'s positions from changed. */
	cullReads(binding: number, column: CullColumn | null): void;
	/** The scale the chart draws `axis` with now. */
	scale(axis: 'x' | 'y'): ChannelScale | null;
	/**
	 * What the columns committed on `axis` count from (the commit's origin,
	 * RendererCommit.originX/Y): read as the commit is noted, with its columns.
	 */
	origin(axis: 'x' | 'y'): number;
	/** Whether a switch may travel at all (not faceted, no band axis). */
	morphable(): boolean;
	/** Run `fn` after the current task's work (a microtask in the driver). */
	defer(fn: () => void): void;
	/**
	 * Draw nothing until the next commit: the positions are another column's
	 * now, under another scale, and cannot travel there. What is drawn would
	 * be the old column under the new scale.
	 */
	blank(): void;
}

/** An input as the driver has it: an array (not resident), a table's column, or none yet. */
export type SwitchInput = Float32Array | SwitchColumn | null | undefined;

interface Switch {
	/** The column it waits for: the new lifecycle's, not held; null until it has one. */
	awaited: SwitchColumn | null;
	/** That column once it is on the GPU and the dots travel to it: held. */
	incoming: SwitchColumn | null;
}

/**
 * Whether `next` holds `held`'s rows at another origin: a time column read
 * again (TableColumnKey.base), of the same table version and rows. Its
 * values name the same instants; only what they count from moved.
 */
function rebased(held: SwitchColumn, next: SwitchColumn): boolean {
	const a = held.key;
	const b = next.key;
	return (
		a.base !== undefined &&
		a.base === b.base &&
		sameRows(held, next) &&
		a.tableVersion === b.tableVersion &&
		held.length === next.length
	);
}

export class ColumnSwitches {
	#host: SwitchHost;
	#axes: readonly (readonly [binding: number, axis: 'x' | 'y'])[];
	/** The table columns held because they are bound (or were, and a switch still copies one). */
	#holds = new Map<number, SwitchColumn>();
	#switches = new Map<number, Switch>();
	/** The scale each binding was last committed under: a reference, read at a switch. */
	#drawnScales = new Map<number, ChannelScale>();
	/** What each binding's committed column counts from (SwitchHost.origin). */
	#drawnOrigins = new Map<number, number>();
	/** The rows the bound columns have: a switch travels only to as many. */
	#rows = 0;
	/** Moves with every switch: a landing scheduled before a later switch is not that switch's. */
	#generation = 0;

	constructor(host: SwitchHost, axes: readonly (readonly [binding: number, axis: 'x' | 'y'])[]) {
		this.#host = host;
		this.#axes = axes;
	}

	/** Whether `binding` is in a switch: bound to the morph, not to a column, until it lands. */
	moving(binding: number): boolean {
		return this.#switches.has(binding);
	}

	/** The columns held now, by binding (for tests and a test page). */
	get held(): ReadonlyMap<number, SwitchColumn> {
		return this.#holds;
	}

	/**
	 * The driver binds `column` to `binding`: held from now on, the one held
	 * before let go. Any binding (a fill's, a radius's): only x and y switch.
	 */
	keep(binding: number, column: SwitchColumn): void {
		const before = this.#holds.get(binding);
		if (before === column) return;
		if (!column.hold()) return;
		if (before && !this.#switches.has(binding)) before.release();
		this.#holds.set(binding, column);
	}

	/** No table column is bound to `binding` any more (an array is): nothing held for it. */
	letGo(binding: number, r: SwitchRenderer | null): void {
		const sw = this.#switches.get(binding);
		if (sw) {
			this.#switches.delete(binding);
			if (sw.incoming) sw.incoming.release();
			r?.dropColumnMorph(binding);
		}
		const held = this.#holds.get(binding);
		if (held) held.release();
		this.#holds.delete(binding);
	}

	/** After a commit: the scales its rows are drawn under, and their count, for a switch to start from. */
	noteDrawn(rows: number): void {
		for (const [binding, axis] of this.#axes) {
			const scale = this.#host.scale(axis);
			if (scale) this.#drawnScales.set(binding, scale);
			this.#drawnOrigins.set(binding, this.#host.origin(axis));
		}
		this.#rows = rows;
	}

	/**
	 * At the top of a commit: a bound table column whose input is now another
	 * one (or none yet: the lifecycle was replaced, the new column not read)
	 * starts a switch. The dots are held where they are drawn, and the culling
	 * reads them there.
	 */
	detect(r: SwitchRenderer, input: (binding: number) => SwitchInput): void {
		const entries: (CopiedFrom & { axis: 'x' | 'y' })[] = [];
		let blank = false;
		for (const [binding, axis] of this.#axes) {
			const held = this.#holds.get(binding);
			if (!held) continue;
			const data = input(binding);
			if (data instanceof Float32Array) continue; // not resident: the commit lets go
			const sw = this.#switches.get(binding);
			if (sw) {
				// The same switch, seen again: still waiting, or what it waits for
				// has a column now (the new lifecycle's, first seen), or arrived.
				// Back to the column it left is the same switch only while the
				// dots are held: travelling to another column, it is a new one.
				if (!data || data === sw.awaited || data === sw.incoming) continue;
				if (data === held && sw.incoming === null) continue;
				if (sw.awaited === null && sw.incoming === null) {
					sw.awaited = data;
					continue;
				}
				// Another column before this switch landed: a new switch, from the screen.
			} else if (
				(data === held || (data && rebased(held, data))) &&
				this.#host.scale(axis) === this.#drawnScales.get(binding)
			) {
				// The same column, or the same instants re-based (a time column read
				// again at another origin), under the same scale: not a switch. The
				// commit binds it in place, with the origin it counts from, and the
				// dots stay put. Under another scale (linear to log), the positions
				// changed: the dots travel to the same column, below.
				continue;
			} else if (!data && this.#host.scale(axis) === this.#drawnScales.get(binding)) {
				// Missing, under the same scale: not a change of position (yet).
				continue;
			}
			const now = this.#host.scale(axis);
			const moving = r.resolvedColumn(binding) !== null;
			const travels =
				!(data && !sameRows(data, held)) &&
				this.#canTravel(binding) &&
				(!now || foldScaleKind(now.scaleType) !== null) &&
				(moving || !!held.buffer);
			if (!travels) {
				blank = true;
				continue;
			}
			const scale = this.#drawnScales.get(binding)!;
			entries.push({
				binding,
				axis,
				from: moving
					? 'drawn'
					: {
							buffer: held.buffer!,
							params: paramsOf(scale, this.#drawnOrigins.get(binding) ?? 0),
							kind: foldScaleKind(scale.scaleType)!
						}
			});
		}
		if (blank) {
			// Nothing of this mark is drawn until its new columns are: every
			// position switch is dropped and its column let go of. Other
			// channels' columns (a fill's) stay held until the next commit.
			for (const [binding] of this.#axes) {
				this.letGo(binding, r);
				this.#host.unbindShared(binding);
			}
			this.#host.blank();
			r.invalidateLayer();
			return;
		}
		if (entries.length === 0) return;
		if (!r.holdColumns(this.#rows, entries)) return;
		this.#generation++;
		for (const { binding } of entries) {
			// A newer switch supersedes one whose new column was still on its way.
			const incoming = this.#switches.get(binding)?.incoming;
			if (incoming) incoming.release();
			const data = input(binding);
			this.#switches.set(binding, {
				awaited: data instanceof Float32Array ? null : (data ?? null),
				incoming: null
			});
			this.#host.unbindShared(binding);
			this.#host.cullReads(binding, r.resolvedColumn(binding));
		}
		r.invalidateLayer();
	}

	/**
	 * In a commit whose columns are all on the GPU: a switch whose new column
	 * is the one committed now travels to it, or, where it cannot (another
	 * table, table version or row count, an axis no longer continuous), snaps:
	 * the morph is dropped and the column bound as before.
	 */
	release(r: SwitchRenderer, input: (binding: number) => SwitchInput): void {
		// Every waiting switch's column on the GPU first: one clock moves them
		// all, and released for x while y's column is still read, it would carry
		// y off towards its old values under its new scale. Waiting, both stay
		// on their pixels and set off together.
		for (const [binding] of this.#axes) {
			const sw = this.#switches.get(binding);
			if (!sw || sw.incoming !== null) continue;
			const data = input(binding);
			if (!data || data instanceof Float32Array || !data.buffer) return;
		}
		const release: [number, GPUBuffer][] = [];
		for (const [binding, axis] of this.#axes) {
			const sw = this.#switches.get(binding);
			if (!sw || sw.incoming !== null) continue;
			const data = input(binding);
			if (!data || data instanceof Float32Array || !data.buffer) continue;
			const held = this.#holds.get(binding);
			const fits =
				!!held &&
				sameRows(data, held) &&
				data.key.tableVersion === held.key.tableVersion &&
				data.length === this.#rows &&
				foldScaleKind(this.#host.scale(axis)?.scaleType) !== null;
			if (!fits || !data.hold()) {
				this.#switches.delete(binding);
				r.dropColumnMorph(binding);
				continue;
			}
			sw.awaited = data;
			sw.incoming = data;
			release.push([binding, data.buffer]);
		}
		if (release.length === 0) return;
		r.releaseColumns(release);
		const generation = this.#generation;
		// The waiter is called inside the frame's encode: the rebinding waits,
		// and is skipped if another switch began meanwhile.
		r.whenMorphLands(() => {
			this.#host.defer(() => {
				if (generation === this.#generation) this.#land(r);
			});
		});
	}

	/** Every switch has landed: the new columns are bound where they are, shared, and the morph lets go. */
	#land(r: SwitchRenderer): void {
		for (const [binding, { incoming }] of this.#switches) {
			if (!incoming) continue;
			r.dropColumnMorph(binding);
			// `incoming` is held already (release): it becomes the bound column's
			// hold, and the outgoing one's goes. Switched back to the column it
			// left (A → B → A before B came), the two holds are one column's: one
			// of them goes.
			const outgoing = this.#holds.get(binding);
			if (outgoing) outgoing.release();
			this.#holds.set(binding, incoming);
			this.#switches.delete(binding);
			this.#host.bindShared(binding, incoming);
			this.#host.cullReads(binding, incoming);
		}
		r.invalidateLayer();
	}

	/** Whether a switch on `binding` can travel: drawn on a continuous axis, and the mark allows it. */
	#canTravel(binding: number): boolean {
		if (!this.#host.morphable()) return false;
		const scale = this.#drawnScales.get(binding);
		return !!scale && foldScaleKind(scale.scaleType) !== null;
	}

	/** The driver goes: every column held and every switch's new column let go; a landing scheduled does nothing. */
	destroy(): void {
		for (const binding of [...this.#holds.keys(), ...this.#switches.keys()]) {
			this.letGo(binding, null);
		}
		this.#generation++;
	}
}

/**
 * The params a scale draws with, as the morph reads them, for values counted
 * from `origin`: the scale's domain is counted from its GPU origin
 * (gpuOriginNow), which may have moved on since the column was committed (a
 * time column re-read at another origin while the switch starts), so it is
 * shifted by the difference, as the draw does (layer-origins.ts).
 */
export function paramsOf(scale: ChannelScale, origin: number): number[] {
	const g = scale.gpuState;
	const shift = (scale.gpuOriginNow ?? 0) - origin;
	return [g.domainMin + shift, g.domainMax + shift, g.domainScale, g.p4];
}
