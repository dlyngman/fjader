/**
 * Same-chart coordination of `bin()` options: a bare `bin('x')` takes the
 * options an author wrote on a sibling's `bin('x', { … })`, so a histogram and
 * a binned line or labels over one field share their bins without repeating
 * them. Strictly within one chart, never across linked ones.
 *
 * Pure: ChartConfig collects the claims of its visible entries
 * (`binInheritance`), a mark maps its select through them
 * (`inheritSelectBins`). Resolved by SCALE_PRIORITIES, as scale requirements
 * are: options an author wrote are a MANDATE; a bare `bin()` ACCEPTs. B2
 * (density adoption from a sibling `kde()`) resolves the same way.
 *
 * - Matched by table, axis and field: a field's bins are planned from its
 *   table's extent, and an axis is shared by table and column (scale-key.ts).
 * - Only the grid propagates, never `offset`: that places a mark's geometry
 *   in its bin (a rect's x1 at 0, x2 at 1; a line's point at 0.5,
 *   path-dim.ts). A `bin('x', { offset })` with no grid option is bare, and
 *   keeps its offset.
 * - A `kde()` of density or rate neither inherits nor propagates: its grid is
 *   its own (finer smooths better), and its units do not depend on the bin
 *   width. A `kde({ stat: 'count' })` takes part: its counts are on its
 *   sibling histogram's scale only at the same bins.
 * - Two different MANDATEs on one key: no inheritance (each keeps its own,
 *   a bare sibling its default), said once.
 *
 * And a histogram's `stat` (B2): a rect histogram with none of its own
 * (ACCEPT) adopts a sibling `kde()`'s density or rate (PREFER) over the same
 * table, binned field and value, so the two share a unit; a `stat` its author
 * wrote, `count` included, is a MANDATE. The stat and `common` resolve apart:
 * the stat decides the histogram's axis (held, fitted, titled) and is in its
 * config, so a kde() coming or going rebuilds it once; `common` is a getter
 * its binStat reads when the query is assembled, so the kde()'s palette
 * toggle re-queries it without a rebuild.
 */
import { AutoBinNode, isBinExpression } from '$lib/sql/bin';
import { isNode } from '@uwdata/mosaic-sql';
import { isKdeTransform, KDE_COMMON, KDE_PER_SERIES } from '$lib/transforms/kde';
import { SCALE_PRIORITIES } from '$lib/scales/ScalePriorities';
import type { Transform } from '$lib/types';

/** The channels a `bin()` can sit in. */
export const BIN_CHANNELS = ['x', 'x1', 'x2', 'y', 'y1', 'y2'] as const;

/** Options that place a mark's geometry in its bin, not the bins themselves. */
const GEOMETRY_OPTIONS = new Set(['offset']);

/** A node's grid options: its own, less `offset` and the unset ones. */
export function gridOptions(node: AutoBinNode): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(node.options ?? {})) {
		if (value === undefined || GEOMETRY_OPTIONS.has(key)) continue;
		out[key] = value;
	}
	return out;
}

/** The field a node bins, as one string: a column's name, an expression's SQL. */
export function binFieldKey(node: AutoBinNode): string {
	return typeof node.field === 'string' ? node.field : String(node.field);
}

/** Whether a mark with `transforms` takes part: not a kde() of density or rate. */
export function takesPartInBins(transforms: readonly Transform[] | null | undefined): boolean {
	return !(transforms ?? []).some((t) => isKdeTransform(t) && t.kde.stat !== 'count');
}

/** One explicit `bin()` a mark claims for its table, axis and field. */
export interface BinClaim {
	table: string;
	axis: 'x' | 'y';
	field: string;
	options: Record<string, unknown>;
	priority: number;
}

/** What ChartConfig reads of an entry. */
export interface BinClaimSource {
	table?: unknown;
	transforms?: readonly Transform[];
	[channel: string]: unknown;
}

/** The MANDATE claims of a mark that takes part: its `bin()`s with a grid option. */
export function binClaimsOf(entry: BinClaimSource): BinClaim[] {
	const table = entry.table;
	if (typeof table !== 'string' || !takesPartInBins(entry.transforms)) return [];
	const claims: BinClaim[] = [];
	for (const channel of BIN_CHANNELS) {
		const node = entry[channel];
		if (!isBinExpression(node)) continue;
		const options = gridOptions(node);
		if (Object.keys(options).length === 0) continue;
		claims.push({
			table,
			axis: channel[0] as 'x' | 'y',
			field: binFieldKey(node),
			options,
			priority: SCALE_PRIORITIES.MANDATE
		});
	}
	return claims;
}

