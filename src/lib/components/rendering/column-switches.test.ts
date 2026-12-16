import { describe, it, expect, beforeAll } from 'vitest';
import {
	ColumnSwitches,
	type SwitchColumn,
	type SwitchInput,
	type SwitchRenderer
} from './column-switches';
import { TableColumns } from '$lib/gpu/TableColumns.svelte';
import type { ChannelScale, CopiedFrom } from '$lib/gpu/MorphedChannels';

/**
 * A column switch's bookkeeping, against the real column store (its holds,
 * releases and drops) and a renderer that records what it is asked. The
 * renderer's morph itself is tested in morphed-channels and column-morph.
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= {
		COPY_SRC: 4,
		COPY_DST: 8,
		VERTEX: 32,
		STORAGE: 128
	};
});

const X = 0;
const Y = 1;
const ROWS = 4;

const linear = (min: number, max: number): ChannelScale => ({
	scaleType: 'linear',
	gpuState: { domainMin: min, domainMax: max, domainScale: 1 / (max - min), p4: 0 }
});
/** A log scale over [min, max], packed as the GPU reads it (ln of the domain). */
const log = (min: number, max: number): ChannelScale => ({
	scaleType: 'log',
	gpuState: {
		domainMin: Math.log(min),
		domainMax: Math.log(max),
		domainScale: 1 / (Math.log(max) - Math.log(min)),
		p4: 0
	}
});

function setup() {
	const store = new TableColumns({
		device: {
			createBuffer: (d: { label: string }) => ({ label: d.label }),
			queue: { writeBuffer: () => {} }
		} as never,
		retire: () => {}
	});
	/** A column of table `t` (or `table`) on the GPU, held by its lifecycle, as a mark's is. */
	const column = async (name: string, rows = ROWS, table = 't', tableVersion = 1) => {
		const c = store.acquire(
			{ table, tableVersion, expr: `f32:"${name}"`, order: 'rowid' },
			async () => [new Float32Array(rows)]
		);
		await c.ready;
		return c;
	};
	const log: string[] = [];
	/** Every hold's entries, as the renderer was given them. */
	const holds: CopiedFrom[] = [];
	const resolved = new Map<number, { buffer: GPUBuffer | null; version: number }>();
	let landing: (() => void) | null = null;
	const renderer: SwitchRenderer = {
		holdColumns(count, entries) {
			for (const e of entries) {
				holds.push(e);
				resolved.set(e.binding, {
					buffer: { label: `resolved-${e.binding}` } as never,
					version: 1
				});
				const from =
					e.from === 'drawn'
						? 'drawn'
						: `${(e.from.buffer as never as { label: string }).label} @${e.from.params[0]}`;
				log.push(`hold ${e.axis} ${count} from ${from}`);
			}
			return true;
		},
		releaseColumns(entries) {
			for (const [b, buffer] of entries)
				log.push(`release ${b} to ${(buffer as never as { label: string }).label}`);
		},
		whenMorphLands(fn) {
			landing = fn;
		},
		dropColumnMorph(b) {
			resolved.delete(b);
			log.push(`drop ${b}`);
		},
		resolvedColumn: (b) => resolved.get(b) ?? null,
		invalidateLayer() {}
	};
	const scales: Record<'x' | 'y', ChannelScale> = { x: linear(0, 1), y: linear(35, 65) };
	/** What the committed columns on each axis count from (the commit's origins). */
	const origins: Record<'x' | 'y', number> = { x: 0, y: 0 };
	const deferred: (() => void)[] = [];
	let morphable = true;
	const switches = new ColumnSwitches(
		{
			bindShared: (b, c) =>
				log.push(`bind ${b} ${c.buffer ? (c.buffer as never as { label: string }).label : '-'}`),
			unbindShared: (b) => log.push(`unbind ${b}`),
			cullReads: (b, c) =>
				log.push(`cull ${b} ${(c?.buffer as never as { label: string } | null)?.label ?? '-'}`),
			scale: (axis) => scales[axis],
			origin: (axis) => origins[axis],
			morphable: () => morphable,
			defer: (fn) => deferred.push(fn),
			blank: () => log.push('blank')
		},
		[
			[X, 'x'],
			[Y, 'y']
		]
	);
	const input: Record<number, SwitchInput> = {};
	const read = (b: number) => input[b];
	/** The driver binds x and y to these columns and commits: held by it from now. */
	const commit = (x: SwitchColumn, y: SwitchColumn) => {
		input[X] = x;
		input[Y] = y;
		switches.keep(X, x);
		switches.keep(Y, y);
		switches.noteDrawn(ROWS);
	};
	/** x switches: its input is missing for now, and the chart's x scale is the new column's. */
	const switchX = (scale: ChannelScale = linear(35, 65)) => {
		input[X] = null;
		scales.x = scale;
	};
	/** The morph's waiter only, as in a frame's encode: its rebind is queued, not run. */
	const landFrameOnly = () => {
		landing?.();
		landing = null;
	};
	/** The queued rebinds run. */
	const runDeferred = () => {
		for (const fn of deferred.splice(0)) fn();
	};
	/** The landing: the morph's waiter in a frame, then the deferred rebind. */
	const land = () => {
		landing?.();
		landing = null;
		for (const fn of deferred.splice(0)) fn();
	};
	return {
		store,
		column,
		switches,
		renderer,
		log,
		holds,
		input,
		read,
		commit,
		land,
		scales,
		origins,
		deferred,
		noMorph: () => (morphable = false),
		switchX,
		landFrameOnly,
		runDeferred,
		frame: () => {
			const issued = [...log];
			log.length = 0;
			return issued;
		}
	};
}

