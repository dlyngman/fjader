/**
 * Test support: every read of a preagg table, checked against the same read
 * assembled whole. A suite mocks './preagg/plan' through `checked`, and its
 * marks' queries then go through both paths:
 *
 *   vi.mock('./preagg/plan', async (original) =>
 *   	(await import('./preagg/read-parity.test.helper')).checked(await original())
 *   );
 *   afterEach(() => expectReadParity());
 *
 * The templated read (preaggQuerySQL) must be the direct one's SQL byte for
 * byte: the query cache keys on it, and a template made from stale state
 * (a sort, a count, a bin window) shows here as a difference.
 */

import { expect } from 'vitest';
import type * as Plan from './plan';

const mismatches: Array<{ templated: string | null; direct: string | null }> = [];
let compared = 0;

/** The plan module with its read checked on every call. */
export function checked(plan: typeof Plan): typeof Plan {
	return {
		...plan,
		preaggQuerySQL(...args: Parameters<typeof Plan.preaggQuerySQL>) {
			const templated = plan.preaggQuerySQL(...args);
			const direct = plan.preaggQuerySQLDirect(...args);
			compared++;
			if (templated !== direct) mismatches.push({ templated, direct });
			return templated;
		}
	};
}

/** How many reads have been compared since the last `expectReadParity`. */
export function readsCompared(): number {
	return compared;
}

/** Fail on any read that differed since the last call. */
export function expectReadParity(): void {
	const found = mismatches.splice(0);
	compared = 0;
	expect(found).toEqual([]);
}