/** A stable string of a grid: keys sorted, so equal options compare equal. */
function gridKey(options: Record<string, unknown>): string {
	return JSON.stringify(
		Object.keys(options)
			.sort()
			.map((k) => [k, options[k]])
	);
}

/** An axis and a field as one key: the axis is one letter, so the colon cannot be the field's. */
const claimKey = (axis: string, field: string) => `${axis}:${field}`;

/** The keys (axis and field) of a select's bare `bin()`s: what it can inherit. */
export function bareBinKeys(select: Record<string, unknown>): string[] {
	const keys: string[] = [];
	for (const channel of BIN_CHANNELS) {
		const node = select[channel];
		if (!isBinExpression(node) || Object.keys(gridOptions(node)).length > 0) continue;
		const key = claimKey(channel[0], binFieldKey(node));
		if (!keys.includes(key)) keys.push(key);
	}
	return keys;
}

/**
 * The grids a bare `bin()` on `table` inherits, by axis and field, as one
 * string (so a mark's derived state settles when nothing changed): a key
 * maps to the winning grid, or to null where two MANDATEs disagree. Only the
 * `keys` asked for, when given: bins on another field change nothing.
 */
export function resolveBinInheritance(
	claims: readonly BinClaim[],
	table: string,
	keys?: readonly string[]
): string {
	const best = new Map<string, { priority: number; grids: Map<string, Record<string, unknown>> }>();
	for (const c of claims) {
		if (c.table !== table) continue;
		const key = claimKey(c.axis, c.field);
		if (keys && !keys.includes(key)) continue;
		const at = best.get(key);
		if (!at || c.priority > at.priority) {
			best.set(key, { priority: c.priority, grids: new Map([[gridKey(c.options), c.options]]) });
		} else if (c.priority === at.priority) {
			at.grids.set(gridKey(c.options), c.options);
		}
	}
	const out: Record<string, Record<string, unknown> | null> = {};
	for (const key of [...best.keys()].sort()) {
		const { grids } = best.get(key)!;
		out[key] = grids.size === 1 ? [...grids.values()][0] : null;
	}
	return JSON.stringify(out);
}

/** Inherited nodes, one a source node and grid: the same object each time. */
const inherited = new WeakMap<AutoBinNode, Map<string, AutoBinNode>>();
/** Conflicts said, by field: once each. */
const said = new Set<string>();

/**
 * `select` with each bare `bin()` given its inherited grid (`inheritance`,
 * ChartConfig.binInheritanceFor's string, '{}' for a mark that does not take
 * part), keeping its own offset; the select itself when nothing is inherited.
 * Every mark that takes `bin()` derives its select through it, in three
 * steps so that a change elsewhere in the chart stops at the string:
 *
 *   rawSelect = $derived(buildSelectFromChannels(…))
 *   binGrid = $derived(config.binInheritanceFor(table, rawSelect, takesPart))
 *   channelSelect = $derived(inheritSelectBins(rawSelect, binGrid))
 *
 * so its fit, its held axis and its lifecycle all read the inherited
 * `followsView`, and are rebuilt only when its grid changes.
 */
export function inheritSelectBins<S extends Record<string, unknown>>(
	select: S,
	inheritance: string
): S {
	if (inheritance === '{}') return select;
	const grids = JSON.parse(inheritance) as Record<string, Record<string, unknown> | null>;
	let out: S | null = null;
	for (const channel of BIN_CHANNELS) {
		const node = select[channel];
		if (!isBinExpression(node) || Object.keys(gridOptions(node)).length > 0) continue;
		const key = claimKey(channel[0], binFieldKey(node));
		if (!(key in grids)) continue;
		const grid = grids[key];
		if (grid === null) {
			if (!said.has(key)) {
				said.add(key);
				console.warn(
					`fjader: marks on one chart give bin('${binFieldKey(node)}') different options; a bare bin() of it keeps its own`
				);
			}
			continue;
		}
		const gk = gridKey(grid);
		let byGrid = inherited.get(node);
		if (!byGrid) inherited.set(node, (byGrid = new Map()));
		let next = byGrid.get(gk);
		if (!next) {
			const offset = node.options?.offset;
			next = new AutoBinNode(node.field, { ...grid, ...(offset !== undefined ? { offset } : {}) });
			byGrid.set(gk, next);
		}
		out ??= { ...select };
		(out as Record<string, unknown>)[channel] = next;
	}
	return out ?? select;
}

