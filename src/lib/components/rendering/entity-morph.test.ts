import { beforeAll, describe, expect, it } from 'vitest';
import { EntityMorph, EntityUploads, resultColumns, type EntityInput } from './entity-morph';
import type {
	EntityChange,
	EntityColumns,
	EntityColumnsOptions,
	EntitySet
} from '$lib/gpu/EntityColumns';
import type { ChannelScale } from '$lib/gpu/MorphedChannels';
import type { GpuColumn } from '$lib/gpu/gpu-column';

/**
 * What a gather becomes: travel, or a snap. Against a renderer that records
 * what it is asked, and entity columns gathered by hand. The gather itself is
 * entity-columns.test.ts's, the morph morphed-channels.test.ts's.
 */

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUBufferUsage ??= { STORAGE: 128 };
});

const X = 0;
const Y = 1;
const R = 2;
const ALPHA = 3;
const COUNT = 4;

const linear = (min: number, max: number): ChannelScale => ({
	scaleType: 'linear',
	gpuState: { domainMin: min, domainMax: max, domainScale: 1 / (max - min), p4: 0 }
});

const column = (name: string, base?: string): GpuColumn =>
	({
		key: { table: 't', tableVersion: 1, order: 'rowid', base },
		buffer: { label: name },
		length: 40,
		version: 1,
		resident: true,
		hold: () => true,
		release() {}
	}) as unknown as GpuColumn;

const name = (buffer: GPUBuffer | null) => (buffer as unknown as { label: string }).label;

function setup() {
	const log: string[] = [];
	const deferred: (() => void)[] = [];
	const scales: Record<'x' | 'y', ChannelScale> = { x: linear(0, 10), y: linear(0, 1) };
	let landing: (() => void) | null = null;
	let canMorph = true;
	let options: EntityColumnsOptions | null = null;
	let made = 0;
	/** Each columns' label: the key its GPU work is registered under. */
	const madeLabels: string[] = [];
	/** Each columns' options, in order: a retired one's onGathered among them. */
	const allOptions: EntityColumnsOptions[] = [];
	/** The clocks the renderer was given (columnClock), and the chart clocks held and let go. */
	const clocks: string[] = [];
	const leases = { held: 0, released: 0 };
	/** The sets the host was told are drawn and still (EntityMorphHost.landed). */
	const still: string[] = [];
	const chartClock = { clock: { t: 1, version: 0 }, startTransition() {}, landed() {} };
	/** Whether what was gathered is what the sources are. */
	let current = false;
	let front = 0;
	const set = (which: string): EntitySet => {
		const of = (channel: string) => ({ buffer: { label: `${which}.${channel}` } });
		return {
			columns: { x: of('x'), y: of('y'), r: of('r'), fill: of('fill') },
			alpha: of('alpha'),
			present: { buffer: null, version: 1 },
			origins: { x: 0, y: 0 },
			from: {}
		} as unknown as EntitySet;
	};
	const sets = [set('a'), set('b')];
	const columns = {
		get current() {
			return current;
		},
		setSources: () => (current = false),
		landed: (s: EntitySet) => {
			front = sets.indexOf(s);
			log.push(`landed ${front === 0 ? 'a' : 'b'}`);
		},
		destroy: () => log.push('destroy')
	};
	const morph = new EntityMorph(
		{
			gpu: {} as never,
			label: 'm',
			charts: () => [],
			renderer: () => ({
				holdColumns(count, entries) {
					if (!canMorph) return false;
					for (const e of entries) {
						const from =
							e.from === 'drawn' ? 'drawn' : `${name(e.from.buffer)}@${e.from.params[0]}`;
						log.push(`hold ${e.binding}${e.axis ? ` ${e.axis}` : ''} ${count} ${from}`);
					}
					return true;
				},
				releaseColumns: (to) => log.push(`to ${to.map(([b, t]) => `${b}:${name(t)}`).join(' ')}`),
				whenMorphLands: (fn) => (landing = fn),
				dropColumnMorph: (b) => log.push(`drop ${b}`),
				bindColumn: (b, c) => log.push(`bind ${b} ${c}`),
				columnClock: (h) => clocks.push(h === chartClock ? 'chart' : h === null ? 'own' : '?')
			}),
			clockFor: () => {
				leases.held++;
				return {
					clock: chartClock as never,
					release: () => leases.released++
				};
			},
			scale: (axis) => scales[axis],
			landed: (s) => still.push(sets.indexOf(s) === 0 ? 'a' : 'b'),
			changed: () => log.push('changed'),
			held: () => log.push('held'),
			invalidate() {},
			defer: (fn) => deferred.push(fn),
			make: (o) => {
				made++;
				madeLabels.push(o.label);
				allOptions.push(o);
				options = o;
				// Each its own object (the behaviour shared), so retired columns are told apart.
				const own = Object.create(columns);
				own.setSources = (sources: unknown) =>
					sources === null ? log.push(`no sources ${o.label}`) : (current = false);
				return own as EntityColumns;
			}
		},
		[
			{ channel: 'x', binding: X, axis: 'x' },
			{ channel: 'y', binding: Y, axis: 'y' },
			{ channel: 'r', binding: R }
		],
		{ channel: 'alpha', binding: ALPHA }
	);
	const gdp = column('gdp');
	const input = (over: Record<string, GpuColumn> = {}): EntityInput => ({
		key: { table: 't', tableVersion: 1, order: 'by:country' },
		rows: 40,
		count: COUNT,
		slots: column('slot'),
		columns: { x: gdp, y: column('life'), r: column('pop'), fill: column('cat'), ...over },
		test: { kind: 'all' }
	});
	/** Gathered into the set not landed last, as EntityColumns does. */
	const gather = (change: Partial<EntityChange> = { rows: true }) => {
		const to = sets[front === 0 ? 1 : 0];
		current = true;
		options!.onGathered(to, null, { rows: false, columns: [], ...change });
		return to;
	};
	const take = () => log.splice(0);
	const runDeferred = () => {
		for (const fn of deferred.splice(0)) fn();
	};
	const land = () => {
		const fn = landing;
		landing = null;
		fn?.();
		runDeferred();
	};
	/** Drawn by entity, at rest, from set b. */
	const atRest = () => {
		const first = input();
		morph.update(first, false);
		gather();
		const drawn = morph.update(first, false);
		morph.noteDrawn();
		take();
		return { input: first, drawn };
	};
	return {
		morph,
		input,
		gather,
		take,
		land,
		runDeferred,
		atRest,
		scales,
		sets,
		gdp,
		landing: () => landing,
		made: () => made,
		madeLabels,
		allOptions,
		clocks,
		leases,
		still,
		noMorph: () => (canMorph = false)
	};
}