describe('a column switch', () => {
	it('holds the dots where they are drawn, the outgoing column outliving its lifecycle', async () => {
		const s = await setup();
		const uniform = await s.column('uniform');
		const normal = await s.column('normal');
		s.commit(uniform, normal);
		s.frame();
		// x changes: the old lifecycle lets go of its columns; the new has none yet.
		s.store.release(uniform);
		s.store.release(normal);
		s.switchX();
		s.switches.detect(s.renderer, s.read);
		expect(s.frame()).toEqual([
			'hold x 4 from table-column t f32:"uniform" @0',
			'unbind 0',
			'cull 0 resolved-0'
		]);
		// Still on the GPU: the switch holds it.
		expect(uniform.buffer).not.toBeNull();
		expect(s.switches.moving(X)).toBe(true);
		expect(s.switches.moving(Y)).toBe(false);
	});

	it('keeps a fill column it binds through the switch, and lets it go when told', async () => {
		const s = await setup();
		const FILL = 4;
		const cat = await s.column('cat');
		s.commit(await s.column('uniform'), await s.column('normal'));
		s.switches.keep(FILL, cat);
		s.frame();
		// x changes: the old lifecycle lets go of every column it read, the fill's too.
		s.store.release(cat);
		s.switchX();
		s.switches.detect(s.renderer, s.read);
		// Only x switches; the fill is still on the GPU, held by the driver.
		expect(s.frame().filter((line) => line.includes('cat'))).toEqual([]);
		expect(cat.buffer).not.toBeNull();
		expect(s.switches.held.get(FILL)).toBe(cat);
		// Colour no longer from a column: the driver lets go, and the last holder is gone.
		s.switches.letGo(FILL, s.renderer);
		expect(s.switches.held.has(FILL)).toBe(false);
		expect(cat.holders).toBe(0);
	});

	it('seen again while it waits, it is the same switch: held once', async () => {
		const s = await setup();
		const a = await s.column('a');
		s.commit(a, await s.column('n'));
		s.store.release(a);
		s.switchX();
		s.switches.detect(s.renderer, s.read);
		s.frame();
		const b = s.store.acquire(
			{ table: 't', tableVersion: 1, expr: 'f32:"b"', order: 'rowid' },
			() => new Promise(() => {})
		);
		s.input[X] = b; // the new lifecycle's column, not read yet
		s.switches.detect(s.renderer, s.read);
		s.switches.detect(s.renderer, s.read);
		expect(s.frame()).toEqual([]);
	});

	it('travels to the new column once it is on the GPU, and lands on it, shared', async () => {
		const s = await setup();
		const a = await s.column('a');
		const n = await s.column('n');
		s.commit(a, n);
		s.store.release(a);
		s.switchX();
		s.switches.detect(s.renderer, s.read);
		const b = await s.column('b');
		s.input[X] = b;
		s.switches.detect(s.renderer, s.read);
		s.switches.release(s.renderer, s.read);
		s.frame();
		s.land();
		expect(s.frame()).toEqual([
			'drop 0',
			'bind 0 table-column t f32:"b"',
			'cull 0 table-column t f32:"b"'
		]);
		expect(s.switches.moving(X)).toBe(false);
		// The outgoing column is let go of; the new one is held by its lifecycle and the driver.
		expect(a.buffer).toBeNull();
		expect(b.holders).toBe(2);
		expect(s.switches.held.get(X)).toBe(b);
	});

	it('another switch before it lands starts from the screen; the earlier landing does nothing', async () => {
		const s = await setup();
		const a = await s.column('a');
		s.commit(a, await s.column('n'));
		s.store.release(a);
		s.switchX();
		s.switches.detect(s.renderer, s.read);
		const b = await s.column('b');
		s.input[X] = b;
		s.switches.release(s.renderer, s.read);
		s.frame();
		// Halfway to b, x switches to c (b's lifecycle lets go of it).
		s.store.release(b);
		const c = await s.column('c');
		s.input[X] = c;
		s.switches.detect(s.renderer, s.read);
		expect(s.frame()).toEqual(['hold x 4 from drawn', 'unbind 0', 'cull 0 resolved-0']);
		// b's landing, scheduled before: nothing.
		s.land();
		expect(s.frame()).toEqual([]);
		expect(b.buffer).toBeNull();
		s.switches.release(s.renderer, s.read);
		s.land();
		expect(s.frame()).toEqual([
			'release 0 to table-column t f32:"c"',
			'drop 0',
			'bind 0 table-column t f32:"c"',
			'cull 0 table-column t f32:"c"'
		]);
		expect(a.buffer).toBeNull();
	});

	it('x and y switched together travel together: one column ready waits for the other', async () => {
		const s = await setup();
		s.commit(await s.column('uniform'), await s.column('normal'));
		// x to a column already on the GPU, y to one still being read.
		s.switchX();
		s.input[Y] = null;
		s.scales.y = linear(0, 200);
		s.switches.detect(s.renderer, s.read);
		s.frame();
		s.input[X] = await s.column('cached');
		let finish = () => {};
		const skewed = s.store.acquire(
			{ table: 't', tableVersion: 1, expr: 'f32:"skewed"', order: 'rowid' },
			() => new Promise((res) => (finish = () => res([new Float32Array(ROWS)])))
		);
		s.input[Y] = skewed;
		s.switches.detect(s.renderer, s.read);
		s.switches.release(s.renderer, s.read);
		// Released for x alone, the one clock would carry y off before its column is there.
		expect(s.frame()).toEqual([]);
		// y's column is read: both go, in one release.
		finish();
		await skewed.ready;
		s.switches.release(s.renderer, s.read);
		expect(s.frame()).toEqual([
			'release 0 to table-column t f32:"cached"',
			'release 1 to table-column t f32:"skewed"'
		]);
	});

	it('a landing already queued when a newer switch is released does not land the newer one', async () => {
		const s = await setup();
		const a = await s.column('a');
		s.commit(a, await s.column('n'));
		s.store.release(a);
		s.switchX();
		s.switches.detect(s.renderer, s.read);
		const b = await s.column('b');
		s.input[X] = b;
		s.switches.release(s.renderer, s.read);
		// b's morph lands in a frame: its rebind is queued, not yet run.
		s.landFrameOnly();
		// Before it runs, x switches to c, and c is read at once.
		s.store.release(b);
		const c = await s.column('c');
		s.input[X] = c;
		s.switches.detect(s.renderer, s.read);
		s.switches.release(s.renderer, s.read);
		s.frame();
		s.runDeferred();
		// c is still travelling: nothing was rebound.
		expect(s.frame()).toEqual([]);
		expect(s.switches.moving(X)).toBe(true);
	});

	it('switched back while travelling to the new column: a new switch, from the screen', async () => {
		const s = await setup();
		const normal = await s.column('normal');
		s.commit(normal, await s.column('n'));
		const old = s.scales.x;
		s.switchX();
		s.switches.detect(s.renderer, s.read);
		const skewed = await s.column('skewed');
		s.input[X] = skewed;
		s.switches.release(s.renderer, s.read);
		s.frame();
		// Halfway to skewed, x goes back to normal (still held by its lifecycle here).
		s.store.release(skewed);
		s.input[X] = normal;
		s.scales.x = old;
		s.switches.detect(s.renderer, s.read);
		expect(s.frame()).toEqual(['hold x 4 from drawn', 'unbind 0', 'cull 0 resolved-0']);
		s.switches.release(s.renderer, s.read);
		s.land();
		expect(s.frame()).toEqual([
			'release 0 to table-column t f32:"normal"',
			'drop 0',
			'bind 0 table-column t f32:"normal"',
			'cull 0 table-column t f32:"normal"'
		]);
		// It lands on normal: held by its lifecycle and the driver, skewed let go of.
		expect(s.switches.held.get(X)).toBe(normal);
		expect(normal.holders).toBe(2);
		expect(skewed.buffer).toBeNull();
	});

	it('switched back before the new column came, it travels back and holds the column once', async () => {
		const s = await setup();
		const a = await s.column('a');
		s.commit(a, await s.column('n'));
		s.switchX(); // a's lifecycle still holds a: a quick switch back
		s.switches.detect(s.renderer, s.read);
		s.input[X] = a;
		s.switches.detect(s.renderer, s.read);
		s.switches.release(s.renderer, s.read);
		s.land();
		expect(s.frame()).toEqual([
			'hold x 4 from table-column t f32:"a" @0',
			'unbind 0',
			'cull 0 resolved-0',
			'release 0 to table-column t f32:"a"',
			'drop 0',
			'bind 0 table-column t f32:"a"',
			'cull 0 table-column t f32:"a"'
		]);
		// Its lifecycle's and the driver's: no hold left over.
		expect(a.holders).toBe(2);
	});

	it('where it cannot travel, draws nothing and lets go: another table, a band, not morphable', async () => {
		const blanks = ['unbind 0', 'unbind 1', 'blank'];
		// Another table.
		const t = await setup();
		const ta = await t.column('a');
		t.commit(ta, await t.column('n'));
		t.store.release(ta);
		t.input[X] = await t.column('z', ROWS, 'other');
		t.switches.detect(t.renderer, t.read);
		expect(t.frame()).toEqual(blanks);
		expect(ta.buffer).toBeNull();
		expect(t.switches.held.size).toBe(0);

		// Switching to an axis that is not continuous (a band scale).
		const k = await setup();
		k.commit(await k.column('a'), await k.column('n'));
		k.switchX({ ...linear(0, 1), scaleType: 'band' });
		k.switches.detect(k.renderer, k.read);
		expect(k.frame()).toEqual(blanks);

		// The mark does not allow it (faceted, a band axis).
		const b = await setup();
		b.commit(await b.column('a'), await b.column('n'));
		b.noMorph();
		b.switchX();
		b.switches.detect(b.renderer, b.read);
		expect(b.frame()).toEqual(blanks);
	});

	it('snaps when the new column is another row count: the morph is dropped as it is read', async () => {
		const r = await setup();
		r.commit(await r.column('a'), await r.column('n'));
		r.switchX();
		r.switches.detect(r.renderer, r.read);
		r.input[X] = await r.column('b', ROWS + 1);
		r.switches.release(r.renderer, r.read);
		expect(r.frame().slice(-1)).toEqual(['drop 0']);
		expect(r.switches.moving(X)).toBe(false);
	});

	it('an input missing under the same scale is not a switch: the last frame stands', async () => {
		// A fill change replaces the lifecycle too: x is missing for a moment,
		// then the same column (still held) is back, under the same scale.
		const s = await setup();
		const a = await s.column('a');
		s.commit(a, await s.column('n'));
		s.store.release(a);
		s.input[X] = null;
		s.switches.detect(s.renderer, s.read);
		expect(s.frame()).toEqual([]);
		const again = s.store.acquire(a.key, async () => [new Float32Array(ROWS)]);
		expect(again).toBe(a);
		s.input[X] = again;
		s.switches.detect(s.renderer, s.read);
		expect(s.frame()).toEqual([]);
		expect(a.buffer).not.toBeNull();
	});

	it('lets go of everything: an array bound instead, or the driver going', async () => {
		const s = await setup();
		const a = await s.column('a');
		const n = await s.column('n');
		s.commit(a, n);
		s.store.release(a);
		s.switchX();
		s.switches.detect(s.renderer, s.read);
		// x is a query result now (not resident): the switch and its hold go.
		s.switches.letGo(X, s.renderer);
		expect(s.frame()).toContain('drop 0');
		expect(a.buffer).toBeNull();
		expect(s.switches.held.has(X)).toBe(false);

		s.store.release(n);
		expect(n.buffer).not.toBeNull(); // still the driver's
		s.switches.destroy();
		expect(n.buffer).toBeNull();
	});

	it('the driver going mid-switch: no column left held, and a landing scheduled does nothing', async () => {
		const s = await setup();
		const a = await s.column('a');
		s.commit(a, await s.column('n'));
		s.store.release(a);
		s.switchX();
		s.switches.detect(s.renderer, s.read);
		const b = await s.column('b');
		s.input[X] = b;
		s.switches.release(s.renderer, s.read);
		s.switches.destroy();
		s.frame();
		s.land();
		expect(s.frame()).toEqual([]);
		expect(a.buffer).toBeNull();
		// b: its lifecycle's hold only.
		expect(b.holders).toBe(1);
	});
});

