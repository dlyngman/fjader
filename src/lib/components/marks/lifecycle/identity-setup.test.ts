import { describe, expect, it, vi } from 'vitest';
import { avg, count, avg as avgOf } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { channelRoles } from './channel-roles';
import {
	ensureIdentityColumns,
	joinsIdsAfterGrouping,
	joinsIdsToRows,
	OtherClaims,
	type IdentitySetup
} from './identity-setup';
import { RollingAvgNode } from '$lib/sql/rolling-avg';

/** An engine, as far as identity setup asks one. */
function engine() {
	return {
		ensureColumns: vi.fn(
			async (table: string, _columns: { categorical: { key: string; sql: string }[] }) =>
				`${table}_view`
		),
		ensureDims: vi.fn(
			async (_table: string, _columns: { categorical: { key: string; sql: string }[] }) => {}
		),
		identityFor: vi.fn((key: string) => ({ key, values: ['a', 'b', 'c'], nullId: 7 })),
		dimTableFor: (key: string) => `dim_${key}`,
		presentTableFor: () => null,
		acquireSyntheticIdentity: vi.fn(async () => ({ id: 99 })),
		releaseSyntheticIdentity: vi.fn()
	};
}

/** A band scale, as far as identity setup touches one. */
function band() {
	return {
		setIdentity: vi.fn(),
		addMark: vi.fn(),
		retainOther: vi.fn(async (_id: string, acquire: () => Promise<{ id: number }>) => acquire()),
		releaseOther: vi.fn((_id: string, release: (other: unknown) => void) => release({ id: 99 }))
	};
}

function setup(over: Partial<IdentitySetup> = {}) {
	const queryEngine = engine();
	const x = band();
	let identityFields = new Set<string>();
	let identityView: string | null = null;
	let identity: Record<string, unknown> | null = null;
	const setIdentity = vi.fn((next: Record<string, unknown> | null) => (identity = next));
	const input = {
		markId: 'bar-1',
		table: 'penguins',
		select: { x: 'species', y: count() },
		roles: channelRoles({}),
		queryEngine: queryEngine as never,
		scaleTypeOf: (axis: 'x' | 'y') => (axis === 'x' ? 'band' : 'linear'),
		scaleOf: (axis: 'x' | 'y') => (axis === 'x' ? x : null) as never,
		colorScale: () => null,
		seriesScale: () => null,
		fx: () => null,
		facetScale: () => null,
		fxDomain: () => null,
		nulls: () => undefined,
		hasOtherBucket: () => false,
		destroyed: () => false,
		superseded: () => false,
		joinsIdsAfterGrouping: () => false,
		setIdentitySource: (fields: string[], view: string | null) => {
			identityFields = new Set(fields);
			identityView = view;
		},
		identity: () => identity as never,
		setIdentity: setIdentity as never,
		others: new OtherClaims('bar-1', queryEngine as never),
		report: vi.fn(),
		resolve: vi.fn(),
		...over
	} as IdentitySetup;
	return {
		input,
		queryEngine,
		x,
		identityFields: () => identityFields,
		identityView: () => identityView,
		setIdentity,
		identity: () => identity
	};
}

describe('joinsIdsAfterGrouping', () => {
	it('is for a mark that aggregates: its categorical channels are group keys', () => {
		expect(joinsIdsAfterGrouping({ x: 'species', y: count() }, false)).toBe(true);
		expect(joinsIdsAfterGrouping({ x1: bin('mass'), fill: 'species', y: count() }, false)).toBe(
			true
		);
	});

	it('is not for raw rows: every row needs its id', () => {
		expect(joinsIdsAfterGrouping({ x: 'bill', y: 'mass', fill: 'species' }, false)).toBe(false);
	});

	it('is not for a having(), whose condition goes on the query it is handed', () => {
		expect(joinsIdsAfterGrouping({ x: 'species', y: count() }, true)).toBe(false);
	});

	it('is not for a window aggregate, a rolling average included', () => {
		const windowed = avg('mass').orderby('day');
		expect(joinsIdsAfterGrouping({ x: 'day', by: 'species', y: windowed }, false)).toBe(false);
		// A recipe, not a node, until the lifecycle resolves it: alone, and beside
		// an aggregate, where it would otherwise read as one more plain channel.
		const rolling = new RollingAvgNode('mass', 'day', 'species', 2);
		expect(joinsIdsAfterGrouping({ x: 'day', by: 'species', y: rolling }, false)).toBe(false);
		expect(joinsIdsAfterGrouping({ x: 'day', by: 'species', y: rolling, n: count() }, false)).toBe(
			false
		);
		const ofAggregate = new RollingAvgNode(avg('mass'), 'day', 'species', 2);
		expect(joinsIdsAfterGrouping({ x: 'day', by: 'species', y: ofAggregate }, false)).toBe(false);
	});
});