const ALL_TO_A = 'to 0:a.x 1:a.y 2:a.r 3:a.alpha';
const HOLD_B = ['hold 0 x 4 b.x@0', 'hold 1 y 4 b.y@0', 'hold 2 4 b.r@0', 'hold 3 4 b.alpha@0'];
const UNBIND = ['bind 0 null', 'bind 1 null', 'bind 2 null', 'bind 3 null'];
const DROP = ['drop 0', 'drop 1', 'drop 2', 'drop 3'];

describe('EntityMorph', () => {
	it('draws rows until the first set is gathered, and binds that at once', () => {
		const s = setup();
		const input = s.input();
		expect(s.morph.update(input, false)).toBeNull();
		s.gather();
		expect(s.take()).toEqual(['landed b', 'changed']);
		expect(s.morph.update(input, false)).toBe(s.sets[1]);
		expect(s.morph.travelling).toBe(false);
	});

	it('travels to another period, every channel on one clock, and lands on the set', () => {
		const s = setup();
		const { input } = s.atRest();
		const to = s.gather();
		expect(s.take()).toEqual([...HOLD_B, ...UNBIND, ALL_TO_A, 'changed']);
		expect(s.morph.update(input, false)).toBe(to);
		expect([X, Y, R, ALPHA].every((b) => s.morph.moving(b))).toBe(true);
		s.land();
		expect(s.take()).toEqual([...DROP, 'landed a', 'changed']);
		expect(s.morph.travelling).toBe(false);
		expect(s.morph.update(input, false)).toBe(to);
	});

	it('tells the host a set is still only when it lands, not when it starts', () => {
		const s = setup();
		s.atRest();
		expect(s.still.splice(0)).toEqual(['b']); // the first, bound at once
		s.gather();
		expect(s.still).toEqual([]);
		// Another period in mid-flight: gathered into the same set, which lands once.
		s.gather();
		expect(s.still).toEqual([]);
		s.land();
		expect(s.still).toEqual(['a']);
	});

	it('another period in mid-flight starts from the screen, and only it lands', () => {
		const s = setup();
		s.atRest();
		s.gather();
		s.take();
		// The first landing is queued in the frame that gathers the next.
		const first = s.landing()!;
		s.gather();
		expect(s.take()).toEqual([
			'hold 0 x 4 drawn',
			'hold 1 y 4 drawn',
			'hold 2 4 drawn',
			'hold 3 4 drawn',
			ALL_TO_A,
			'changed'
		]);
		first();
		s.runDeferred();
		expect(s.take()).toEqual([]);
		expect(s.morph.travelling).toBe(true);
		s.land();
		expect(s.take()).toContain('landed a');
	});

	describe('a change of x', () => {
		/** The lifecycle replaced: no input, and the new column's scale already. */
		function replaced(s: ReturnType<typeof setup>) {
			s.scales.x = linear(50, 80);
			return s.morph.update(null, true);
		}

		it('holds the dots on their pixels until the new column is gathered, then travels', () => {
			const s = setup();
			const { drawn } = s.atRest();
			expect(replaced(s)).toBe(drawn);
			expect(s.take()).toEqual(['hold 0 x 4 b.x@0', 'bind 0 null', 'held']);
			// Seen again, held once.
			s.morph.update(null, true);
			expect(s.take()).toEqual([]);
			const after = column('life_exp');
			s.morph.update(s.input({ x: after }), false);
			expect(s.take()).toEqual([]);
			s.gather({ columns: [{ channel: 'x', before: s.gdp, after }] });
			expect(s.take()).toEqual([
				'hold 0 x 4 drawn',
				...HOLD_B.slice(1),
				...UNBIND.slice(1),
				ALL_TO_A,
				'changed'
			]);
			expect(s.made()).toBe(1);
		});

		it('in the middle of a period change: from the screen, to the new column at the new period', () => {
			const s = setup();
			s.atRest();
			s.gather();
			s.take();
			const overtaken = s.landing()!;
			replaced(s);
			expect(s.take()).toEqual(['hold 0 x 4 drawn', 'held']);
			// The period's landing does not end what x has begun.
			overtaken();
			s.runDeferred();
			expect(s.take()).toEqual([]);
			const after = column('life_exp');
			s.morph.update(s.input({ x: after }), false);
			s.gather({ rows: true, columns: [{ channel: 'x', before: s.gdp, after }] });
			expect(s.take().slice(0, 5)).toEqual([
				'hold 0 x 4 drawn',
				'hold 1 y 4 drawn',
				'hold 2 4 drawn',
				'hold 3 4 drawn',
				ALL_TO_A
			]);
			s.land();
			expect(s.morph.travelling).toBe(false);
		});
	});

	it('a scale alone changed: released to the same values, with no gather to wait for', () => {
		const s = setup();
		const { input } = s.atRest();
		s.scales.x = linear(0, 100);
		s.morph.update(input, false);
		expect(s.take()).toEqual(['hold 0 x 4 b.x@0', 'bind 0 null', 'held', 'to 0:b.x']);
		s.land();
		expect(s.take()).toEqual(['drop 0', 'landed b', 'changed']);
	});

	describe('a time column read again at another origin', () => {
		const rebase = {
			columns: [
				{ channel: 'x', before: column('ts@0', 'time:ts'), after: column('ts@64', 'time:ts') }
			]
		};

		it('is bound in place: the same instants', () => {
			const s = setup();
			s.atRest();
			s.gather(rebase);
			expect(s.take()).toEqual(['landed a', 'changed']);
			expect(s.morph.travelling).toBe(false);
		});

		it('lands a flight it comes in, its own period or not', () => {
			for (const rows of [false, true]) {
				const s = setup();
				s.atRest();
				s.gather();
				s.take();
				const overtaken = s.landing()!;
				s.gather({ ...rebase, rows });
				expect(s.take()).toEqual([...DROP, 'landed a', 'changed']);
				overtaken();
				s.runDeferred();
				expect(s.take()).toEqual([]);
			}
		});

		it('another time column is not it: it travels', () => {
			const s = setup();
			s.atRest();
			s.gather({
				columns: [
					{ channel: 'x', before: column('ts', 'time:ts'), after: column('other', 'time:other') }
				]
			});
			expect(s.morph.travelling).toBe(true);
		});
	});

	it('a result counted from another origin is bound in place, as is one that catches up', () => {
		const s = setup();
		const { input } = s.atRest();
		(s.sets[0] as { origins: unknown }).origins = { x: 64, y: 0 };
		s.gather();
		expect(s.take()).toEqual(['landed a', 'changed']);
		const t = setup();
		t.atRest();
		t.morph.update({ ...input, lands: true }, false);
		t.gather();
		expect(t.take()).toEqual(['landed a', 'changed']);
	});

	it('a colour alone moves nothing, and lets what moves go on', () => {
		const fill = {
			columns: [{ channel: 'fill', before: column('cat'), after: column('region') }]
		};
		const s = setup();
		s.atRest();
		s.gather(fill);
		expect(s.take()).toEqual(['landed a', 'changed']);
		s.gather();
		s.take();
		s.gather(fill);
		expect(s.take()).toEqual(['changed']);
		expect(s.morph.travelling).toBe(true);
	});

	it('snaps where nothing can morph', () => {
		const s = setup();
		s.atRest();
		s.noMorph();
		s.gather();
		expect(s.take()).toEqual(['landed a', 'changed']);
	});

	it('holds what it is gathered from while the lifecycle is replaced, and lets go after', () => {
		const s = setup();
		const holders = new Map<string, number>();
		const counted = (of: string): GpuColumn => ({
			...column(of),
			hold: () => (holders.set(of, (holders.get(of) ?? 0) + 1), true),
			release: () => void holders.set(of, holders.get(of)! - 1)
		});
		const input = (x: string, bits: string): EntityInput => ({
			...s.input({ x: counted(x), y: counted('life') }),
			slots: counted('slot'),
			test: { kind: 'bits', bits: counted(bits) }
		});
		const held = () => [...holders].filter(([, n]) => n > 0);
		const first = input('gdp', 'mask');
		s.morph.update(first, false);
		s.gather();
		s.morph.update(first, false);
		s.morph.noteDrawn();
		const all = [
			['slot', 1],
			['gdp', 1],
			['life', 1],
			['mask', 1]
		];
		expect(held()).toEqual(all);
		// The lifecycle goes, and lets go of its own holds: these are what is left.
		s.morph.update(null, true);
		expect(held()).toEqual(all);
		// Its successor draws x from another column.
		s.morph.update(input('life_exp', 'mask'), false);
		expect(held()).toEqual([
			['slot', 1],
			['life', 1],
			['mask', 1],
			['life_exp', 1]
		]);
		s.morph.update(null, false);
		expect(held()).toEqual([]);
	});

	it('gives the entities up when the rows are drawn, and while pending keeps them', () => {
		const s = setup();
		const { drawn } = s.atRest();
		expect(s.morph.update(null, true)).toBe(drawn);
		s.gather();
		s.take();
		expect(s.morph.update(null, false)).toBeNull();
		expect(s.take()).toEqual([...DROP, 'destroy']);
		expect(s.morph.travelling).toBe(false);
	});

	it('begins again for other entities: another table, column or count', () => {
		const s = setup();
		const { input } = s.atRest();
		expect(s.morph.update({ ...input, count: 9 }, false)).toBeNull();
		expect(s.take()).toEqual(['destroy']);
		expect(s.made()).toBe(2);
	});

	it('destroyed in mid-flight, tells the renderer nothing', () => {
		const s = setup();
		s.atRest();
		s.gather();
		s.take();
		const landing = s.landing()!;
		s.morph.destroy();
		landing();
		s.runDeferred();
		expect(s.take()).toEqual(['destroy']);
	});
});