describe('a switch across kinds of scale', () => {
	it('a linear column to a log one travels, from the kind it was drawn with', async () => {
		const s = await setup();
		const a = await s.column('a');
		s.commit(a, await s.column('n'));
		s.store.release(a);
		s.switchX(log(1, 100));
		s.switches.detect(s.renderer, s.read);
		expect(s.frame()).toEqual([
			'hold x 4 from table-column t f32:"a" @0',
			'unbind 0',
			'cull 0 resolved-0'
		]);
		const from = s.holds[0].from;
		expect(from !== 'drawn' && from.kind).toBe('linear');
		const b = await s.column('b');
		s.input[X] = b;
		s.switches.release(s.renderer, s.read);
		s.land();
		expect(s.switches.held.get(X)).toBe(b);
		expect(b.holders).toBe(2);
		expect(a.buffer).toBeNull();
	});

	it('drawn on a log axis, a switch starts from log params, said to be log', async () => {
		const s = await setup();
		s.scales.x = log(1, 100);
		s.commit(await s.column('a'), await s.column('n'));
		s.switchX(linear(0, 1));
		s.switches.detect(s.renderer, s.read);
		const from = s.holds[0].from;
		expect(from !== 'drawn' && from.kind).toBe('log');
		expect(from !== 'drawn' && from.params[0]).toBe(0); // ln 1
	});

	it('the same column under a new scale (linear to log) travels back to it, held once', async () => {
		// The command palette's x scale: the column stays (the store gives the
		// new lifecycle the same one), the chart's x scale is another.
		const s = await setup();
		const a = await s.column('a');
		const n = await s.column('n');
		s.commit(a, n);
		s.frame();
		s.scales.x = log(1, 100);
		s.switches.detect(s.renderer, s.read);
		s.switches.release(s.renderer, s.read);
		s.switches.noteDrawn(ROWS); // the commit goes on, under the new scale
		expect(s.frame()).toEqual([
			'hold x 4 from table-column t f32:"a" @0',
			'unbind 0',
			'cull 0 resolved-0',
			'release 0 to table-column t f32:"a"'
		]);
		const from = s.holds[0].from;
		expect(from !== 'drawn' && from.kind).toBe('linear');
		expect(s.switches.moving(Y)).toBe(false);
		// Seen again while it travels: the same switch.
		s.switches.detect(s.renderer, s.read);
		expect(s.frame()).toEqual([]);
		s.land();
		expect(s.frame()).toEqual([
			'drop 0',
			'bind 0 table-column t f32:"a"',
			'cull 0 table-column t f32:"a"'
		]);
		// Its lifecycle's and the driver's: the switch's own hold went at the landing.
		expect(a.holders).toBe(2);
		expect(s.switches.held.get(X)).toBe(a);
		// At rest under the new scale: nothing more.
		s.switches.detect(s.renderer, s.read);
		expect(s.frame()).toEqual([]);
	});

	it('the same column, missing for a moment while the scale changes kind, travels back to it', async () => {
		// The lifecycle is replaced with the scale: its column is missing until
		// the new one acquires the same column again.
		const s = await setup();
		const a = await s.column('a');
		s.commit(a, await s.column('n'));
		s.store.release(a); // the old lifecycle's hold
		s.switchX(log(1, 100));
		s.switches.detect(s.renderer, s.read);
		expect(s.switches.moving(X)).toBe(true);
		const again = s.store.acquire(a.key, async () => [new Float32Array(ROWS)]);
		expect(again).toBe(a);
		s.input[X] = again;
		s.switches.detect(s.renderer, s.read);
		s.switches.release(s.renderer, s.read);
		s.land();
		expect(s.frame()).toEqual([
			'hold x 4 from table-column t f32:"a" @0',
			'unbind 0',
			'cull 0 resolved-0',
			'release 0 to table-column t f32:"a"',
			'drop 0',
			'bind 0 table-column t f32:"a"',
			'cull 0 table-column t f32:"a"'
		]);
		expect(a.holders).toBe(2);
	});

	it('the same column under the same kind but another scale object travels too', async () => {
		const s = await setup();
		s.commit(await s.column('a'), await s.column('n'));
		s.scales.x = linear(10, 20);
		s.switches.detect(s.renderer, s.read);
		expect(s.switches.moving(X)).toBe(true);
	});
});

