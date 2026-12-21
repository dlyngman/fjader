/**
 * Transform Pipeline for Mosaic-based visualizations
 *
 * Transforms are divided into two stages:
 * - SQL: Modify the Query AST (WHERE, HAVING, LIMIT, ORDER BY, CTE wrapping)
 * - JS: Process data via the DataAccessor interface (zero-copy on Arrow data)
 *
 * One module a transform; this file is their public surface.
 */

export { filter, having, limit, orderby } from './core';
export {
	OTHER_IDS_COLUMN,
	OTHER_MEMBER_PREFIX,
	OTHER_VALUES_COLUMN,
	RANK_COLUMN,
	withoutOtherMembers
} from './shared';
export { topN } from './topn';
export { binWindowSourceFilter, windowBinCount } from './bin-window';
export {
	DENSE_ROW_LIMIT,
	STACK_BAND_ROW_LIMIT,
	binCross,
	binLimit,
	dense,
	withDenseCategories
} from './dense';
export { rank, withRanking } from './rank';
export { FIT_HI_COLUMN, FIT_LO_COLUMN, fitExtent, withFitExtent } from './fit-extent';
export { stack, stackX, stackY } from './stack';
export { normalize } from './normalize';
export { binStat, isBinStatTransform, withBinStat } from './bin-stat';
export type { BinStat, BinStatTransform } from './bin-stat';
export { withImplicitStack } from './implicit-stack';
export { TransformCompiler } from './TransformCompiler';
export { kde, type KdeOptions } from './kde';