describe('resultColumns', () => {
	it('is every column whole, or nothing: one not there yet is waited for', () => {
		const slots = Float32Array.of(0, 1);
		const x = Float32Array.of(10, 11);
		expect(resultColumns(2, { slots, x })).toEqual({ slots, x });
		expect(resultColumns(2, { slots, x: null })).toBeNull();
		expect(resultColumns(2, { slots, x: Float32Array.of(10) })).toBeNull();
	});

	it('of no rows is empty columns, the same names: a mark resolves each to null', () => {
		const none = resultColumns(0, { slots: null, x: null, r: null })!;
		expect(Object.keys(none)).toEqual(['slots', 'x', 'r']);
		expect(Object.values(none).every((column) => column.length === 0)).toBe(true);
	});
});

describe('EntityUploads', () => {
	it('has room for more rows than there were entities: a table that grew unsaid', () => {
		const writes: { size: number; bytes: number }[] = [];
		const retired: unknown[] = [];
		const device = {
			createBuffer: (d: { size: number }) => ({ size: d.size }),
			queue: {
				writeBuffer: (b: { size: number }, _at: number, data: Float32Array) =>
					writes.push({ size: b.size, bytes: data.byteLength })
			}
		} as unknown as GPUDevice;
		const uploads = new EntityUploads(
			{
				device,
				registerEntityWork() {},
				removeEntityWork() {},
				retire: (b) => retired.push(b)
			},
			'm'
		);
		const take = (rows: number) =>
			uploads.take({
				key: { table: 't', tableVersion: 1, order: 'by:e' },
				count: 2,
				slots: new Float32Array(rows),
				columns: { x: new Float32Array(rows) }
			})!;
		const first = take(1);
		take(3);
		expect(writes.every(({ size, bytes }) => bytes <= size)).toBe(true);
		expect(retired).toHaveLength(2);
		// Fewer again: the same buffers.
		const third = take(2);
		expect(retired).toHaveLength(2);
		expect(third.rows).toBe(2);
		expect(third.slots).not.toBe(first.slots);
	});

	it('hands each upload its result, to be told back on landing', () => {
		const device = {
			createBuffer: (d: { size: number }) => ({ size: d.size }),
			queue: { writeBuffer() {} }
		} as unknown as GPUDevice;
		const uploads = new EntityUploads(
			{ device, registerEntityWork() {}, removeEntityWork() {}, retire() {} },
			'm'
		);
		const result = {
			key: { table: 't', tableVersion: 1, order: 'by:e' },
			count: 2,
			slots: new Float32Array(2),
			columns: { label: new Float32Array(2) }
		};
		expect(uploads.take(result)!.result).toBe(result);
	});
});