// -----------------------------------------------------------------------------
// A histogram's stat, adopted from a sibling kde() (B2)
// -----------------------------------------------------------------------------

/** The aggregate on `axis` (its `axis` or `axis2` channel), as SQL text, or null. */
function valueKeyOf(select: Record<string, unknown>, axis: 'x' | 'y'): string | null {
	for (const channel of [axis, `${axis}2`]) {
		const value = select[channel];
		if (isNode(value) && (value as unknown as { type?: string }).type === 'AGGREGATE') {
			return String(value);
		}
	}
	return null;
}

/**
 * A violin's value: its `spread`, the count of rows it is by default, across the
 * category on `axis`. Null where nothing is there. Never the key of a value ON
 * the axis: bars up an axis and a width across a band are not one unit.
 */
function spreadKeyOf(select: Record<string, unknown>, axis: 'x' | 'y'): string | null {
	const band = select[axis] ?? select[`${axis}2`];
	if (band == null || typeof band === 'number') return null;
	return `spread ${String(select.spread ?? 'count(*)')}`;
}

/**
 * What a histogram and a kde() must share to share a stat: the binned axis
 * and field, and the value (a count() beside a count(); a density of weights
 * is another distribution than one of rows). Null without bins on one axis
 * only, or without an aggregate on the other.
 */
export function distributionKeyOf(select: Record<string, unknown>): string | null {
	const x = [select.x, select.x1].find(isBinExpression);
	const y = [select.y, select.y1].find(isBinExpression);
	if (!x === !y) return null;
	const bins = (x ?? y)!;
	const axis = x ? 'y' : 'x';
	const value = valueKeyOf(select, axis) ?? spreadKeyOf(select, axis);
	return value ? `${x ? 'x' : 'y'}:${binFieldKey(bins)}|${value}` : null;
}

/** A kde() of density or rate offering its stat to a histogram beside it. */
export interface StatOffer {
	table: string;
	key: string;
	markId: string;
	stat: 'density' | 'rate';
	/** The authored common, before the palette's override (kde.common()); null: not given. */
	common: () => boolean | null;
	priority: number;
}

/** The offer of a mark with a kde() of density or rate (PREFER), or none. */
export function statOffersOf(entry: BinClaimSource & { id?: string }): StatOffer[] {
	const table = entry.table;
	if (typeof table !== 'string' || typeof entry.id !== 'string') return [];
	const kde = (entry.transforms ?? []).find(isKdeTransform);
	if (!kde || kde.kde.stat === 'count') return [];
	const key = distributionKeyOf(entry);
	if (!key) return [];
	return [
		{
			table,
			key,
			markId: entry.id,
			stat: kde.kde.stat,
			common: kde.kde.common,
			priority: SCALE_PRIORITIES.PREFER
		}
	];
}

/** Said once each: two kde()s offering different stats, or different commons. */
const saidStat = new Set<string>();
function sayOnce(key: string, message: string): void {
	if (saidStat.has(key)) return;
	saidStat.add(key);
	console.warn(`fjader: ${message}`);
}

/** The stat the offers agree on, or null (none, or two that disagree: said once). */
export function resolveStatAdoption(offers: readonly StatOffer[]): 'density' | 'rate' | null {
	const stats = new Set(offers.map((o) => o.stat));
	if (stats.size === 0) return null;
	if (stats.size > 1) {
		sayOnce(
			`stat:${offers[0].key}`,
			'kde()s on one chart show one field as both a density and a rate; a histogram beside them keeps its counts'
		);
		return null;
	}
	return [...stats][0];
}

/**
 * The `common` a histogram adopting a density takes: the offers' effective
 * one (`effective`: the palette's override, else the authored), or true where
 * they disagree (said once): the histogram stays a density either way.
 */
export function resolveAdoptedCommon(
	offers: readonly StatOffer[],
	effective: (offer: StatOffer) => boolean
): boolean {
	const commons = new Set(offers.map(effective));
	if (commons.size === 1) return [...commons][0];
	if (commons.size > 1) {
		sayOnce(
			`common:${offers[0].key}`,
			"kde()s on one chart give one density different totals (common); a histogram beside them takes the facet's"
		);
	}
	return true;
}

/** The palette's value of a kde()'s `common`, given its base: KDE_COMMON or KDE_PER_SERIES. */
export function kdeCommonParam(base: boolean): string {
	return base ? KDE_COMMON : KDE_PER_SERIES;
}
