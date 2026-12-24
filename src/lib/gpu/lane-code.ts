import { isNegativeOrNanExpr } from './NanShaderLib';

/**
 * One number a row that says which LANE it is of: its band category, its
 * series and its group, packed.
 *
 * A path over a band axis (a violin) has a lane for each (band, series): its
 * points are joined within one, and a transition carries each to itself. Both
 * go by the rows' series column, whose ids repeat from band to band: by those
 * alone a transition takes the first band's lane for every band's. So the
 * series column carries this code, which no two lanes share, and a shader reads
 * the ids back out of it. A transition's samples keep it, as they keep any
 * series id, where they have no other column to say their band by.
 *
 * An f32 holds whole numbers to 2^24 exactly: 10 bits of band, 9 of series, 5
 * of group. Each field is its id plus one, so the absent id (-1) is 0 and the
 * code is never negative. An id past its field has no code: NaN, which no
 * renderer draws, and `laneProblem` says why.
 */

const SERIES_BITS = 9;
const GROUP_BITS = 5;
const BAND_SHIFT = SERIES_BITS + GROUP_BITS;

/** The largest id each field holds. */
export const LANE_MAX = { band: 1022, series: 510, group: 30 } as const;

export type LaneField = keyof typeof LANE_MAX;

/** The code of a lane; -1 for a field it has none of. NaN for an id past its field. */
export function laneCode(band: number, series = -1, group = -1): number {
	const holds = (id: number, field: LaneField) => id >= -1 && id <= LANE_MAX[field];
	if (!holds(band, 'band') || !holds(series, 'series') || !holds(group, 'group')) return NaN;
	return ((band + 1) << BAND_SHIFT) | ((series + 1) << GROUP_BITS) | (group + 1);
}

/** `laneCode` over SQL expressions of the ids (REAL, -1 for absent), as a REAL. */
export function laneCodeSQL(band: string, series: string | null, group: string | null): string {
	const holds = (id: string, field: LaneField) => `${id} BETWEEN -1 AND ${LANE_MAX[field]}`;
	const all = [holds(band, 'band')];
	let code = `(${band} + 1) * ${1 << BAND_SHIFT}`;
	if (series) {
		all.push(holds(series, 'series'));
		code += ` + (${series} + 1) * ${1 << GROUP_BITS}`;
	}
	if (group) {
		all.push(holds(group, 'group'));
		code += ` + (${group} + 1)`;
	}
	// A NULL id fails the test too: NaN, never a NULL in the column.
	return `CAST(CASE WHEN ${all.join(' AND ')} THEN ${code} ELSE 'NaN'::REAL END AS REAL)`;
}

/** The CPU twins of LANE_WGSL's readers: the id a code holds, -1 for none. */
export const laneId: Record<LaneField, (code: number) => number> = {
	band: (code) => (code >= 0 ? (code >>> BAND_SHIFT) - 1 : -1),
	series: (code) => (code >= 0 ? ((code >>> GROUP_BITS) & ((1 << SERIES_BITS) - 1)) - 1 : -1),
	group: (code) => (code >= 0 ? (code & ((1 << GROUP_BITS) - 1)) - 1 : -1)
};

/** `laneBand`, `laneSeries` and `laneGroup`: the id a code holds, -1 for none. */
export const LANE_WGSL = /* wgsl */ `
    // Before the cast: u32() of a negative or a NaN is indeterminate.
    fn laneBand(code: f32) -> f32 {
      if (${isNegativeOrNanExpr('code')}) { return -1.0; }
      return f32(u32(code) >> ${BAND_SHIFT}u) - 1.0;
    }
    fn laneSeries(code: f32) -> f32 {
      if (${isNegativeOrNanExpr('code')}) { return -1.0; }
      return f32((u32(code) >> ${GROUP_BITS}u) & ${(1 << SERIES_BITS) - 1}u) - 1.0;
    }
    fn laneGroup(code: f32) -> f32 {
      if (${isNegativeOrNanExpr('code')}) { return -1.0; }
      return f32(u32(code) & ${(1 << GROUP_BITS) - 1}u) - 1.0;
    }`;

/** Why a field of `size` ids does not fit its part of the code, or null. */
export function laneProblem(field: LaneField, size: number): string | null {
	const most = LANE_MAX[field] + 1;
	return size > most ? `its ${field} has ${size} categories, and it holds at most ${most}` : null;
}
