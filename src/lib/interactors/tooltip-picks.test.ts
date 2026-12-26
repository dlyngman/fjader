import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scaleLinear } from 'd3-scale';
import type { PickAnswer, PickRequest } from '$lib/gpu/Picks';
import { TooltipManager, type ChartPicks } from './TooltipManager.svelte';

/** Hovers and clicks on marks whose row is picked on the GPU (TooltipPick). */

type Asked = Omit<PickRequest, 'chartId'> & {
	answer: (a: Partial<PickAnswer> | null) => Promise<void>;
	cancelled: boolean;
};

let atRest: boolean;
let asked: Asked[];
let now: number;
const queries: string[] = [];
/** What a lookup in a table finds, or nothing. */
let bandRow: Record<string, unknown> | null = null;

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
			answer: async (a) => {
				const { rows = null, version = 0 } = pick.source() ?? {};
				resolve(a && { row: null, rows, version, distance: 0, x: 0, y: 0, ...a });
				await settle();
			}
		};
		asked.push(one);
		return {
			answer,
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
			row: async (rows, row) =>
				drawn.gone ? null : { row: { ...(rows as Drawn['rows'])[row] }, types: {} }
		}
	});
}

function manager(order: string[] = []) {
	const scale = scaleLinear();
	return new TooltipManager(
		{
			query: async (sql: string) => {
				queries.push(sql);
				return Object.assign(bandRow ? [bandRow] : [], { schema: { fields: [] } });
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
	bandRow = null;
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

	it('is shown over a mark that knows only its band (a violin’s curve over its bars)', async () => {
		const tm = manager();
		bandRow = { x: 0, _distance: 0 };
		tm.registerMark('curve', {
			tempTable: '_tt_curve',
			markType: 'areax',
			scaleTypes: { x: 'linear', y: 'linear' },
			wholeBand: true
		});
		register(tm, 'bars', { rows: [{ kind: 'a' }] });
		tm.updatePosition(1, 2, 30, 40);
		tm.beforeFrame();
		await asked[0].answer({ row: 0, distance: 3 });
		expect(queries).toHaveLength(1);
		expect(tm.currentMarkId).toBe('bars');
		expect(tm.visible).toBe(true);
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

	it('is no pick on a chart of other marks', () => {
		const tm = manager();
		expect(tm.pickAt(5, 6)).toBeNull();
		register(tm, 'bars', { rows: [] });
		tm.unregisterMark('bars');
		expect(tm.pickAt(5, 6)).toBeNull();
	});
});
