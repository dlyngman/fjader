import { identityKeyFor } from '$lib/query-engine/identity-key';
import { MAX_SUB_BANDS } from '$lib/gpu/sub-band';

/** The `group` prop: the colour's field (`true`), a field, or none. */
export type GroupProp = boolean | string | object | null | undefined;

/** What a mark groups by, worked out from its props. */
export interface GroupPlan {
	/** The field its bands are split by; null: not split. */
	field: string | object | null;
	/** Whether that is the field it is coloured by: its rows carry the ids already. */
	onColor: boolean;
	/** Why the mark cannot group as asked, for reportPropProblem. */
	problem: string | null;
}

const NONE: GroupPlan = { field: null, onColor: false, problem: null };

/**
 * What a `group` prop asks for on a mark coloured by `color` over the band
 * field `band`. `true` is the colour's field, and never a `by`, which names
 * single items on dots. The band's own field splits nothing: every band would
 * hold one full slot and the rest empty.
 */
export function groupPlan(args: {
	group: GroupProp;
	/** The field the mark is coloured by, or null for a constant colour. */
	color: unknown;
	/** The colour channel's name, for what is said. */
	colorProp: 'fill' | 'stroke';
	band: unknown;
	/** The component's name, likewise. */
	name: string;
}): GroupPlan {
	const { group, color, colorProp, band, name } = args;
	if (group == null || group === false) return NONE;
	const colorKey = identityKeyFor(color)?.key ?? null;
	const field = group === true ? color : group;
	const key = identityKeyFor(field)?.key ?? null;
	if (key === null) {
		const asked =
			group === true
				? `${name}: group takes the field of ${colorProp}, and this ${colorProp} is no category.`
				: `${name}: group takes a category, a column or a fixed expression.`;
		return { ...NONE, problem: `${asked} Name one: group="species".` };
	}
	if (key === identityKeyFor(band)?.key) return NONE;
	return { field: field as string | object, onColor: key === colorKey, problem: null };
}

/** Why `count` categories cannot be drawn as sub-bands, or null. */
export function subBandProblem(name: string, count: number): string | null {
	return count > MAX_SUB_BANDS
		? `${name}: group has ${count} categories, and a band holds at most ${MAX_SUB_BANDS}.`
		: null;
}
