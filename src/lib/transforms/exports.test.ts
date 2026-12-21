import { describe, it, expect } from 'vitest';
import * as transforms from './index';

/**
 * The transforms module's public surface, as it was before it was split into
 * one module a transform: index.ts re-exports, and nothing is lost or added
 * by moving code between the modules behind it.
 */
const EXPORTS = [
	'DENSE_ROW_LIMIT',
	'FIT_HI_COLUMN',
	'FIT_LO_COLUMN',
	'OTHER_IDS_COLUMN',
	'OTHER_MEMBER_PREFIX',
	'OTHER_VALUES_COLUMN',
	'RANK_COLUMN',
	'STACK_BAND_ROW_LIMIT',
	'TransformCompiler',
	'binCross',
	'binLimit',
	'binStat',
	'binWindowSourceFilter',
	'dense',
	'filter',
	'fitExtent',
	'having',
	'isBinStatTransform',
	'kde',
	'limit',
	'normalize',
	'orderby',
	'rank',
	'stack',
	'stackX',
	'stackY',
	'topN',
	'windowBinCount',
	'withBinStat',
	'withDenseCategories',
	'withFitExtent',
	'withImplicitStack',
	'withRanking',
	'withoutOtherMembers'
];

describe('$lib/transforms', () => {
	it('exports what it did before the split', () => {
		expect(Object.keys(transforms).sort()).toEqual(EXPORTS);
	});
});
