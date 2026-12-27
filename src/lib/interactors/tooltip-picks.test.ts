import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scaleLinear } from 'd3-scale';
import type { PickAnswer, PickRequest } from '$lib/gpu/Picks';
import { TooltipManager, type ChartPicks } from './TooltipManager.svelte';

/** Hovers and clicks on marks whose row is picked on the GPU (TooltipPick). */

type Asked = Omit<PickRequest, 'chartId'> & {
	answer: (a: Partial<PickAnswer> | null) => Promise<void>;
	cancelled: boolean;
	/** Whether a frame has taken it. */
	sent: boolean;
};

let atRest: boolean;
let asked: Asked[];
let now: number;
const queries: string[] = [];
/** What a lookup in a table finds. */
let looked: Record<string, unknown>[] = [];

const settle = async () => {
	for (let i = 0; i < 10; i++) await Promise.resolve();
};

const picks: ChartPicks = {
	atRest: () => atRest,
	request(pick) {
		let resolve!: (a: PickAnswer | null) => void;
		const answer = new Promise<PickAnswer | null>((r) => (resolve = r));
		const one: Asked = {
			...pick,
			cancelled: false,
			sent: true,
			answer: async (a) => {
				const { rows = null, version = 0 } = pick.source() ?? {};
				resolve(a && { row: null, rows, version, distance: 0, x: 0, y: 0, ...a });
				await settle();
			}
		};
		asked.push(one);
		return {
			answer,
			get sent() {
				return one.sent;
			},
			cancel: () => {
				one.cancelled = true;
				resolve(null);
			}
		};
	}
};

interface Drawn {
	rows: Record<string, unknown>[];
	version?: number;
	/** Its rows can be read no more: their table is another. */
	gone?: boolean;
	/** What reading a row waits for, by row: a fetch from the database. */
	fetch?: (row: number) => Promise<void>;
}

/** A mark whose rows are `rows`, as it has them on screen now. */
function register(tm: TooltipManager, id: string, drawn: Drawn) {
	tm.registerMark(id, {
		tempTable: `_tt_${id}`,
		markType: 'bary',
		scaleTypes: { x: 'linear', y: 'linear' },
		pick: {
			reach: 4,
			source: () => ({ rows: drawn.rows, version: drawn.version ?? 0 }) as never,
			row: async (rows, row) => {
				await drawn.fetch?.(row);
				return drawn.gone ? null : { row: { ...(rows as Drawn['rows'])[row] }, types: {} };
			}
		}
	});
}

function manager(order: string[] = []) {
	const scale = scaleLinear();
	return new TooltipManager(
		{
			query: async (sql: string) => {
				queries.push(sql);
				return Object.assign([...looked], { schema: { fields: [] } });
			}
		} as never,
		{ xScale: scale, yScale: scale, xScaleState: null, yScaleState: null } as never,
		{ orderFor: (id: string) => order.indexOf(id) } as never,
		picks
	);
}

beforeEach(() => {
	atRest = true;
	asked = [];
	queries.length = 0;
	looked = [];
	now = 1000;
	vi.spyOn(performance, 'now').mockImplementation(() => now);
});
afterEach(() => vi.restoreAllMocks());

