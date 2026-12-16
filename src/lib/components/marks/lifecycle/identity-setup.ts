/**
 * A mark's identity setup: the id columns its categorical channels are drawn
 * by. Asks the engine for a dim and an id column for each (one coalesced
 * view rebuild a chart), hands each scale its identity, tells the transforms
 * which dim each channel is identified by, and reserves the synthetic Other
 * bucket's id where a topN will write one.
 *
 * A function, not a controller: it runs inside the mark's setup, once, and
 * again after an identity reset. What it leaves behind is its caller's
 * (the fields with identity, the channels' identity) and OtherClaims'.
 */

import type { ColorScaleState } from '$lib/scales/ColorScaleState.svelte';
import type { BandScaleState } from '$lib/scales/BandScaleState.svelte';
import { identityKeyFor } from '$lib/query-engine/identity-key';
import type { ProblemSeverity } from '$lib/config';
import type { QueryEngine } from '$lib/query-engine/QueryEngine';
import type { ChannelIdentity, ChartContext, NullsResponse, ScaleStateInstance } from '$lib/types';
import {
	channelSource,
	idsOnColor as seriesIdsOnColor,
	isCategoricalType,
	SERIES_CHANNEL,
	type ChannelRoles
} from './channel-roles';
import { channelExprKind } from '$lib/sql/expression-utils';

/** The kinds reported before the dims are asked for, one a channel. */
const CHANNEL_KINDS = [
	'identity:x',
	'identity:y',
	'identity:fx',
	'channel:color',
	'channel:series'
] as const;

/**
 * The band scales whose Other bucket a mark holds a claim on: one Other per
 * band scale, shared by every mark on it (BandScaleState.retainOther).
 */
export class OtherClaims {
	readonly scales = new Set<BandScaleState>();
	#markId: string;
	#queryEngine: QueryEngine;

	constructor(markId: string, queryEngine: QueryEngine) {
		this.#markId = markId;
		this.#queryEngine = queryEngine;
	}