describe('ensureIdentityColumns', () => {
	it('asks for nothing when the mark has no categorical channel', async () => {
		const s = setup({ scaleTypeOf: () => 'linear' });
		await ensureIdentityColumns(s.input);
		expect(s.queryEngine.ensureColumns).not.toHaveBeenCalled();
		expect(s.setIdentity).not.toHaveBeenCalled();
		expect(s.identityFields().size).toBe(0);
	});

	it('asks for a band axis’s id column, and records the field once it is there', async () => {
		const s = setup();
		await ensureIdentityColumns(s.input);
		expect(s.queryEngine.ensureColumns).toHaveBeenCalledWith('penguins', {
			categorical: [{ key: 'species', sql: '"species"' }]
		});
		expect([...s.identityFields()]).toEqual(['species']);
		expect(s.identityView()).toBe('penguins_view');
	});

	it('asks for the dims alone, and no view, for a mark that joins its ids after grouping', async () => {
		const s = setup({ joinsIdsAfterGrouping: () => true });
		await ensureIdentityColumns(s.input);
		expect(s.queryEngine.ensureColumns).not.toHaveBeenCalled();
		expect(s.queryEngine.ensureDims).toHaveBeenCalledWith('penguins', {
			categorical: [{ key: 'species', sql: '"species"' }]
		});
		// The fields, so the mark's channels are known to hold ids; no view, so
		// it reads its table.
		expect([...s.identityFields()]).toEqual(['species']);
		expect(s.identityView()).toBeNull();
		expect(s.identity()?.x).toBeDefined();
	});

	it('a superseded run leaves what the mark reads to the run after it', async () => {
		// A later run may ask for other fields (a scale type that settled): the
		// fields of one run must never be read through the view of another.
		const s = setup({ superseded: () => true });
		await ensureIdentityColumns(s.input);
		expect(s.queryEngine.ensureColumns).toHaveBeenCalledTimes(1);
		expect(s.identityFields().size).toBe(0);
		expect(s.identityView()).toBeNull();
		// Identity still goes to the scale, read live from the chart.
		expect(s.x.setIdentity).toHaveBeenCalled();
		// Nothing it would leave with the MARK: finishing after the run that
		// replaced it, it would drop that run's channels and its Other claim.
		expect(s.setIdentity).not.toHaveBeenCalled();
	});

	it('a run superseded while it waits for its Other bucket writes no id and releases no claim', async () => {
		let superseded = false;
		const s = setup({ hasOtherBucket: () => true, superseded: () => superseded });
		const later = band();
		// A claim the run after this one would hold, on a scale this run does not draw on.
		s.input.others.scales.add(later as never);
		s.x.retainOther.mockImplementation(async (_id, acquire) => {
			const other = await acquire();
			superseded = true;
			return other;
		});
		await ensureIdentityColumns(s.input);
		expect(s.setIdentity).toHaveBeenCalledTimes(1);
		expect(s.identity()?.x).not.toHaveProperty('otherId');
		expect(later.releaseOther).not.toHaveBeenCalled();
	});

	it('a run that finds no categorical channel lets go of what a run before left', async () => {
		const s = setup();
		await ensureIdentityColumns(s.input);
		expect(s.identityView()).toBe('penguins_view');
		const claimed = band();
		s.input.others.scales.add(claimed as never);

		// The axis has settled as continuous since.
		await ensureIdentityColumns({ ...s.input, scaleTypeOf: () => 'linear' });
		expect(s.identityFields().size).toBe(0);
		expect(s.identityView()).toBeNull();
		expect(s.identity()).toBeNull();
		expect(claimed.releaseOther).toHaveBeenCalled();
	});

	it('tells the transforms the axis’s dim and size, as a positional channel', async () => {
		const s = setup();
		await ensureIdentityColumns(s.input);
		expect(s.identity()).toEqual({ x: { dim: 'dim_species', size: 3, positional: true } });
	});

	it('hands the band scale its identity', async () => {
		const s = setup();
		await ensureIdentityColumns(s.input);
		expect(s.x.setIdentity).toHaveBeenCalledWith(expect.objectContaining({ key: 'species' }));
	});

	it('asks for one view rebuild for an axis and a facet on one field', async () => {
		const facet = band();
		const s = setup({ fx: () => 'species', facetScale: () => facet as never });
		await ensureIdentityColumns(s.input);
		expect(s.queryEngine.ensureColumns).toHaveBeenCalledTimes(1);
		expect(s.queryEngine.ensureColumns.mock.calls[0][1].categorical).toHaveLength(1);
		expect(facet.setIdentity).toHaveBeenCalled();
		expect(s.identity()).toMatchObject({ __facet: { dim: 'dim_species', positional: false } });
	});

	it('marks the NULL category to be left out under nulls="drop"', async () => {
		const s = setup({ nulls: () => 'drop' });
		await ensureIdentityColumns(s.input);
		expect(s.identity()).toMatchObject({ x: { dropNullId: 7 } });
	});

	it('gives a binned band axis no identity, and says the mark draws nothing there', async () => {
		const s = setup({ select: { x: bin('mass'), y: count() } });
		await ensureIdentityColumns(s.input);
		expect(s.queryEngine.ensureColumns).not.toHaveBeenCalled();
		expect(s.input.report).toHaveBeenCalledWith(
			'identity:x',
			'fatal',
			expect.stringContaining('draws nothing on x')
		);
	});

	it('says a refused colour and a refused series are drawn without, each under its own kind', async () => {
		const s = setup({
			select: { x: 'species', y: count(), fill: count(), by: count() },
			roles: channelRoles({ _orderConfig: { seriesChannel: 'by' } }),
			colorScale: () => ({ isOrdinal: true, setIdentity: vi.fn() }) as never
		});
		await ensureIdentityColumns(s.input);
		const said = vi.mocked(s.input.report).mock.calls.map(([kind, severity]) => [kind, severity]);
		expect(said).toEqual([
			['channel:color', 'warning'],
			['channel:series', 'warning']
		]);
	});

	it('says a facet without identity draws nothing', async () => {
		const s = setup({ fx: () => bin('mass') as never });
		await ensureIdentityColumns(s.input);
		expect(s.input.report).toHaveBeenCalledWith('identity:fx', 'fatal', expect.any(String));
	});

	it('resolves every channel it does not refuse: a run before may have said it', async () => {
		const s = setup();
		await ensureIdentityColumns(s.input);
		expect(s.input.report).not.toHaveBeenCalled();
		const resolved = vi.mocked(s.input.resolve).mock.calls.map(([kind]) => kind);
		expect(resolved).toEqual(
			expect.arrayContaining([
				'identity:x',
				'identity:y',
				'identity:fx',
				'channel:color',
				'channel:series',
				'empty-axis:x'
			])
		);
	});

	it('does not resolve the channel it has just refused', async () => {
		const s = setup({ select: { x: bin('mass'), y: count() } });
		await ensureIdentityColumns(s.input);
		const resolved = vi.mocked(s.input.resolve).mock.calls.map(([kind]) => kind);
		expect(resolved).not.toContain('identity:x');
		expect(resolved).toContain('identity:y');
	});

	it('warns of an axis whose field has no value at all', async () => {
		const s = setup();
		s.queryEngine.identityFor.mockImplementation((key: string) => ({ key, values: [], nullId: 7 }));
		await ensureIdentityColumns(s.input);
		expect(s.input.report).toHaveBeenCalledWith(
			'empty-axis:x',
			'warning',
			expect.stringContaining('no non-NULL values')
		);
	});

	it('hands nothing over when the mark was torn down while the dims were built', async () => {
		const s = setup({ destroyed: () => true });
		await ensureIdentityColumns(s.input);
		expect(s.identityFields().size).toBe(0);
		expect(s.setIdentity).not.toHaveBeenCalled();
		expect(s.x.setIdentity).not.toHaveBeenCalled();
	});

	it('reserves an Other id on each band axis for a mark whose topN writes one', async () => {
		const s = setup({ hasOtherBucket: () => true });
		await ensureIdentityColumns(s.input);
		expect(s.queryEngine.acquireSyntheticIdentity).toHaveBeenCalledWith('species', 'Other');
		expect(s.identity()).toMatchObject({ x: { otherId: 99 } });
		expect(s.input.others.scales.has(s.x as never)).toBe(true);
	});

	it('gives a claim back when the mark no longer draws an Other there', async () => {
		const s = setup({ hasOtherBucket: () => true });
		await ensureIdentityColumns(s.input);
		await ensureIdentityColumns({ ...s.input, hasOtherBucket: () => false });
		expect(s.x.releaseOther).toHaveBeenCalledTimes(1);
		expect(s.input.others.scales.size).toBe(0);
	});
});