describe('a hover on a picked mark', () => {
	it('is asked at the pointer, waits for rest, and shows the row, with no query', async () => {
		const tm = manager();
		register(tm, 'bars', { rows: [{ kind: 'a' }, { kind: 'b' }] });
		tm.updatePosition(1, 2, 30, 40);
		tm.beforeFrame();
		tm.tick();
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatchObject({ x: 30, y: 40, reach: 4, waits: true });
		await asked[0].answer({ row: 1 });
		expect(tm.visible).toBe(true);
		expect(tm.currentPoint).toMatchObject({ kind: 'b' });
		expect(queries).toEqual([]);
		// Nothing changed: nothing is asked again.
		tm.beforeFrame();
		expect(asked).toHaveLength(1);
	});

	it('is hidden while the chart moves, and comes back at its rest without a move', async () => {
		const tm = manager();
		register(tm, 'bars', { rows: [{ kind: 'a' }] });
		tm.updatePosition(1, 2, 30, 40);
		tm.beforeFrame();
		await asked[0].answer({ row: 0 });
		atRest = false;
		tm.beforeFrame();
		expect(tm.visible).toBe(false);
		expect(asked).toHaveLength(1);
		atRest = true;
		tm.beforeFrame();
		expect(asked).toHaveLength(2);
		await asked[1].answer({ row: 0 });
		expect(tm.visible).toBe(true);
	});

	it('gives up a pick under way as the chart sets off', async () => {
		const tm = manager();
		register(tm, 'bars', { rows: [{ kind: 'a' }] });
		tm.updatePosition(1, 2, 30, 40);
		tm.beforeFrame();
		atRest = false;
		tm.beforeFrame();
		await settle();
		expect(asked[0].cancelled).toBe(true);
		expect(tm.visible).toBe(false);
		atRest = true;
		tm.beforeFrame();
		expect(asked).toHaveLength(2);
	});

	it('is asked again when other rows are drawn under a still pointer', async () => {
		const tm = manager();
		const drawn = { rows: [{ n: 1 }] };
		register(tm, 'bars', drawn);
		tm.updatePosition(1, 2, 30, 40);
		tm.beforeFrame();
		await asked[0].answer({ row: 0 });
		drawn.rows = [{ n: 2 }];
		tm.beforeFrame();
		await asked[1].answer({ row: 0 });
		expect(tm.currentPoint).toMatchObject({ n: 2 });
	});

	it('is asked again when a selection draws other rows of the same table', async () => {
		const tm = manager();
		const drawn: Drawn = { rows: [{ n: 1 }, { n: 2 }], version: 1 };
		register(tm, 'dots', drawn);
		tm.updatePosition(1, 2, 30, 40);
		tm.beforeFrame();
		await asked[0].answer({ row: 0 });
		tm.beforeFrame();
		expect(asked).toHaveLength(1);
		drawn.version = 2;
		tm.beforeFrame();
		expect(asked).toHaveLength(2);
	});

	it('rings the dot where it is drawn, which its row does not say', async () => {
		const tm = manager();
		register(tm, 'dots', { rows: [{ x: 0, y: 0 }] });
		tm.updatePosition(1, 2, 30, 40);
		tm.beforeFrame();
		await asked[0].answer({ row: 0, x: 33, y: 44 });
		expect(tm.matchedPoints[0]).toMatchObject({ screenX: 33, screenY: 44 });
	});

	it('names a violin’s curve: its band, its group, the bin’s range and its spread', async () => {
		const band = { idAtSlot: () => 0, categoryAt: (id: number) => ['Adelie', 'Gentoo'][id] };
		const scale = scaleLinear();
		const tm = new TooltipManager(
			{ query: async () => [] } as never,
			{ xScale: scale, yScale: scale, xScaleState: band, yScaleState: null } as never,
			{ orderFor: () => 0 } as never,
			picks
		);
		const channelFields = { x: 'species', y: 'mass', y1: 'mass', y2: 'mass', group: 'sex' };
		tm.registerMark('curve', {
			tempTable: '_tt_curve',
			markType: 'areax',
			scaleTypes: { x: 'band', y: 'linear' },
			bandDomains: { x: ['Adelie', 'Gentoo'] },
			columns: { yLow: 'y1', yHigh: 'y2' },
			channelFields: { ...channelFields, spread: 'count' },
			seriesColumn: 'group',
			seriesScaleState: { categoryAt: (id: number) => ['female', 'male'][id] },
			pick: {
				reach: 4,
				source: () => ({ rows: 'R', version: 0 }) as never,
				row: async () => ({
					row: { x: 1, y: 3550, y1: 3500, y2: 3600, group: 1, spread: 0.25 },
					types: {}
				})
			}
		});
		tm.updatePosition(1, 2, 30, 40);
		tm.beforeFrame();
		await asked[0].answer({ row: 0, x: 31, y: 41 });
		expect(tm.visible).toBe(true);
		const { species, sex, mass, count } = tm.currentPoint!;
		expect({ species, sex, count }).toEqual({ species: 'Gentoo', sex: 'male', count: 0.25 });
		expect(mass).toMatch(/^3500\D+3600$/);
		expect(tm.matchedPoints[0]).toMatchObject({ screenX: 31, screenY: 41 });
	});

	describe('of a mark in one colour, grouped by a field', () => {
		const colors = (identityKey: string) => ({
			identity: {},
			identityKey,
			categoryAt: (id: number) => ['female', 'male'][id],
			getColor: () => null,
			getColorById: (id: number) => ['teal', 'orange'][id]
		});
		const sex = colors('sex');
		/** A median grouped by sex, over a box as given; what the median's tooltip has. */
		const median = async (box: Record<string, unknown> | null, own = {}) => {
			const tm = manager();
			const base = { tempTable: 't', scaleTypes: { x: 'linear', y: 'linear' } };
			const pick = (rows: Record<string, unknown>[]) => ({
				reach: 4,
				source: () => ({ rows, version: 0 }) as never,
				row: async () => ({ row: { ...rows[0] }, types: {} })
			});
			tm.registerMark('median', {
				...base,
				markType: 'tick',
				channelFields: { group: 'sex', stroke: 'species' },
				seriesColumn: 'group',
				seriesScaleState: sex,
				constantColor: 'black',
				pick: pick([{ group: 1, stroke: 0 }]),
				...own
			});
			if (box) {
				tm.registerMark('box', { ...base, markType: 'bary', pick: pick([]), ...box } as never);
			}
			tm.updatePosition(1, 2, 30, 40);
			tm.beforeFrame();
			await asked[0].answer({ row: 0 });
			if (box) await asked[1].answer({ row: null });
			return [tm.currentColorField, tm.matchedPoints[0].color];
		};
		const bySex = { colorColumn: 'fill', colorDomain: ['female', 'male'], colorScaleState: sex };

		it('has its group’s colour, as another mark draws it', async () => {
			expect(await median(bySex)).toEqual(['sex', 'orange']);
			// On a scale of its own, by the field.
			asked = [];
			expect(await median({ ...bySex, colorScaleState: colors('sex') })).toEqual(['sex', 'orange']);
		});

		it('has none where no mark is coloured by the field, or on a ramp only', async () => {
			expect(await median(null)).toEqual([null, 'black']);
			for (const box of [
				{ ...bySex, colorScaleState: colors('island') },
				{ ...bySex, colorDomain: null },
				{ ...bySex, colorColumn: undefined }
			]) {
				asked = [];
				expect(await median(box)).toEqual([null, 'black']);
			}
		});

		it('keeps a colour of its own by another field', async () => {
			const own = { colorColumn: 'stroke', colorDomain: ['a'], colorScaleState: colors('species') };
			expect(await median(bySex, own)).toEqual(['species', 'teal']);
		});
	});

	it('is given up when the pointer leaves', async () => {
		const tm = manager();
		register(tm, 'bars', { rows: [{ kind: 'a' }] });
		tm.updatePosition(1, 2, 30, 40);
		tm.beforeFrame();
		tm.updatePosition(null, null);
		await settle();
		expect(asked[0].cancelled).toBe(true);
		expect(tm.visible).toBe(false);
	});
});