	/** Give a scale's claim back. */
	release(scale: BandScaleState): void {
		this.scales.delete(scale);
		scale.releaseOther(this.#markId, (other) => this.#queryEngine.releaseSyntheticIdentity(other));
	}

	/** Give every claim back: the dims they name are gone, or the mark is. */
	releaseAll(): void {
		for (const scale of [...this.scales]) this.release(scale);
	}
}

/**
 * Whether a query that need not group can have an id joined to its rows (a
 * mark drawn from its result by entity, `EntityRowsHost.queried`): not
 * beside a window function or a having(). Unlike `joinsIdsAfterGrouping`, it
 * need not aggregate: a query that does not is joined per row (groupedBase).
 */
export function joinsIdsToRows(select: Record<string, unknown>, hasHaving: boolean): boolean {
	if (hasHaving) return false;
	return !Object.values(select).some((value) => channelExprKind(value) === 'window');
}

/**
 * Whether a mark with this select joins its categorical ids after grouping
 * (QueryParts.idJoins): a mark that aggregates. Its categorical channels are
 * then group keys, and a join over the groups replaces one over every row.
 *
 * Not with a window aggregate (its query is split in two levels of its own,
 * and the windows name the channels) nor with a having() (its condition is
 * added to the query it is handed, and names aggregates over the source
 * rows): those read id columns from a view, as a mark of raw rows does, whose
 * every row needs its id.
 *
 * `select` is the mark's own, as it was given: a rolling average is still a
 * recipe there, and counts as the window it becomes (channelExprKind).
 */
export function joinsIdsAfterGrouping(
	select: Record<string, unknown>,
	hasHaving: boolean
): boolean {
	if (hasHaving) return false;
	let aggregates = false;
	for (const value of Object.values(select)) {
		const kind = channelExprKind(value);
		if (kind === 'window') return false;
		if (kind === 'aggregate') aggregates = true;
	}
	return aggregates;
}

/** What identity setup reads of its mark, and what it leaves with it. */
export interface IdentitySetup {
	readonly markId: string;
	readonly table: string;
	/** The mark's select, as it was given. */
	readonly select: Record<string, unknown>;
	readonly roles: ChannelRoles;
	readonly queryEngine: QueryEngine;
	/** The chart's resolved scale type on an axis. */
	readonly scaleTypeOf: (axis: 'x' | 'y') => string;
	/** The chart's scale on an axis, read as it is asked for. */
	readonly scaleOf: (axis: 'x' | 'y') => ScaleStateInstance | null | undefined;
	readonly colorScale: () => ColorScaleState | null;
	readonly seriesScale: () => ColorScaleState | null;
	/** The chart's facet field, its scale and its explicit cell order. */
	readonly fx: () => ChartContext['fx'];
	readonly facetScale: () => ChartContext['facetBandScale'];
	readonly fxDomain: () => ChartContext['fxDomain'];
	readonly nulls: () => NullsResponse | undefined;
	/** Whether a transform of the mark writes a synthetic Other bucket (topN). */
	readonly hasOtherBucket: () => boolean;
	/** The mark was torn down: nothing more is handed to a scale. */
	readonly destroyed: () => boolean;
	/**
	 * A later setup run has started. This run still hands identity to the
	 * scales, which are read live from the chart; everything it would leave
	 * with the MARK (what it reads, its channels' identity, its Other claims)
	 * is the latest run's alone.
	 */
	readonly superseded: () => boolean;
	/**
	 * The fields this mark selects an id column for, and the view carrying
	 * exactly those columns: set together, replacing what a run before set.
	 * No fields and null when the mark has no categorical channel.
	 */
	readonly setIdentitySource: (fields: string[], view: string | null) => void;
	/**
	 * Whether the mark joins its ids after grouping (QueryParts.idJoins): it
	 * then needs its fields' dims and no view, and reads its table.
	 */
	readonly joinsIdsAfterGrouping: () => boolean;
	/** The mark's channels that carry ids, as last set. */
	readonly identity: () => Record<string, ChannelIdentity> | null;
	readonly setIdentity: (identity: Record<string, ChannelIdentity> | null) => void;
	readonly others: OtherClaims;
	/**
	 * Say what is wrong with the mark, for its chart and the console, and
	 * that it is not any more. The kinds reported here name their channel:
	 * `identity:x`, `identity:y`, `identity:fx` (the mark draws nothing
	 * there), `channel:color`, `channel:series` (it draws without),
	 * `empty-axis:x`, `empty-axis:y`.
	 */
	readonly report: (kind: string, severity: ProblemSeverity, message: string) => void;
	readonly resolve: (kind: string) => void;
}

/**
 * Request identity id columns for this mark's categorical axes.
 *
 * Runs inside the setup Promise.all. Also re-run after an identity reset,
 * which is a reload rebuilding the dims from scratch.
 *
 * Plain columns and fixed SQL expressions both get a dim (#197). They
 * are not two paths: identityKeyFor hands over a key and the SQL producing the
 * value, and CategoricalIdentity substitutes the latter into the same
 * templates either way. What identityKeyFor refuses is bin(), aggregates and
 * window expressions — see there for why — and a refusal is reported below
 * rather than falling back, because since `b7292b2` there is nothing to fall
 * back to: the CASE path for positional band channels is deleted.
 *
 * Reads every categorical channel, not only the positional axes: the two
 * band/point axes, then the facet key and the ordinal colour key below. They
 * are registered in ONE call, because the call names the mark's view: the one
 * with an id column for each of these fields and no other, so the mark's
 * scans pay for its own joins only.
 *
 * These columns ARE consumed: the mark's query selects the id column for
 * each of these fields, and the scale keeps ids as its internal
 * representation. Failing here is therefore fatal, not additive — which is
 * why the await below is unguarded.
 */
export async function ensureIdentityColumns(setup: IdentitySetup): Promise<void> {
	/** The channel kinds this run refuses: the rest are resolved. */
	const refused = new Set<string>();
	const axes: { axis: 'x' | 'y'; key: string; sql: string }[] = [];
	for (const axis of ['x', 'y'] as const) {
		if (!isCategoricalType(setup.scaleTypeOf(axis))) continue;

		const resolved = identityKeyFor(setup.select[axis]);
		if (resolved) {
			axes.push({ axis, ...resolved });
			continue;
		}
		// A categorical axis this cannot dim. There is no CASE fallback any
		// more, so it draws nothing — say why rather than
		// leaving an empty chart to be diagnosed.
		refused.add(`identity:${axis}`);
		setup.report(
			`identity:${axis}`,
			'fatal',
			`draws nothing on ${axis}: the axis is categorical but cannot be given a stable ` +
				`identity. bin() produces values that move with the viewport, and an aggregate ` +
				`or window expression is not a row-level value to group by. Use a rect mark for ` +
				`binned axes.`
		);
	}
	// The two non-axis categorical channels. Neither has a scale type on x or
	// y, but both are categorical over the same table and want the same dim,
	// and both are registered HERE rather than in their own pass: the mark
	// reads ONE view, with every id column it selects.

	// Ordinal colour. Continuous colour has no categories and wants no dim,
	// so this gates on isOrdinal rather than on the channel existing.
	const colorChannel = setup.roles.color;
	const colorKey = setup.colorScale()?.isOrdinal
		? identityKeyFor(setup.select[colorChannel])
		: null;

	// Series — a line's `by`, a dim of its own. Without one the series is the
	// colour channel: covered above when the colour is ordinal (its ids are
	// the series'), and when it is continuous (a numeric stroke) the colour
	// channel keeps its raw values for the ramp, and the series takes the
	// same field's dim on a channel of its own (SERIES_CHANNEL). Once the
	// colour scale has attached: before, an ordinal colour would read as
	// continuous. Always ordinal: grouping is by category.
	// A computed colour (an aggregate, a window) has no dim: its series stays
	// as it was, without the warning below, which is for a `by` that was asked.
	const colorScale = setup.colorScale();
	const idsOnColor =
		seriesIdsOnColor(setup.roles) && !!colorScale && !colorScale.isOrdinal
			? identityKeyFor(channelSource(SERIES_CHANNEL, setup.roles, setup.select, setup.fx()))
			: null;
	const seriesChannel = setup.roles.ownSeries ?? (idsOnColor ? SERIES_CHANNEL : null);
	const seriesKey = setup.roles.ownSeries
		? identityKeyFor(setup.select[setup.roles.ownSeries])
		: idsOnColor;

	// Facet. `fx` is a column name or a fixed expression, so it goes through
	// the same derivation as everything else.
	const facetKey = setup.fx() ? identityKeyFor(setup.fx()) : null;
	if (setup.colorScale()?.isOrdinal && setup.select[colorChannel] && !colorKey) {
		refused.add('channel:color');
		setup.report(
			'channel:color',
			'warning',
			`draws without colour: the colour channel is categorical but cannot be given a ` +
				`stable identity. Colouring by an aggregate, a window expression or bin() has no ` +
				`categories to colour BY: use a continuous scheme for a computed value.`
		);
	}

	if (setup.fx() && !facetKey) {
		refused.add('identity:fx');
		setup.report(
			'identity:fx',
			'fatal',
			`draws nothing: fx is set but cannot be given a stable identity. Facet by a column ` +
				`or a fixed expression.`
		);
	}

	if (seriesChannel && !seriesKey) {
		refused.add('channel:series');
		setup.report(
			'channel:series',
			'warning',
			`draws as one series: the series channel cannot be given a stable identity. Group ` +
				`by a column or a fixed expression, not an aggregate, a window or bin().`
		);
	}
	// What a run before this one said of a channel that is right now.
	for (const kind of CHANNEL_KINDS) if (!refused.has(kind)) setup.resolve(kind);

	if (axes.length === 0 && !facetKey && !colorKey && !seriesKey) {
		// No categorical channel now. A run before this one may have found some
		// (a scale type that has settled since): what it left with the mark goes,
		// or the mark keeps reading that run's view, and its transforms that
		// run's dims.
		setup.setIdentitySource([], null);
		if (setup.identity()) setup.setIdentity(null);
		setup.others.releaseAll();
		return;
	}

	const categorical = [...axes.map(({ key, sql }) => ({ key, sql }))];
	for (const extra of [facetKey, colorKey, seriesKey]) {
		if (extra && !categorical.some((c) => c.key === extra.key)) categorical.push(extra);
	}

	// Fatal, unlike at C0: the query now selects these columns and reads FROM
	// the view. Failing here gives a message naming the mark and the fields;
	// continuing would fail at the binder with neither.
	// A mark that joins its ids to its groups reads its table and the dims; any
	// other selects id columns, from the view with exactly these fields.
	let view: string | null = null;
	if (setup.joinsIdsAfterGrouping()) {
		await setup.queryEngine.ensureDims(setup.table, { categorical });
	} else {
		view = await setup.queryEngine.ensureColumns(setup.table, { categorical });
	}
	// Torn down while the dims were built: the scales below may have been
	// dropped with a ChartScales the chart has since replaced. Only a
	// destroyed lifecycle, not a superseded setup run: identity goes to the
	// scales read live from the chart context, so a live run handing it
	// over is harmless.
	if (setup.destroyed()) return;
	// The fields and the view this call awaited, together and replacing: the
	// mark then selects only id columns the relation it reads has. Not from a
	// superseded run: a later one may ask for other fields (a scale type that
	// settled, a colour scale that attached), and whichever finished last
	// would otherwise leave fields of one run reading the view of another.
	if (!setup.superseded()) {
		setup.setIdentitySource(
			categorical.map(({ key }) => key),
			view
		);
	}

	// Tell the transforms which dim each categorical channel is identified by.
	//
	// This is what turns on the dense join: with a dim to join against, a
	// category that drops out of the top N keeps a row at zero instead of
	// vanishing, so its bar can shrink out rather than disappear on the frame
	// the reorder lands. Positional axes are what can be the band. Colour and
	// facet are there too, because densifying needs to know a channel carries
	// ids: one sharing the band's dim is filled from the dim, one from another
	// field takes the absent sentinel.
	//
	// Handed over rather than derived in the transform: the dim name is
	// session-suffixed and owned by the identity coordinator, and a transform
	// rebuilding it from a field name is two derivations that must agree and
	// eventually will not. Sizes are read now; a later Other reservation adds
	// one id, which does not move a row limit that coarse.
	const identity: Record<string, ChannelIdentity> = {};
	const describe = (channel: string, key: string, positional: boolean) => {
		const present = setup.queryEngine.presentTableFor(key, setup.table);
		// nulls="drop": its rows are filtered out, and dense() must not pad a
		// zero row for it either, or a sorted axis keeps a "(null)" slot.
		const nullId = setup.nulls() === 'drop' ? setup.queryEngine.identityFor(key).nullId : null;
		identity[channel] = {
			dim: setup.queryEngine.dimTableFor(key),
			size: setup.queryEngine.identityFor(key).values.length,
			positional,
			...(present ? { present } : {}),
			...(nullId !== null ? { dropNullId: nullId } : {})
		};
	};
	for (const { axis, key } of axes) describe(axis, key, true);
	// Each of these keys is in `categorical`, so its dim is built.
	if (colorKey) describe(setup.roles.color, colorKey.key, false);
	if (seriesChannel && seriesKey) describe(seriesChannel, seriesKey.key, false);
	if (facetKey) describe('__facet', facetKey.key, false);
	// Not from a superseded run either: finishing after the run that replaced
	// it, it would put back its own channels and drop that run's.
	if (!setup.superseded()) setup.setIdentity(identity);

	// Hand each band scale the engine's live id -> value array, so it can build
	// its slot table. This must happen for EVERY band axis, not only the ones
	// whose domain came from the dim: a sorted axis takes the ranking-query
	// path and an explicit domain skips the domain fetch altogether, and if
	// either were left without identity values its slot table would be empty
	// and the shader would read another scale's slots at offset 0.
	for (const { axis, key } of axes) {
		const identity = setup.queryEngine.identityFor(key);

		// An all-NULL column builds an empty dim, which reads as "no identity"
		// because hasIdentity is length > 0. The chart is then correctly empty
		// but silently so, and once the string fallback is gone there is
		// nothing else for it to fall back to. Say it out loud.
		if (identity.values.length === 0) {
			setup.report(
				`empty-axis:${axis}`,
				'warning',
				`draws nothing: "${key}" has no non-NULL values, so the ${axis} axis has no ` +
					`categories.`
			);
		} else setup.resolve(`empty-axis:${axis}`);

		const scale = setup.scaleOf(axis) as BandScaleState | null;
		scale?.setIdentity(identity);
	}

	// The facet scale adopts too: its displayOrder is what turns a cell index
	// into the id that cell renders, which the frame uniform reads.
	if (facetKey) {
		const facetScale = setup.facetScale() as BandScaleState | null;
		facetScale?.setIdentity(setup.queryEngine.identityFor(facetKey.key));

		// An explicit cell order, applied HERE rather than where the prop is
		// declared. ScaleRegistry ref-counts scales by chart id and calls
		// destroy() — which clears #explicitDomain and #extents — the moment
		// usage hits zero, leaving the same instance in the registry to be
		// handed back empty. A faceted container hits that every time: it
		// registers the scale under its own chart id, becomes a grid, and its
		// own usage drops to zero before the cells' marks mount. Anything
		// registered before that point is wiped by design.
		//
		// Mark setup runs after the wipe, and re-runs after any later one, so
		// this is the first moment the ordering can survive. Keyed by a
		// constant so several marks on one facet scale overwrite rather than
		// accumulate.
		const fxDomain = setup.fxDomain();
		if (facetScale && fxDomain?.length) {
			facetScale.addMark(fxDomain, '__fx-explicit', { explicit: true });
		}
	}

	// The colour scale adopts too, and turns ids into stable palette ranks.
	if (colorKey) {
		setup.colorScale()?.setIdentity(setup.queryEngine.identityFor(colorKey.key));
	}
	// And the series scale, whose channel now carries ids as well (`by`, or the
	// series ids of a continuous colour's field). Sharing a field with an
	// ordinal colour is the registry's business: the two are then one
	// instance, and the adoption above already covered it.
	if (seriesKey) {
		setup.seriesScale()?.setIdentity(setup.queryEngine.identityFor(seriesKey.key));
	}

	// The synthetic "Other" bucket has no row in any table, so its id has to
	// be reserved before a transform can write it. Reserved for every
	// categorical field of this mark rather than guessing which axis topN
	// will pick — at most two, and the transform looks its own field up.
	//
	// The latest run's business only: a superseded one would write its ids over
	// that run's, and its last loop would release claims that run holds.
	if (setup.superseded()) return;
	const otherScales = new Set<BandScaleState>();
	if (setup.hasOtherBucket()) {
		const otherIds: Partial<Record<'x' | 'y', number>> = {};
		for (const { axis, key } of axes) {
			const scale = setup.scaleOf(axis) as BandScaleState | null;
			// Always there by now: `axes` holds only axes whose resolved type is
			// band or point, and ChartScales resolves the scale instance eagerly
			// from registerScaleType, in this mark's constructor, so the scale
			// exists before setup runs. The guard is for the type, not a case.
			if (!scale) continue;
			// One Other per band scale, shared by every mark on it (see
			// retainOther). The scale also takes it as its Other id, so an
			// entrance can come out of Other and an exit go into it rather than
			// past the end of the axis.
			//
			// Held on EVERY categorical axis rather than re-deriving which axis
			// topN picked — that derivation living in two places is what silently
			// dropped the Other row once already. The axes topN did not pick are
			// unaffected: their id is on no row, so it is never displayed.
			otherScales.add(scale);
			setup.others.scales.add(scale);
			const other = await scale.retainOther(setup.markId, () =>
				setup.queryEngine.acquireSyntheticIdentity(key, 'Other')
			);
			// Superseded while it waited. The claim stays with the mark (retained
			// by mark id, listed in `others`): the run after this one takes it up.
			if (setup.superseded()) return;
			otherIds[axis] = other.id;

			// Re-adopt: acquiring may have appended to the value array, and a
			// scale that adopted before it must see the new entry.
			scale.setIdentity(setup.queryEngine.identityFor(key));
		}
		// topN buckets past its cutoff into these ids. The query parts rebuild:
		// anything assembled before the reservation had no id and left Other
		// out.
		// On the same entry as the axis's dim, keyed by the channel topN
		// resolves its band to. Kept as a separate map keyed by the source
		// field, every lookup once missed and the Other row was silently
		// dropped; one entry per channel cannot disagree with itself.
		//
		// Read after the awaits: a reset in between leaves nothing to add to.
		const current = setup.identity();
		if (current) {
			const withOther = { ...current };
			for (const [axis, otherId] of Object.entries(otherIds)) {
				if (withOther[axis]) withOther[axis] = { ...withOther[axis], otherId };
			}
			setup.setIdentity(withOther);
		}
	}
	// Scales this mark no longer draws an Other on (its axis or transform
	// changed) get their claim back.
	for (const scale of setup.others.scales) {
		if (!otherScales.has(scale)) setup.others.release(scale);
	}
}