describe('a switch from a time column whose scale origin moved since its commit', () => {
	it("starts from the params counted from the column's own origin", async () => {
		// Committed counting from 1000; the scale's GPU origin has moved to 1500
		// (a re-read at the new origin is on its way): its domain [200, 300] is
		// [1700, 1800], which the held column counts as [700, 800].
		const s = await setup();
		s.origins.x = 1000;
		const time = (originNow: number): ChannelScale => ({
			scaleType: 'time',
			gpuOriginNow: originNow,
			gpuState: { domainMin: 200, domainMax: 300, domainScale: 1 / 100, p4: 0 }
		});
		s.scales.x = time(1000);
		const a = await s.column('a');
		s.commit(a, await s.column('n'));
		(s.scales.x as { gpuOriginNow: number }).gpuOriginNow = 1500;
		s.store.release(a);
		s.switchX(linear(0, 1));
		s.switches.detect(s.renderer, s.read);
		const from = s.holds[0].from;
		expect(from !== 'drawn' && Array.from(from.params)).toEqual([700, 800, 1 / 100, 0]);
		expect(from !== 'drawn' && from.kind).toBe('linear');
	});

	it("with the origins equal, the params are the scale's own", async () => {
		const s = await setup();
		s.origins.x = 1500;
		s.scales.x = {
			scaleType: 'time',
			gpuOriginNow: 1500,
			gpuState: { domainMin: 200, domainMax: 300, domainScale: 1 / 100, p4: 0 }
		};
		const a = await s.column('a');
		s.commit(a, await s.column('n'));
		s.store.release(a);
		s.switchX(linear(0, 1));
		s.switches.detect(s.renderer, s.read);
		const from = s.holds[0].from;
		expect(from !== 'drawn' && from.params[0]).toBe(200);
	});
});

