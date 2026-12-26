/**
 * Picking: the row a mark drew at a point, by two passes of workgroup
 * reduction. The SEARCH: each of a workgroup's 256 lanes takes every 256th row
 * of the workgroup's block and keeps its nearest, and the lanes are reduced to
 * one candidate a workgroup. `reduce`: one workgroup reduces those to the
 * answer. So a distance keeps its whole f32 and a row its whole u32, which an
 * atomic minimum would have to pack together.
 *
 * Distances are to a row's SHAPE: 0 inside it. Between equal ones the higher
 * row wins, the one drawn on top: under the pointer, that is the one seen.
 *
 * What differs between marks is only where a row is (`candidate`). Bars and
 * rects have it in their placement records (`BOX_SEARCH_WGSL`, here); a mark
 * placed as it is drawn brings a search of its own, compiled with its scales
 * (dots-pick.ts), built on the same `pickSearchWgsl`.
 */
import { isNanExpr } from './NanShaderLib';
import { BOX_RECORD_WGSL } from './placement';

/** A workgroup's lanes. */
export const PICK_LANES = 256;
/** Rows a lane reads: 4M rows are then about 1,000 workgroups. */
const ROWS_A_LANE = 16;
/** WebGPU's default limit on workgroups a dimension. */
const MAX_GROUPS = 65535;
/** No row within reach. */
export const NO_ROW = 0xffffffff;

/** Bytes of one pick's parameters, as `PickParams` below. */
export const PICK_PARAMS_BYTES = 32;
/** Bytes of a candidate, and of an answer: a distance, a row and where it is. */
export const PICK_FOUND_BYTES = 16;

const STRUCTS = /* wgsl */ `
struct PickParams {
	// Device px in the plot.
	pointer: vec2f,
	reach: f32,
	rows: u32,
	rowsALane: u32,
	groups: u32,
	// Which of the frame's answers this is.
	at: u32,
	// The search's own (PickSource.flags).
	flags: u32,
};
struct PickFound { d2: f32, row: u32, place: vec2f };

const PICK_LANES = ${PICK_LANES}u;
const PICK_NONE = PickFound(1e30, 0xffffffffu, vec2f(0.0));

var<workgroup> pickLanes: array<PickFound, PICK_LANES>;

fn pickNearer(a: PickFound, b: PickFound) -> bool {
	return a.d2 < b.d2 || (a.d2 == b.d2 && a.row > b.row);
}

// The lanes' candidates into lane 0's. Every invocation calls it: it holds barriers.
fn pickReduceLanes(lane: u32, mine: PickFound) {
	pickLanes[lane] = mine;
	workgroupBarrier();
	for (var half = PICK_LANES / 2u; half > 0u; half = half >> 1u) {
		if (lane < half) {
			let other = pickLanes[lane + half];
			if (pickNearer(other, pickLanes[lane])) { pickLanes[lane] = other; }
		}
		workgroupBarrier();
	}
}`;

/**
 * A search's WGSL, entry point `search`. `candidate` declares what it reads and
 * `fn candidate(i: u32) -> vec3f`: the square of the distance in device px from
 * `pick.pointer` to row `i`'s shape, negative for a row not drawn, and where the
 * row is.
 */
export function pickSearchWgsl(
	at: { group: number; params: number; found: number },
	candidate: string
): string {
	return /* wgsl */ `
${STRUCTS}
@group(${at.group}) @binding(${at.params}) var<uniform> pick: PickParams;
@group(${at.group}) @binding(${at.found}) var<storage, read_write> pickFound: array<PickFound>;
${candidate}

@compute @workgroup_size(PICK_LANES)
fn search(
	@builtin(workgroup_id) group: vec3u,
	@builtin(local_invocation_index) lane: u32
) {
	let first = group.x * PICK_LANES * pick.rowsALane + lane;
	var best = PICK_NONE;
	for (var j = 0u; j < pick.rowsALane; j++) {
		let i = first + j * PICK_LANES;
		if (i >= pick.rows) { break; }
		let c = candidate(i);
		let here = PickFound(c.x, i, c.yz);
		if (c.x >= 0.0 && pickNearer(here, best)) { best = here; }
	}
	pickReduceLanes(lane, best);
	if (lane == 0u) { pickFound[group.x] = pickLanes[0]; }
}
`;
}

/**
 * The search of placement records. A box of no width or height is not drawn,
 * nor is one with no opacity: a category the filter emptied keeps a row, and
 * shows nothing to point at.
 */
export const BOX_SEARCH_WGSL = pickSearchWgsl(
	{ group: 0, params: 0, found: 2 },
	/* wgsl */ `
${BOX_RECORD_WGSL}
@group(0) @binding(1) var<storage, read> records: array<Record>;
fn candidate(i: u32) -> vec3f {
	let box = records[i].box;
	let lo = min(box.xy, box.zw);
	let hi = max(box.xy, box.zw);
	let size = hi - lo;
	if (${isNanExpr('size.x')} || ${isNanExpr('size.y')}) { return vec3f(-1.0); }
	if (size.x <= 0.0 || size.y <= 0.0 || records[i].alpha <= 0.0) { return vec3f(-1.0); }
	let out = max(max(lo - pick.pointer, pick.pointer - hi), vec2f(0.0));
	return vec3f(dot(out, out), (lo + hi) * 0.5);
}`
);

/** The second pass, every search's. */
export const REDUCE_WGSL = /* wgsl */ `
${STRUCTS}
@group(0) @binding(0) var<uniform> pick: PickParams;
@group(0) @binding(2) var<storage, read_write> pickFound: array<PickFound>;
@group(0) @binding(3) var<storage, read_write> answers: array<PickFound>;

@compute @workgroup_size(PICK_LANES)
fn reduce(@builtin(local_invocation_index) lane: u32) {
	var best = PICK_NONE;
	for (var g = lane; g < pick.groups; g += PICK_LANES) {
		if (pickNearer(pickFound[g], best)) { best = pickFound[g]; }
	}
	pickReduceLanes(lane, best);
	if (lane == 0u) {
		let found = pickLanes[0];
		let distance = sqrt(found.d2);
		let near = found.row != PICK_NONE.row && distance <= pick.reach;
		answers[pick.at] = PickFound(distance, select(PICK_NONE.row, found.row, near), found.place);
	}
}
`;

/** How `rows` rows are shared out: rows a lane, and workgroups. */
export function pickPlan(rows: number): { rowsALane: number; groups: number } {
	const rowsALane = Math.max(ROWS_A_LANE, Math.ceil(rows / (PICK_LANES * MAX_GROUPS)));
	return { rowsALane, groups: Math.max(1, Math.ceil(rows / (PICK_LANES * rowsALane))) };
}
