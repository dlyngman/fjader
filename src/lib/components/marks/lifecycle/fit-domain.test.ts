import { describe, expect, it, vi } from 'vitest';
import {
	fitSuppressed,
	fitWindowUnchanged,
	windowedFit,
	extentFromFitRow,
	withBaseline,
	withHeadroom,
	fitHolds
} from './fit-domain';
import { FitDomain, type FitDomainHost } from './fit-domain.svelte';

describe('fitWindowUnchanged', () => {
	it('is a window about the one last fitted', () => {
		expect(fitWindowUnchanged([0, 100], [0, 100])).toBe(true);
		expect(fitWindowUnchanged([0, 100], [1, 102])).toBe(true);
	});

	it('is not one much wider, much narrower or moved', () => {
		expect(fitWindowUnchanged([0, 100], [0, 110])).toBe(false);
		expect(fitWindowUnchanged([0, 100], [0, 90])).toBe(false);
		expect(fitWindowUnchanged([0, 100], [5, 105])).toBe(false);
	});

	it('is never before a first fit, or for a window without width', () => {
		expect(fitWindowUnchanged([0, 0], [0, 100])).toBe(false);
		expect(fitWindowUnchanged([0, 100], [50, 50])).toBe(false);
		expect(fitWindowUnchanged([0, 100], [100, 0])).toBe(false);
	});
});

describe('fitSuppressed', () => {
	it('starts when the user moves the fitted axis, with the driving axis theirs too', () => {
		expect(fitSuppressed(false, true, true)).toBe(true);
	});

	it('lasts while the driving axis is the user’s: a pan must not undo their zoom', () => {
		expect(fitSuppressed(true, false, true)).toBe(true);
	});

	it('ends when the driving axis is no longer theirs', () => {
		expect(fitSuppressed(true, false, false)).toBe(false);
		// The fitted axis theirs, the driving one not: nothing to hold against.
		expect(fitSuppressed(false, true, false)).toBe(false);
	});

	it('does not start by itself', () => {
		expect(fitSuppressed(false, false, true)).toBe(false);
		expect(fitSuppressed(false, false, false)).toBe(false);
	});
});

/** A continuous scale, as far as a fit touches one. */
function scale(over: Record<string, unknown> = {}) {
	return {
		scaleType: 'linear',
		domain: { target: [0, 100] },
		userDriven: false,
		setFit: vi.fn(),
		clearFit: vi.fn(),
		...over
	};
}

function fit(over: Partial<FitDomainHost> = {}) {
	const x = scale();
	const y = scale();
	const host: FitDomainHost = {
		markId: 'mark-1',
		table: 'events',
		queryEngine: { query: vi.fn(async () => ({ get: () => undefined })) } as never,
		fit: () => ({ axis: 'y', mode: 'settle' }) as never,
		scaleOf: (axis) => (axis === 'x' ? x : y) as never,
		visible: () => true,
		shownElsewhere: () => false,
		dataVersion: () => 1,
		domainsSet: () => true,
		catchUp: () => false,
		readsCopy: () => false,
		copyReady: () => true,
		fromResult: () => [2, 8],
		buildQuery: () => null,
		place: () => true,
		zeroBaseline: undefined,
		failed: vi.fn(),
		fitted: vi.fn(),
		...over
	};
	return { controller: new FitDomain(host), host, x, y };
}

describe('a fit asked for', () => {
	it('lands on the fitted axis from the result the mark holds, without a query', async () => {
		const { controller, host, y } = fit();
		await controller.request('y', [0, 100]);
		// [2, 8] with 5 % of its span past each end (withHeadroom).
		expect(y.setFit).toHaveBeenCalledWith([expect.closeTo(1.7), expect.closeTo(8.3)], 'mark-1', {
			instant: false,
			axis: 'y'
		});
		expect(host.queryEngine.query).not.toHaveBeenCalled();
	});

	it('is not asked again for about the same driving window, unless forced', async () => {
		const { controller, y } = fit();
		await controller.request('y', [0, 100]);
		await controller.request('y', [1, 101]);
		expect(y.setFit).toHaveBeenCalledTimes(1);
		await controller.request('y', [1, 101], true);
		expect(y.setFit).toHaveBeenCalledTimes(2);
	});

	it('is asked again once the window has moved', async () => {
		const { controller, y } = fit();
		await controller.request('y', [0, 100]);
		await controller.request('y', [50, 150]);
		expect(y.setFit).toHaveBeenCalledTimes(2);
	});

	it('includes zero on an axis with a zero baseline', async () => {
		const { controller, y } = fit({ zeroBaseline: { y: true } });
		await controller.request('y', [0, 100]);
		// [0, 8], and 5 % room above: none below the baseline.
		expect(y.setFit.mock.calls[0][0]).toEqual([0, expect.closeTo(8.4)]);
	});

	it('moves nothing for a result with nothing to fit', async () => {
		const { controller, host, y } = fit({ fromResult: () => null });
		await controller.request('y', [0, 100]);
		expect(y.setFit).not.toHaveBeenCalled();
		expect(host.queryEngine.query).not.toHaveBeenCalled();
	});

	it('asks nothing of an axis the chart pins at both ends', async () => {
		const fromResult = vi.fn(() => [2, 8] as [number, number]);
		const pinned = scale({ fullyPinned: true });
		const { controller } = fit({ fromResult, scaleOf: () => pinned as never });
		await controller.request('y', [0, 100]);
		expect(fromResult).not.toHaveBeenCalled();
		expect(pinned.setFit).not.toHaveBeenCalled();
	});

	it('snaps only a return-to-view fit on an axis no other chart in view draws', async () => {
		const alone = fit();
		await alone.controller.request('y', [0, 100], true, true);
		expect(alone.y.setFit.mock.calls[0][2]).toEqual({ instant: true, axis: 'y' });

		const shared = fit({ shownElsewhere: () => true });
		await shared.controller.request('y', [0, 100], true, true);
		expect(shared.y.setFit.mock.calls[0][2]).toEqual({ instant: false, axis: 'y' });
	});
});

