import { describe, it, expect, beforeAll } from 'vitest';
import { ColumnSwitches, type SwitchInput, type SwitchRenderer } from './column-switches';
import { TableColumns, type TableColumn } from '$lib/gpu/TableColumns.svelte';
import type { ChannelScale } from '$lib/gpu/MorphedChannels';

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
	const resolved = new Map<number, { buffer: GPUBuffer | null; version: number }>();
	let landing: (() => void) | null = null;
	const renderer: SwitchRenderer = {
		holdColumns(count, entries) {
			for (const e of entries) {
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
	const deferred: (() => void)[] = [];
	let morphable = true;
	const switches = new ColumnSwitches(
		{
			columns: store,
			bindShared: (b, c) =>
				log.push(`bind ${b} ${c.buffer ? (c.buffer as never as { label: string }).label : '-'}`),
			unbindShared: (b) => log.push(`unbind ${b}`),
			cullReads: (b, c) =>
				log.push(`cull ${b} ${(c?.buffer as never as { label: string } | null)?.label ?? '-'}`),
			scale: (axis) => scales[axis],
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
	const commit = (x: TableColumn, y: TableColumn) => {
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
		input,
		read,
		commit,
		land,
		scales,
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

	it('where it cannot travel, draws nothing and lets go: another table, a log axis, a band', async () => {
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

		// Drawn on a log axis, or switching to one.
		const l = await setup();
		l.scales.x = { ...linear(1, 10), scaleType: 'log' };
		l.commit(await l.column('a'), await l.column('n'));
		l.switchX();
		l.switches.detect(l.renderer, l.read);
		expect(l.frame()).toEqual(blanks);
		const k = await setup();
		k.commit(await k.column('a'), await k.column('n'));
		k.switchX({ ...linear(1, 10), scaleType: 'log' });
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
