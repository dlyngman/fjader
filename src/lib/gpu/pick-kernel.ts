/**
 * Picking: the row a mark drew nearest the pointer, by two passes of workgroup
 * reduction. `nearest`: each of a workgroup's 256 lanes takes every 256th row
 * of the workgroup's block and keeps its nearest, and the lanes are reduced to
 * one candidate a workgroup. `reduce`: one workgroup reduces those to the
 * answer. So a distance keeps its whole f32 and a row its whole u32, which an
 * atomic minimum would have to pack together. Between equal distances the
 * higher row wins: the one drawn on top.
 *
 * What differs between marks is only where a row is: a `PickShape`, WGSL that
 * binds what it reads and says how far row `i` is from the pointer.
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

/** Bytes of one pick's parameters, as `Params` below. */
export const PICK_PARAMS_BYTES = 32;
/** Bytes of one answer: a distance and a row. */
export const PICK_ANSWER_BYTES = 8;
/** Bytes of one workgroup's candidate. */
export const PICK_FOUND_BYTES = 8;

/** The marks' shapes. `box`: the records bars and rects are placed in (gpu/placement.ts). */
export type PickShape = 'box';

/**
 * A shape's WGSL: `distance2(i, pointer)`, the square of the distance in device
 * px from the pointer to row `i`, 0 inside it, and negative for a row not drawn.
 */
const SHAPES: Record<PickShape, string> = {
	// A box of no width or height is not drawn, nor is one with no opacity: a
	// category the filter emptied keeps a row, and shows nothing to point at.
	box: /* wgsl */ `
	${BOX_RECORD_WGSL}
	@group(0) @binding(1) var<storage, read> records: array<Record>;
	fn distance2(i: u32, pointer: vec2f) -> f32 {
		let box = records[i].box;
		let lo = min(box.xy, box.zw);
		let hi = max(box.xy, box.zw);
		let size = hi - lo;
		if (${isNanExpr('size.x')} || ${isNanExpr('size.y')}) { return -1.0; }
		if (size.x <= 0.0 || size.y <= 0.0 || records[i].alpha <= 0.0) { return -1.0; }
		let out = max(max(lo - pointer, pointer - hi), vec2f(0.0));
		return dot(out, out);
	}`
};

export function pickWgsl(shape: PickShape): string {
	return /* wgsl */ `
struct Params {
	// Device px in the plot.
	pointer: vec2f,
	reach: f32,
	rows: u32,
	rowsALane: u32,
	groups: u32,
	// Which of the frame's answers this is.
	at: u32,
};
struct Found { d2: f32, row: u32 };

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(2) var<storage, read_write> found: array<Found>;
@group(0) @binding(3) var<storage, read_write> answers: array<Found>;
${SHAPES[shape]}

const LANES = ${PICK_LANES}u;
const NO_ROW = 0xffffffffu;
const FAR = 1e30;

var<workgroup> lanes: array<Found, LANES>;

fn nearer(a: Found, b: Found) -> bool {
	return a.d2 < b.d2 || (a.d2 == b.d2 && a.row > b.row);
}

// The lanes' candidates into lane 0's. Every invocation calls it: it holds barriers.
fn reduceLanes(lane: u32, mine: Found) {
	lanes[lane] = mine;
	workgroupBarrier();
	for (var half = LANES / 2u; half > 0u; half = half >> 1u) {
		if (lane < half) {
			let other = lanes[lane + half];
			if (nearer(other, lanes[lane])) { lanes[lane] = other; }
		}
		workgroupBarrier();
	}
}

@compute @workgroup_size(LANES)
fn nearest(
	@builtin(workgroup_id) group: vec3u,
	@builtin(local_invocation_index) lane: u32
) {
	let first = group.x * LANES * params.rowsALane + lane;
	var best = Found(FAR, NO_ROW);
	for (var j = 0u; j < params.rowsALane; j++) {
		let i = first + j * LANES;
		if (i >= params.rows) { break; }
		let here = Found(distance2(i, params.pointer), i);
		if (here.d2 >= 0.0 && nearer(here, best)) { best = here; }
	}
	reduceLanes(lane, best);
	if (lane == 0u) { found[group.x] = lanes[0]; }
}

@compute @workgroup_size(LANES)
fn reduce(@builtin(local_invocation_index) lane: u32) {
	var best = Found(FAR, NO_ROW);
	for (var g = lane; g < params.groups; g += LANES) {
		if (nearer(found[g], best)) { best = found[g]; }
	}
	reduceLanes(lane, best);
	if (lane == 0u) {
		let distance = sqrt(lanes[0].d2);
		let near = lanes[0].row != NO_ROW && distance <= params.reach;
		answers[params.at] = Found(distance, select(NO_ROW, lanes[0].row, near));
	}
}
`;
}

/** How `rows` rows are shared out: rows a lane, and workgroups. */
export function pickPlan(rows: number): { rowsALane: number; groups: number } {
	const rowsALane = Math.max(ROWS_A_LANE, Math.ceil(rows / (PICK_LANES * MAX_GROUPS)));
	return { rowsALane, groups: Math.max(1, Math.ceil(rows / (PICK_LANES * rowsALane))) };
}