describe('the chart clock', () => {
	it('is held with the columns, given to the renderer for a travel, and let go of on landing', () => {
		const s = setup();
		s.atRest();
		expect(s.leases).toEqual({ held: 1, released: 0 });
		// The first set is bound, not travelled to: no clock asked for.
		expect(s.clocks).toEqual([]);
		s.morph.update(s.input({ x: column('life') }), false);
		s.gather({ rows: true });
		expect(s.clocks).toEqual(['chart']);
		s.land();
		expect(s.clocks).toEqual(['chart', 'own']);
		s.morph.clear();
		expect(s.leases).toEqual({ held: 1, released: 1 });
	});
});

describe('other channels of the same entities', () => {
	it('keep what is drawn on the screen, travel from it, and let the old columns go on landing', () => {
		const s = setup();
		s.atRest();
		// A label (or a colour) joins: the same entities, another channel set.
		s.morph.update(s.input({ label: column('label') }), false);
		expect(s.made()).toBe(2);
		// Each registers its work under its own key: letting the old go keeps the new's.
		expect(new Set(s.madeLabels).size).toBe(2);
		expect(s.take()).not.toContain('destroy');
		s.gather({ rows: true });
		const log = s.take();
		// From the set drawn (b), not snapped to the new one.
		expect(log).toEqual(expect.arrayContaining(HOLD_B));
		expect(log).not.toContain('destroy');
		s.land();
		expect(s.take()).toContain('destroy');
	});

	it('the columns retired gather no more, and a gather of theirs deferred before is ignored', () => {
		const s = setup();
		s.atRest();
		s.morph.update(s.input({ label: column('label') }), false);
		expect(s.take()).toContain('no sources m/1');
		// A gather the old columns had deferred, arriving now.
		s.allOptions[0].onGathered(s.sets[0], null, { rows: true, columns: [] });
		expect(s.take()).toEqual([]);
		// The new columns' gather travels as before.
		s.gather({ rows: true });
		expect(s.take()).toEqual(expect.arrayContaining(HOLD_B));
	});

	it('other entities (another count) start again', () => {
		const s = setup();
		s.atRest();
		s.morph.update({ ...s.input(), count: COUNT + 1 }, false);
		expect(s.take()).toContain('destroy');
	});
});