describe('a fit by query', () => {
	const row = { get: () => ({ min_y: 3, max_y: 9 }) };

	it('is sent when the result cannot answer, routed by the mark’s table', async () => {
		const query = vi.fn(async () => row);
		const { controller, host } = fit({
			fromResult: () => undefined,
			buildQuery: () => ({ toString: () => 'SELECT 1' }) as never,
			queryEngine: { query } as never
		});
		await controller.request('y', [0, 100]);
		expect(query).toHaveBeenCalledWith('SELECT 1', {
			callerId: 'mark-1:fitDomain',
			cache: false,
			connectionLocal: false,
			source: host.table
		});
	});

	it('lands the extent of its row', async () => {
		const { controller, y } = fit({
			fromResult: () => undefined,
			buildQuery: () => ({ toString: () => 'SELECT 1' }) as never,
			queryEngine: { query: vi.fn(async () => row) } as never
		});
		await controller.request('y', [0, 100]);
		expect(y.setFit).toHaveBeenCalledWith([expect.closeTo(2.7), expect.closeTo(9.3)], 'mark-1', {
			instant: false,
			axis: 'y'
		});
	});

	it('does not land once a later fit was asked for', async () => {
		let release!: (value: unknown) => void;
		const query = vi.fn(() => new Promise((resolve) => (release = resolve)));
		const { controller, y } = fit({
			fromResult: () => undefined,
			buildQuery: () => ({ toString: () => 'SELECT 1' }) as never,
			queryEngine: { query } as never
		});
		const first = controller.request('y', [0, 100]);
		controller.supersede([0, 50]);
		release(row);
		await first;
		expect(y.setFit).not.toHaveBeenCalled();
	});

	it('does not land after its owner has gone', async () => {
		let release!: (value: unknown) => void;
		const query = vi.fn(() => new Promise((resolve) => (release = resolve)));
		const { controller, y } = fit({
			fromResult: () => undefined,
			buildQuery: () => ({ toString: () => 'SELECT 1' }) as never,
			queryEngine: { query } as never
		});
		const pending = controller.request('y', [0, 100]);
		controller.destroy();
		release(row);
		await pending;
		expect(y.setFit).not.toHaveBeenCalled();
	});

	const failing = () => ({
		fromResult: () => undefined,
		buildQuery: () => ({ toString: () => 'SELECT 1' }) as never,
		queryEngine: { query: vi.fn(async () => Promise.reject(new Error('gone'))) } as never
	});

	it('says so when it fails, and moves nothing', async () => {
		const { controller, host, y } = fit(failing());
		await expect(controller.request('y', [0, 100])).resolves.toBeUndefined();
		expect(y.setFit).not.toHaveBeenCalled();
		expect(host.failed).toHaveBeenCalledTimes(1);
		expect(vi.mocked(host.failed).mock.calls[0][0]).toContain('gone');
	});

	it('says nothing when it fails after a later fit took its place, or its owner went', async () => {
		for (const then of ['supersede', 'destroy'] as const) {
			let reject!: (error: Error) => void;
			const query = vi.fn(() => new Promise((_, no) => (reject = no)));
			const { controller, host } = fit({ ...failing(), queryEngine: { query } as never });
			const pending = controller.request('y', [0, 100]);
			if (then === 'supersede') controller.supersede([0, 50]);
			else controller.destroy();
			reject(new Error('gone'));
			await pending;
			expect(host.failed).not.toHaveBeenCalled();
		}
	});

	it('says nothing of a query that was aborted', async () => {
		const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
		const { controller, host } = fit({
			...failing(),
			queryEngine: { query: vi.fn(async () => Promise.reject(abort)) } as never
		});
		await controller.request('y', [0, 100]);
		expect(host.failed).not.toHaveBeenCalled();
	});

	it('says a fit was answered, by the result or by a query: what failed before is over', async () => {
		const held = fit();
		await held.controller.request('y', [0, 100]);
		expect(held.host.fitted).toHaveBeenCalledTimes(1);

		const asked = fit({
			fromResult: () => undefined,
			buildQuery: () => ({ toString: () => 'SELECT 1' }) as never,
			queryEngine: { query: vi.fn(async () => row) } as never
		});
		await asked.controller.request('y', [0, 100]);
		expect(asked.host.fitted).toHaveBeenCalledTimes(1);
	});
});