describe("columns of a table's entities", () => {
	/** A column of `t`'s entities by `by`, by slot: not the store's. */
	const entityColumn = (name: string, by: string, length = ROWS): SwitchColumn => ({
		key: { table: 't', tableVersion: 1, order: `by:${by}` },
		buffer: { label: name } as never,
		length,
		version: 1,
		resident: true,
		hold: () => true,
		release() {}
	});

	it('travel between each other', async () => {
		const s = setup();
		s.commit(entityColumn('gdp', 'country'), entityColumn('life', 'country'));
		s.frame();
		s.input[X] = entityColumn('pop', 'country');
		s.switches.detect(s.renderer, s.read);
		s.switches.release(s.renderer, s.read);
		expect(s.frame()).toEqual([
			'hold x 4 from gdp @0',
			'unbind 0',
			'cull 0 resolved-0',
			'release 0 to pop'
		]);
	});

	it.each([
		['the rows they are of', () => null],
		['entities by another column', () => 'region']
	])('never to %s, though the table and the count are the same', async (_name, by) => {
		const s = setup();
		s.commit(entityColumn('gdp', 'country'), entityColumn('life', 'country'));
		s.frame();
		const other = by();
		s.input[X] = other === null ? await s.column('gdp') : entityColumn('gdp', other);
		s.switches.detect(s.renderer, s.read);
		expect(s.frame()).toContain('blank');
		expect(s.switches.moving(X)).toBe(false);
	});
});