describe('OtherClaims', () => {
	it('gives every claim back, and the synthetic id with it', () => {
		const queryEngine = engine();
		const claims = new OtherClaims('bar-1', queryEngine as never);
		const a = band();
		const b = band();
		claims.scales.add(a as never);
		claims.scales.add(b as never);
		claims.releaseAll();
		expect(a.releaseOther).toHaveBeenCalledWith('bar-1', expect.any(Function));
		expect(b.releaseOther).toHaveBeenCalledTimes(1);
		expect(queryEngine.releaseSyntheticIdentity).toHaveBeenCalledTimes(2);
		expect(claims.scales.size).toBe(0);
	});
});

describe('joinsIdsToRows', () => {
	it('joins to rows that are not grouped, unlike joinsIdsAfterGrouping', () => {
		const raw = { x: 'gdp', y: 'life', text: 'gdp' };
		expect(joinsIdsAfterGrouping(raw, false)).toBe(false);
		expect(joinsIdsToRows(raw, false)).toBe(true);
	});

	it('not beside a window function or a having()', () => {
		expect(joinsIdsToRows({ x: 'gdp', r: avgOf('gdp').orderby('year') }, false)).toBe(false);
		expect(joinsIdsToRows({ x: 'gdp' }, true)).toBe(false);
	});
});