describe('a fit applied', () => {
	it('is refused when it is no longer this mark’s: the fit turned off or moved axis', () => {
		const off = fit({ fit: () => null });
		off.controller.apply('y', [2, 8], null, false);
		expect(off.y.setFit).not.toHaveBeenCalled();

		const moved = fit({ fit: () => ({ axis: 'x', mode: 'settle' }) as never });
		moved.controller.apply('y', [2, 8], null, false);
		expect(moved.y.setFit).not.toHaveBeenCalled();
	});

	it('is refused where the chart does not place the mark’s extent', () => {
		const { controller, y } = fit({ place: () => false });
		controller.apply('y', [2, 8], null, false);
		expect(y.setFit).not.toHaveBeenCalled();
	});

	it('is remembered as the window fitted, for the driving-axis fit to dedupe against', async () => {
		const { controller, y } = fit();
		controller.apply('y', [2, 8], [0, 100], false);
		await controller.request('y', [0, 100]);
		expect(y.setFit).toHaveBeenCalledTimes(1);
	});
});

describe('a fit after its copy is written', () => {
	it('refits only a mark whose fit reads the copy', () => {
		const reads = fit({ readsCopy: () => true });
		reads.controller.onCopyWritten();
		expect(reads.y.setFit).toHaveBeenCalledTimes(1);

		const direct = fit();
		direct.controller.onCopyWritten();
		expect(direct.y.setFit).not.toHaveBeenCalled();
	});

	it('is skipped for a version fitted as it landed', () => {
		const { controller, y } = fit({ readsCopy: () => true });
		controller.fittedAt(1);
		controller.onCopyWritten();
		expect(y.setFit).not.toHaveBeenCalled();
	});
});

describe('a return to view', () => {
	it('fits at once, and snaps', () => {
		const { controller, y } = fit();
		controller.refitOnReturn();
		expect(y.setFit).toHaveBeenCalledWith([expect.closeTo(1.7), expect.closeTo(8.3)], 'mark-1', {
			instant: true,
			axis: 'y'
		});
	});

	it('waits for the copy when the fit reads it and it is not written', () => {
		const { controller, y } = fit({ readsCopy: () => true, copyReady: () => false });
		controller.refitOnReturn();
		expect(y.setFit).not.toHaveBeenCalled();
	});

	it('fits nothing before the mark has data', () => {
		const { controller, y } = fit({ dataVersion: () => 0 });
		controller.refitOnReturn();
		expect(y.setFit).not.toHaveBeenCalled();
	});
});

describe('a flat fit: every value in the window the same', () => {
	// Daily rows in bins of 7 days: every bin counts 7.
	const lower = [0, 7, 14, 21];
	const upper = [7, 14, 21, 28];
	const layout = { series: 1, bins: 4, facets: 1 } as never;
	const counts = [7, 7, 7, 7];

	it('is an extent, not nothing to fit', () => {
		expect(windowedFit(lower, upper, layout, [counts], [5, 20])).toEqual([7, 7]);
		expect(extentFromFitRow({ min_y: 7, max_y: 7 })).toEqual([7, 7]);
	});

	it('with a zero baseline, fits from 0 to the value', () => {
		expect(withBaseline([7, 7], true)).toEqual([0, 7]);
	});

	it('still nothing where nothing in the window is finite', () => {
		expect(windowedFit(lower, upper, layout, [[NaN, NaN, NaN, NaN]], [5, 20])).toBeNull();
		expect(extentFromFitRow({ min_y: null, max_y: null })).toBeNull();
	});
});

describe('withHeadroom: room past the data, the same for any data', () => {
	it('5 % of the span past an end not at 0: a flat count of 7 is drawn below the top', () => {
		expect(withHeadroom([0, 7])).toEqual([0, expect.closeTo(7.35)]);
		expect(withHeadroom([0, 100])).toEqual([0, 105]);
	});

	it('a signed sum: room at both ends', () => {
		expect(withHeadroom([-40, 60])).toEqual([-45, 65]);
	});

	it('a zero-width extent is left as it is', () => {
		expect(withHeadroom([7, 7])).toEqual([7, 7]);
	});
});

describe('fitHolds: a small correction leaves the axis where it is', () => {
	it('inside the target and filling 85 % of it: holds', () => {
		expect(fitHolds([0, 95.55], [0, 99.75])).toBe(true);
		expect(fitHolds([0, 85], [0, 99.75])).toBe(true);
	});

	it('outgrowing the target, or shrinking well inside it (a change of unit): moves', () => {
		expect(fitHolds([0, 104], [0, 99.75])).toBe(false);
		expect(fitHolds([0, 26.25], [0, 99.75])).toBe(false);
	});

	it('a signed fit must sit inside at both ends', () => {
		expect(fitHolds([-45, 65], [-50, 70])).toBe(true);
		expect(fitHolds([-55, 65], [-50, 70])).toBe(false);
	});

	it('no target width: moves', () => {
		expect(fitHolds([0, 1], [0, 0])).toBe(false);
	});
});
