/**
 * What a mark that may draw its table's resident rows draws now, and what
 * becomes of its query registration: one set of facts, two questions. Both
 * are asked by MarkLifecycleV2 (its `resident` and its registration effect),
 * and they must agree: a mark told to let its result go has columns to draw.
 */

/** The facts both questions are answered from. */
export interface DrawnSourceState {
	/** The mark may draw resident rows, the selection aside (rawRowPath). */
	eligible: boolean;
	/** Its columns are held and every one's rows are on the GPU. */
	landed: boolean;
	/** It is registered with the engine. */
	hasHandle: boolean;
	/** Its registration holds a result. */
	hasResult: boolean;
	/** Its columns have been what it draws at least once. */
	shownOnce: boolean;
	/** It has a filter of its own (`filter()`, `nulls="drop"`). */
	ownFilter: boolean;
	/** A clause of the selection filters it. */
	filtered: boolean;
	/** It is on its columns under a mask: something filters it, and the mask could be read. */
	masked: boolean;
	/** The mask held for the clauses as they are has its bits. */
	maskReady: boolean;
	/** Some mask's bits are on the GPU: the one held, or the one kept from before. */
	maskDrawn: boolean;
}

/**
 * Whether the columns must not be drawn for want of a mask: no bits are on
 * the GPU, and the rows have never been the mark's without them. A mark with
 * a filter of its own is never drawn unmasked, whether or not its mask can
 * be read; nor is one first shown under a selection. A clause that has just
 * begun to filter rows already drawn leaves them as they were for the frame
 * or two.
 */
export function awaitsMask(state: DrawnSourceState): boolean {
	if (state.maskDrawn) return false;
	return state.ownFilter || (state.masked && !state.shownOnce);
}

/**
 * Whether the mark draws its columns now, not a result. Columns are drawn
 * while no result is held: at rest, and from a clause starting to filter the
 * mark until its first result arrives. A mark registered from the start
 * waits for that result: its unfiltered rows were never what it shows.
 */
export function drawsColumns(state: DrawnSourceState): boolean {
	if (!state.eligible || !state.landed) return false;
	if (state.hasResult) return false;
	if (state.hasHandle && !state.shownOnce) return false;
	return !awaitsMask(state);
}

/**
 * What becomes of the mark's registration:
 * - `result`: it is (or stays) registered, and draws query results. Something
 *   filters it that is not a mask, or it is not eligible at all.
 * - `resident`: it is on its columns. A registration it holds is let go.
 * - `keep`: it will be on its columns, but not yet; whatever is drawn stays.
 *   Nothing at load; a result while the columns land, while the mask that
 *   replaces it is computed, or while the rows would be drawn unmasked.
 */
export function registrationFor(state: DrawnSourceState): 'result' | 'resident' | 'keep' {
	// On its columns: nothing filters it, or what does is a mask. A mark
	// whose mask could not be read is neither: a query result.
	const onColumns = state.eligible && (state.masked || (!state.filtered && !state.ownFilter));
	if (!onColumns) return 'result';
	if (!state.landed) return 'keep';
	// A result drawn stays until the mask is computed: its rows are the
	// filtered ones, and the table's unmasked are not.
	if (state.hasHandle && state.masked && !state.maskReady) return 'keep';
	if (awaitsMask(state)) return 'keep';
	return 'resident';
}