describe('a pointer that keeps moving', () => {
	const dots = () => ({ rows: Array.from({ length: 9 }, (_, n) => ({ n })) });
	/** Move to x and let a frame ask. */
	const move = (tm: TooltipManager, x: number) => {
		tm.updatePosition(x, 0, x, 0);
		tm.beforeFrame();
	};
	const shown = (tm: TooltipManager) => tm.currentPoint?.n;

	it('is asked for in every frame, with no wait for the answers before', async () => {
		const tm = manager();
		register(tm, 'dots', dots());
		for (const x of [1, 2, 3]) move(tm, x);
		expect(asked.map((a) => a.x)).toEqual([1, 2, 3]);
		expect(asked.some((a) => a.cancelled)).toBe(false);
		// And each is shown as it comes.
		for (const n of [0, 1, 2]) {
			await asked[n].answer({ row: n });
			expect(shown(tm)).toBe(n);
		}
	});

	it('never goes back to an older answer, and fetches no row for one passed', async () => {
		const tm = manager();
		const fetched: number[] = [];
		register(tm, 'dots', { ...dots(), fetch: async (row) => void fetched.push(row) });
		move(tm, 1);
		move(tm, 2);
		await asked[1].answer({ row: 5 });
		await asked[0].answer({ row: 4 });
		expect(shown(tm)).toBe(5);
		expect(fetched).toEqual([5]);
	});

	it('shows an older row while a newer one is fetched, and drops it once that is shown', async () => {
		const tm = manager();
		const waits = new Map<number, () => void>();
		const fetch = (row: number) => new Promise<void>((r) => waits.set(row, r));
		register(tm, 'dots', { ...dots(), fetch });
		for (const x of [1, 2, 3]) move(tm, x);
		for (const n of [0, 1, 2]) await asked[n].answer({ row: n });
		waits.get(0)!();
		await settle();
		expect(shown(tm)).toBe(0);
		waits.get(2)!();
		await settle();
		expect(shown(tm)).toBe(2);
		waits.get(1)!();
		await settle();
		expect(shown(tm)).toBe(2);
	});

	it('replaces a hover no frame has sent, and leaves those on the GPU', () => {
		const tm = manager();
		register(tm, 'dots', dots());
		move(tm, 1);
		move(tm, 2);
		asked[1].sent = false;
		move(tm, 3);
		expect(asked.map((a) => a.cancelled)).toEqual([false, true, false]);
	});

	it('shows none of them after the pointer leaves, or once the chart moves', async () => {
		const waits: (() => void)[] = [];
		const fetch = () => new Promise<void>((r) => waits.push(r));
		for (const stop of [
			(tm: TooltipManager) => tm.updatePosition(null, null),
			(tm: TooltipManager) => {
				atRest = false;
				tm.beforeFrame();
				atRest = true;
			}
		]) {
			asked = [];
			waits.length = 0;
			const tm = manager();
			register(tm, 'dots', { ...dots(), fetch });
			move(tm, 1);
			move(tm, 2);
			// One is being fetched, one still on the GPU.
			await asked[0].answer({ row: 0 });
			stop(tm);
			expect(asked[1].cancelled).toBe(true);
			waits.forEach((go) => go());
			await settle();
			expect(tm.visible).toBe(false);
		}
	});

	it('waits for its answer beside a mark that is looked up', () => {
		const tm = manager();
		register(tm, 'dots', dots());
		tm.registerMark('line', {
			tempTable: '_tt_line',
			markType: 'line',
			scaleTypes: { x: 'linear', y: 'linear' }
		});
		move(tm, 1);
		move(tm, 2);
		expect(asked).toHaveLength(1);
	});
});