describe('a time column re-based (read again at another origin)', () => {
	/** A time column of `t` at origin `from` on the GPU: the same base, another key. */
	const timeColumn = async (
		s: ReturnType<typeof setup>,
		from: number,
		base = 'time:"ts"',
		tableVersion = 1
	) => {
		const c = s.store.acquire(
			{
				table: 't',
				tableVersion,
				expr: `f32:CAST((epoch("ts") - ${from}) AS REAL)`,
				order: 'rowid',
				base
			},
			async () => [new Float32Array(ROWS)]
		);
		await c.ready;
		return c;
	};

	it('is no switch: nothing held or morphed, the new column bound in its place', async () => {
		const s = setup();
		const a = await timeColumn(s, 1000);
		const y = await s.column('y');
		s.commit(a, y);
		s.frame();
		const b = await timeColumn(s, 2024);
		s.input[X] = b;
		s.switches.detect(s.renderer, s.read);
		expect(s.frame()).toEqual([]);
		expect(s.switches.moving(X)).toBe(false);
		// The commit keeps it as it binds it: the old column let go, the new held.
		s.switches.keep(X, b);
		expect(s.switches.held.get(X)).toBe(b);
	});

	it('another column is still a switch: another base, or another table version', async () => {
		for (const [base, version] of [
			['time:"other"', 1],
			['time:"ts"', 2]
		] as const) {
			const s = setup();
			const a = await timeColumn(s, 1000);
			const y = await s.column('y');
			s.commit(a, y);
			s.frame();
			s.input[X] = await timeColumn(s, 2024, base, version);
			s.switches.detect(s.renderer, s.read);
			expect(s.switches.moving(X)).toBe(true);
		}
	});
});