describe('a click on a picked mark', () => {
	it('asks for its own row at once, while the chart moves and with no hover', async () => {
		const tm = manager();
		register(tm, 'bars', { rows: [{ kind: 'a' }] });
		atRest = false;
		const hit = tm.pickAt(5, 6)!;
		expect(asked[0]).toMatchObject({ x: 5, y: 6, waits: false });
		await asked[0].answer({ row: 0 });
		expect(await hit).toMatchObject({ kind: 'a' });
	});

	it('outlives the pointer’s leaving', async () => {
		const tm = manager();
		register(tm, 'bars', { rows: [{ kind: 'a' }] });
		const hit = tm.pickAt(5, 6)!;
		tm.updatePosition(null, null);
		expect(asked[0].cancelled).toBe(false);
		await asked[0].answer({ row: 0 });
		expect(await hit).toMatchObject({ kind: 'a' });
	});

	it('tells empty space from a pick given up', async () => {
		const tm = manager();
		register(tm, 'bars', { rows: [{ kind: 'a' }] });
		const empty = tm.pickAt(5, 6)!;
		await asked[0].answer({ row: null });
		expect(await empty).toBeNull();
		const lost = tm.pickAt(5, 6)!;
		await asked[1].answer(null);
		expect(await lost).toBeUndefined();
	});

	it('is no empty space where the row can be read no more', async () => {
		const tm = manager();
		register(tm, 'dots', { rows: [{ kind: 'a' }], gone: true });
		const hit = tm.pickAt(5, 6)!;
		await asked[0].answer({ row: 0 });
		expect(await hit).toBeUndefined();
	});

	it('takes the mark on top of two hit, and the nearer of two missed', async () => {
		const tm = manager(['under', 'over']);
		// Registered the other way round, as a mark rebuilt is.
		register(tm, 'over', { rows: [{ of: 'over' }] });
		register(tm, 'under', { rows: [{ of: 'under' }] });
		const both = tm.pickAt(5, 6)!;
		for (const one of asked) await one.answer({ row: 0 });
		expect(await both).toMatchObject({ of: 'over' });
		const near = tm.pickAt(5, 6)!;
		await asked[2].answer({ row: 0, distance: 3 });
		await asked[3].answer({ row: 0, distance: 1 });
		expect(await near).toMatchObject({ of: 'under' });
	});

	describe('beside a mark that is looked up', () => {
		/** A box looked up, dots picked; the pointer at (30, 40), where the box is hit `away` px off. */
		const mixed = async (order: string[], away: number) => {
			const tm = manager(order);
			looked = [{ of: 'box', _distance: away * away }];
			register(tm, 'dots', { rows: [{ of: 'dot' }] });
			tm.registerMark('box', {
				tempTable: '_tt_box',
				markType: 'line',
				scaleTypes: { x: 'linear', y: 'linear' }
			});
			return tm;
		};
		/** A hover at (30, 40), its dot `dot` px off, and what a click at `x` then hits. */
		const clicked = async (tm: TooltipManager, dot: number | null, x = 30) => {
			tm.updatePosition(1, 2, 30, 40);
			tm.beforeFrame();
			const of = (i: number) =>
				asked[i].answer(dot === null ? { row: null } : { row: 0, distance: dot });
			await of(0);
			await settle();
			const hit = tm.pickAt(x, 40)!;
			await of(1);
			return { hovered: tm.currentPoint?.of, hit: (await hit)?.of };
		};

		it('hits what the hover shows: the box it is in, not a dot 20 px off', async () => {
			const tm = await mixed(['box', 'dots'], 0);
			expect(await clicked(tm, 20)).toEqual({ hovered: 'box', hit: 'box' });
		});

		it('hits the dot nearer than it, and the box where no dot is', async () => {
			expect(await clicked(await mixed(['box', 'dots'], 5), 1)).toMatchObject({ hit: 'dot' });
			asked = [];
			expect(await clicked(await mixed(['box', 'dots'], 5), null)).toMatchObject({ hit: 'box' });
		});

		it('takes the one drawn on top of two hit, whichever way it was found', async () => {
			expect(await clicked(await mixed(['box', 'dots'], 0), 0)).toEqual({
				hovered: 'dot',
				hit: 'dot'
			});
			asked = [];
			expect(await clicked(await mixed(['dots', 'box'], 0), 0)).toEqual({
				hovered: 'box',
				hit: 'box'
			});
		});

		it('does not set a lookup made elsewhere against the dot clicked', async () => {
			expect(await clicked(await mixed(['box', 'dots'], 0), 5, 50)).toMatchObject({ hit: 'dot' });
		});

		it('does not take the box for a pick given up, nor once it is gone', async () => {
			const tm = await mixed(['box', 'dots'], 0);
			await clicked(tm, 20);
			const lost = tm.pickAt(30, 40)!;
			await asked[2].answer(null);
			expect(await lost).toBeUndefined();
			tm.unregisterMark('box');
			const empty = tm.pickAt(30, 40)!;
			await asked[3].answer({ row: null });
			expect(await empty).toBeNull();
		});
	});

	it('is no pick on a chart of other marks', () => {
		const tm = manager();
		expect(tm.pickAt(5, 6)).toBeNull();
		register(tm, 'bars', { rows: [] });
		tm.unregisterMark('bars');
		expect(tm.pickAt(5, 6)).toBeNull();
	});
});
