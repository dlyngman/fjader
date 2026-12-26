/**
 * M4 Decimation Compute Shader
 *
 * GPU compute shader that implements the M4 algorithm for line decimation.
 * For each pixel bin, keeps 4 representative points (First, Last, Min-Y, Max-Y)
 * to preserve visual fidelity while dramatically reducing vertex count.
 *
 * Uses 10 compute dispatches, in order:
 *   initBins: the decision where it is known now (forced, or auto without a
 *     window) + init bin atomics
 *   binPoints: bin each point by x (when decimating or windowed);
 *     subgroup-reduced atomics where the device has `subgroups`
 *   window, windowScan: each series' window of rows around the view, their
 *     offsets and the draw's count; in auto, the decision
 *   findMinMaxIndices: indices of each bin's min and max y (decimating)
 *   plan: each bin's unique points and their count (decimating); a windowed
 *     line's boundary bins keep what its window draws there
 *   scan: each bin's offset in its series (prefix sum of the counts)
 *   emit: each bin's points at their final place, NaN after
 *   passthroughXY, passthroughSC: the rows (or each series' window) copied
 *     to the output, and the count (passing through)
 *
 * The decision, decimate or pass the rows through, is the GPU's, every frame,
 * from the view as drawn (M4_CONFIG: 'auto'): initBins for a line without a
 * window, the window scan otherwise. JS can force either for parity checks.
 * drawIndirect lets the GPU control its own instance count.
 *
 * Passthrough is split into two sub-dispatches (XY + series/color) to stay
 * within the 8 storage buffer per-stage limit.
 *
 * Bind group layout:
 *   Group 0: Input data + config + bins
 *   Group 1: Control buffer (OR output arrays)
 *
 * The x scale's params reach binPoints, findMinMaxIndices and plan as
 * immediates, pushed before each dispatch, rather than as an index into the
 * global scale table.
 *
 * Every pass reads and writes the data through u32 views. NaN (a null, or an
 * empty bin) is found by its bit pattern and moved as bits, never compared as
 * a float: Metal compilers may fold `x != x` to false (see NanShaderLib), and
 * where they do, a NaN point is taken for a real one.
 */

import { rowOfWGSL } from '../device-limits';
import { NAN_WGSL } from '../NanShaderLib';

const WORKGROUP_SIZE = 256;
/** The row of a thread, in the kernels over rows (dispatchLines): past 16.7M they take more than one line. */
const ROW_OF = rowOfWGSL(WORKGROUP_SIZE);

/**
 * The config every kernel reads (32 bytes, written by M4Decimator), and what
 * it decides. decimationMode: 0 auto, 1 decimate, 2 pass the rows through.
 * windowed: 1 when a passthrough is to copy and draw only each series' rows
 * around the view (the rows sorted along x in their series), 0 for every row
 * (a line drawn in its own order, which can loop back in x).
 *
 * Auto: the GPU picks, every frame, from the drawn view, whichever draws the
 * same line with fewer segments. Windowed, by the rows in view (the window
 * scan): passthrough while every series' window holds at most four rows a
 * bin, the most a decimated series draws, else decimate. At four points a
 * device pixel the two are not told apart. Unwindowed, by the row count
 * alone (init). A function of the frame's inputs, config and x scale only,
 * like every pass: an unchanged frame is still skipped (M4Decimator.encode).
 * The decision is control[4], which the passes after the scan read.
 */
const M4_CONFIG = /* wgsl */ `
struct M4Config {
	pointCount: u32,
	numBins: u32,
	numSeries: u32,
	windowed: u32,
	_reserved0: u32,
	_reserved1: u32,
	_reserved2: u32,
	decimationMode: u32,
};

// The output's rows when decimating: four a bin, a block a series.
fn outputSize() -> u32 {
	return config.numBins * config.numSeries * 4u;
}

// The window of rows around the view, for a passthrough or for auto to count.
fn windowing() -> bool {
	return config.decimationMode != 1u && config.windowed == 1u;
}

// Auto without a window: decided by the row count alone (initBins).
fn autoDecimatesAll() -> bool {
	return config.decimationMode == 0u && config.windowed == 0u && config.pointCount > outputSize();
}

// Whether the rows are binned: to decimate, or to find the window.
fn binning() -> bool {
	return config.decimationMode == 1u || windowing() || autoDecimatesAll();
}
`;

/**
 * Shared type definitions used across all kernels.
 */
const SHARED_TYPES = /* wgsl */ `
${M4_CONFIG}

struct M4Bin {
	firstIdx: atomic<u32>,
	lastIdx: atomic<u32>,
	minYSortable: atomic<u32>,
	maxYSortable: atomic<u32>,
	minYIdx: atomic<u32>,
	maxYIdx: atomic<u32>,
};

fn sortableFromBits(bits: u32) -> u32 {
	return select(~bits, bits ^ 0x80000000u, (bits & 0x80000000u) == 0u);
}

${NAN_WGSL}
`;

/** Bytes of immediate data passes 1 and 2 read: one ScaleParam. */
const X_SCALE_IMMEDIATE_SIZE = 16;

/**
 * The x scale the binning reads, as immediates: the same four floats a chart's
 * own shaders get, written by the coordinator. A value rather than an index
 * into the global table, so there is no slot for it to go stale against.
 */
const X_SCALE_IMMEDIATE = /* wgsl */ `
struct ScaleParam {
	p1: f32,
	p2: f32,
	p3: f32,
	p4: f32,
};

var<immediate> xScale: ScaleParam;
`;

/**
 * Pass 0: the decision where it is known now + initialize bins.
 *
 * Thread 0 writes the decision flag to control[4] and the instance count for
 * a forced mode and for auto without a window; auto with one is decided by
 * the window scan, and is passthrough until then. All threads init bins.
 *
 * Control buffer layout: [vertexCount, instanceCount, firstVertex,
 * firstInstance, shouldDecimate]. drawIndirect reads first 4 u32s only.
 *
 * Group 0: inputLayout (data dummies + config + bins)
 * Group 1: controlLayout (control)
 */
const INIT_BINS_SHADER = /* wgsl */ `
${SHARED_TYPES}

@group(0) @binding(4) var<uniform> config: M4Config;
@group(0) @binding(5) var<storage, read_write> bins: array<M4Bin>;
@group(1) @binding(0) var<storage, read_write> control: array<atomic<u32>>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
	let binKey = gid.x;
	let totalBins = config.numSeries * config.numBins;

	// Thread 0: the decision where it is known, and the instance count.
	if (binKey == 0u) {
		let shouldDec = config.decimationMode == 1u || autoDecimatesAll();
		atomicStore(&control[4], select(0u, 1u, shouldDec));
		atomicStore(&control[1], select(0u, outputSize(), shouldDec));
	}

	// Always init bins — cheap and ensures clean state for potential decimation.
	if (binKey >= totalBins) { return; }

	atomicStore(&bins[binKey].firstIdx, 0xFFFFFFFFu);
	atomicStore(&bins[binKey].lastIdx, 0u);
	atomicStore(&bins[binKey].minYSortable, 0xFFFFFFFFu);
	atomicStore(&bins[binKey].maxYSortable, 0u);
	atomicStore(&bins[binKey].minYIdx, 0xFFFFFFFFu);
	atomicStore(&bins[binKey].maxYIdx, 0xFFFFFFFFu);
}
`;

/**
 * Whether this frame decimates, as initBins or the window scan decided
 * (control[4]): read once a workgroup and shared, so the value is uniform and
 * one atomic is read a workgroup, not one a row. Every invocation must reach
 * it (it holds a barrier): call it before any return that is not uniform.
 * Needs `control` bound and the local invocation index.
 */
const DECIDED = /* wgsl */ `
var<workgroup> decidedShared: u32;

fn decimating(local: u32) -> bool {
	if (local == 0u) { decidedShared = atomicLoad(&control[4]); }
	return workgroupUniformLoad(&decidedShared) == 1u;
}
`;

/** The bin key of a row that is not binned (NaN x or y, no series). */
const NO_BIN = 0xffffffff;

/**
 * Which bin a row falls in: its series' block, then its x through the x
 * scale. Bins 0 and numBins−1 are boundary bins, catching the rows off either
 * end of the view (for the line's connections out of it); bins 1..numBins−2
 * are the view's pixels. NO_BIN for a row that is not binned: NaN x or y,
 * tested on the bits before either becomes a float, or a series that is NaN,
 * negative (null) or past the last. The binning passes all call this, so they
 * agree on every row's bin.
 */
const BIN_KEY_OF = /* wgsl */ `
${ROW_OF}
const NO_BIN = ${NO_BIN}u;

fn binKeyOf(xb: u32, yb: u32, seriesB: u32) -> u32 {
	if (isNanBits(xb) || isNanBits(yb) || isNanBits(seriesB)) { return NO_BIN; }
	let seriesF = bitcast<f32>(seriesB);
	if (seriesF < 0.0) { return NO_BIN; }
	let series = u32(seriesF);
	if (series >= config.numSeries) { return NO_BIN; }

	let t = (bitcast<f32>(xb) - xScale.p1) / (xScale.p2 - xScale.p1);
	var bin: u32;
	if (t < 0.0) {
		bin = 0u;
	} else if (t > 1.0) {
		bin = config.numBins - 1u;
	} else {
		let innerBins = config.numBins - 2u;
		bin = 1u + min(u32(floor(t * f32(innerBins))), innerBins - 1u);
	}
	return series * config.numBins + bin;
}
`;

/** The bindings passes 1 and 2 read (group 1, the control buffer, is bound but unread). */
const BIN_BINDINGS = /* wgsl */ `
@group(0) @binding(0) var<storage, read> xBits: array<u32>;
@group(0) @binding(1) var<storage, read> yBits: array<u32>;
@group(0) @binding(2) var<storage, read> seriesBits: array<u32>;
@group(0) @binding(4) var<uniform> config: M4Config;
@group(0) @binding(5) var<storage, read_write> bins: array<M4Bin>;
`;

/**
 * Pass 1: Bin each point by scaled x position, one thread a row: four atomics
 * on its bin (first and last index, min and max y).
 *
 * When decimating, and in a windowed passthrough (the boundary bins and the
 * view's first and last rows give each series' window). Read from the
 * config: a uniform, so the return is uniform control flow, and no atomic
 * read of one word by every row.
 *
 * Group 0: inputLayout (x, y, series, [color dummy], config, bins)
 * Group 1: controlLayout (bound, unread)
 * Immediates: the x scale (ScaleParam)
 */
const BIN_POINTS_SHADER = /* wgsl */ `
requires immediate_address_space;
${SHARED_TYPES}
${X_SCALE_IMMEDIATE}
${BIN_BINDINGS}
${BIN_KEY_OF}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
	if (!binning()) { return; }

	let idx = rowOf(gid);
	if (idx >= config.pointCount) { return; }

	let yb = yBits[idx];
	let binKey = binKeyOf(xBits[idx], yb, seriesBits[idx]);
	if (binKey == NO_BIN) { return; }

	atomicMin(&bins[binKey].firstIdx, idx);
	atomicMax(&bins[binKey].lastIdx, idx);

	let ySortable = sortableFromBits(yb);
	atomicMin(&bins[binKey].minYSortable, ySortable);
	atomicMax(&bins[binKey].maxYSortable, ySortable);
}
`;

/**
 * Pass 1, where the device has \`subgroups\`: the same bins, with the atomics
 * reduced across a subgroup first.
 *
 * The rows are sorted by (series, x), so neighbouring threads mostly fall in
 * one bin, and zoomed in, every row off the view piles into a boundary bin:
 * four atomics a row on one address serialize. Here a subgroup whose binned
 * rows all share a bin reduces their first and last index and min and max y,
 * and one lane does the four atomics for all of them; its rows that are not
 * binned (NaN, a null series, past the end) take no part. A subgroup that
 * spans bins does them a row at a time, as pass 1 does.
 * The bins come out the same either way: min and max are order-free.
 *
 * Subgroup operations need uniform control flow, so after the decimation
 * check (on a uniform) no thread returns: a row past the end or not binned
 * carries NO_BIN and neutral values through every reduction. No subgroup size
 * is assumed (Apple 32, NVIDIA 32, AMD 32 or 64, Intel 8 to 32).
 */
const BIN_POINTS_SUBGROUP_SHADER = /* wgsl */ `
enable subgroups;
requires immediate_address_space;
${SHARED_TYPES}
${X_SCALE_IMMEDIATE}
${BIN_BINDINGS}
${BIN_KEY_OF}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
	if (!binning()) { return; }

	let idx = rowOf(gid);
	var binKey = NO_BIN;
	var ySortable = 0u;
	if (idx < config.pointCount) {
		let yb = yBits[idx];
		binKey = binKeyOf(xBits[idx], yb, seriesBits[idx]);
		ySortable = sortableFromBits(yb);
	}
	let valid = binKey != NO_BIN;

	// In uniform control flow, every lane taking part.
	let elected = subgroupElect();
	let firstIdx = subgroupMin(select(0xFFFFFFFFu, idx, valid));
	let lastIdx = subgroupMax(select(0u, idx, valid));
	let minY = subgroupMin(select(0xFFFFFFFFu, ySortable, valid));
	let maxY = subgroupMax(select(0u, ySortable, valid));
	// NO_BIN is the largest key: a lane that is not binned never sets the min,
	// and gives 0 to the max. Equal, and not NO_BIN: every binned lane in one bin.
	let leader = subgroupMin(binKey);
	let same = leader == subgroupMax(select(0u, binKey, valid));

	if (same && leader != NO_BIN) {
		// Every binned lane in one bin: one lane for all.
		if (elected) {
			atomicMin(&bins[leader].firstIdx, firstIdx);
			atomicMax(&bins[leader].lastIdx, lastIdx);
			atomicMin(&bins[leader].minYSortable, minY);
			atomicMax(&bins[leader].maxYSortable, maxY);
		}
	} else if (valid) {
		atomicMin(&bins[binKey].firstIdx, idx);
		atomicMax(&bins[binKey].lastIdx, idx);
		atomicMin(&bins[binKey].minYSortable, ySortable);
		atomicMax(&bins[binKey].maxYSortable, ySortable);
	}
}
`;

/**
 * Pass 2: Find indices of min/max Y points.
 * Each thread re-checks if its Y value matches the bin's min/max.
 * Uses atomicMin for deterministic tie-breaking (smallest index wins).
 *
 * Only when decimating: the decision (control[4]), after the window scan.
 *
 * Group 0: inputLayout (x, y, series, [color dummy], config, bins)
 * Group 1: controlLayout (control: the decision)
 * Immediates: the x scale (ScaleParam)
 */
const FIND_MINMAX_SHADER = /* wgsl */ `
requires immediate_address_space;
${SHARED_TYPES}
${X_SCALE_IMMEDIATE}
${BIN_BINDINGS}
${BIN_KEY_OF}
@group(1) @binding(0) var<storage, read_write> control: array<atomic<u32>>;
${DECIDED}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(
	@builtin(global_invocation_id) gid: vec3<u32>,
	@builtin(local_invocation_index) local: u32
) {
	if (config.decimationMode == 2u) { return; }
	if (!decimating(local)) { return; }

	let idx = rowOf(gid);
	if (idx >= config.pointCount) { return; }

	let yb = yBits[idx];
	let binKey = binKeyOf(xBits[idx], yb, seriesBits[idx]);
	if (binKey == NO_BIN) { return; }

	let ySortable = sortableFromBits(yb);
	if (ySortable == atomicLoad(&bins[binKey].minYSortable)) {
		atomicMin(&bins[binKey].minYIdx, idx);
	}
	if (ySortable == atomicLoad(&bins[binKey].maxYSortable)) {
		atomicMin(&bins[binKey].maxYIdx, idx);
	}
}
`;

/**
 * The plan of one bin: its unique points by index, in index (= x) order, with
 * a point whose x and y bits equal the one kept before it dropped; how many
 * there are; and where in its series' block the first goes (written by the
 * scan). 24 bytes.
 */
const BIN_PLAN = /* wgsl */ `
struct BinPlan {
	idx: array<u32, 4>,
	count: u32,
	offset: u32,
};
`;

/**
 * Pass 3: Plan each bin's output.
 *
 * One thread a bin. Collects the bin's up to 4 unique indices (first, last,
 * minY, maxY) sorted by index, then drops a point whose x and y bits equal
 * the one kept before it. Every duplicate the line could hold is inside one
 * bin: the bin is a function of the x bits alone, so two points of a series
 * with equal x fall in the same one. So a bin can dedupe itself, and the
 * points it keeps can be written at their final place once the counts before
 * it are known (pass 4), with no pass over the whole series after.
 *
 * Empty bins plan nothing (count 0), and in passthrough no bin plans
 * anything, so every count is 0.
 *
 * A boundary bin of a windowed line (its rows sorted along x) keeps what a
 * windowed passthrough draws on that side, not its first, last and extremes:
 * the row nearest the view, and the one past it in the bin, which a curve's
 * tangent reads. The rows off the view are then joined as a passthrough joins
 * them, and the two modes draw the same pixels up to the plot's border. Which
 * end of the bin is nearest the view follows the x domain's direction: before
 * the view its last rows, after it its first. Unwindowed (a line in its own
 * order, which can loop back in x), every bin keeps its four.
 *
 * Group 0: planLayout (x, y, config, bins as plain u32s, plan)
 * Group 1: controlLayout (control: the decision)
 * Immediates: the x scale (ScaleParam), for its direction
 */
const PLAN_SHADER = /* wgsl */ `
requires immediate_address_space;
${BIN_PLAN}

${M4_CONFIG}
${X_SCALE_IMMEDIATE}

// The bins as the earlier passes left them, read without atomics.
struct M4BinValues {
	firstIdx: u32,
	lastIdx: u32,
	minYSortable: u32,
	maxYSortable: u32,
	minYIdx: u32,
	maxYIdx: u32,
};

@group(0) @binding(0) var<storage, read> xBits: array<u32>;
@group(0) @binding(1) var<storage, read> yBits: array<u32>;
@group(0) @binding(2) var<uniform> config: M4Config;
@group(0) @binding(3) var<storage, read> bins: array<M4BinValues>;
@group(0) @binding(4) var<storage, read_write> plan: array<BinPlan>;
@group(1) @binding(0) var<storage, read_write> control: array<atomic<u32>>;
${DECIDED}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(
	@builtin(global_invocation_id) gid: vec3<u32>,
	@builtin(local_invocation_index) local: u32
) {
	let decimates = decimating(local);
	let binKey = gid.x;
	if (binKey >= config.numSeries * config.numBins) { return; }

	let bin = bins[binKey];
	var indices: array<u32, 4>;
	var count = 0u;

	// The side of the view a boundary bin is on, in row order (windowed only).
	let binInSeries = binKey % config.numBins;
	let reversed = xScale.p2 < xScale.p1;
	let low = binInSeries == 0u;
	let high = binInSeries == config.numBins - 1u;
	let edge = config.windowed == 1u && (low || high);
	let beforeView = (low && !reversed) || (high && reversed);

	// Bins are filled in a windowed passthrough too: nothing to plan there.
	if (bin.firstIdx != 0xFFFFFFFFu && decimates && edge) {
		// The row nearest the view, and the next one into the bin when there is
		// one: a contiguous run of the series' rows, as the window has them.
		// Not deduped: the window draws these two as they are, a NaN or a
		// repeated point included, and this is to draw what it draws. In the
		// block's order (by bin), the nearest row is next to the view's bins:
		// last in bin 0, first in the last bin, whichever side each is on.
		let nearest = select(bin.firstIdx, bin.lastIdx, beforeView);
		let next = select(bin.firstIdx + 1u, bin.lastIdx - 1u, beforeView);
		if (bin.lastIdx == bin.firstIdx) {
			indices[0] = nearest;
			count = 1u;
		} else if (low) {
			indices[0] = next;
			indices[1] = nearest;
			count = 2u;
		} else {
			indices[0] = nearest;
			indices[1] = next;
			count = 2u;
		}
	} else if (bin.firstIdx != 0xFFFFFFFFu && decimates) {
		// Insertion of up to 4 candidates in index order, skipping repeats.
		let candidates = array<u32, 4>(bin.firstIdx, bin.lastIdx, bin.minYIdx, bin.maxYIdx);
		for (var c = 0u; c < 4u; c++) {
			let candidate = candidates[c];
			var isDuplicate = false;
			var insertPos = count;
			for (var k = 0u; k < count; k++) {
				if (indices[k] == candidate) { isDuplicate = true; }
				if (candidate < indices[k] && insertPos == count) { insertPos = k; }
			}
			if (isDuplicate) { continue; }
			for (var k = count; k > insertPos; k--) {
				indices[k] = indices[k - 1u];
			}
			indices[insertPos] = candidate;
			count++;
		}

		// Drop a point whose bits equal the last kept one's, on bits as
		// everywhere: a NaN is never emitted here (pass 1 skips them).
		var kept = 1u;
		for (var i = 1u; i < count; i++) {
			let prev = indices[kept - 1u];
			let cur = indices[i];
			if (xBits[cur] == xBits[prev] && yBits[cur] == yBits[prev]) { continue; }
			indices[kept] = cur;
			kept++;
		}
		count = kept;
	}

	plan[binKey].idx = indices;
	plan[binKey].count = count;
}
`;

/**
 * Pass 4: Each bin's offset in its series' block, an exclusive prefix sum of
 * the counts.
 *
 * One workgroup a series. Each of its threads sums a contiguous chunk of the
 * bins, the partial sums are scanned in workgroup memory, then each thread
 * writes its chunk's offsets. No thread returns early: every one reaches
 * every barrier, an idle one (past the last bin) contributing 0.
 *
 * Group 0: scanLayout (config, plan)
 */
const SCAN_SHADER = /* wgsl */ `
${BIN_PLAN}

${M4_CONFIG}

const SCAN_THREADS = ${WORKGROUP_SIZE}u;

@group(0) @binding(0) var<uniform> config: M4Config;
@group(0) @binding(1) var<storage, read_write> plan: array<BinPlan>;

var<workgroup> partial: array<u32, ${WORKGROUP_SIZE}>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(
	@builtin(workgroup_id) wid: vec3<u32>,
	@builtin(local_invocation_id) lid: vec3<u32>
) {
	let series = wid.x;
	let tid = lid.x;
	let numBins = config.numBins;
	let base = series * numBins;
	let chunk = (numBins + SCAN_THREADS - 1u) / SCAN_THREADS;
	let start = min(tid * chunk, numBins);
	let end = min(start + chunk, numBins);

	var sum = 0u;
	for (var b = start; b < end; b++) {
		sum += plan[base + b].count;
	}
	partial[tid] = sum;
	workgroupBarrier();

	// Inclusive scan of the partial sums (Hillis-Steele).
	for (var stride = 1u; stride < SCAN_THREADS; stride = stride << 1u) {
		var add = 0u;
		if (tid >= stride) { add = partial[tid - stride]; }
		workgroupBarrier();
		partial[tid] += add;
		workgroupBarrier();
	}

	// Exclusive: what the chunks before this one hold.
	var running = 0u;
	if (tid > 0u) { running = partial[tid - 1u]; }
	for (var b = start; b < end; b++) {
		plan[base + b].offset = running;
		running += plan[base + b].count;
	}
}
`;

/**
 * Pass 5: Emit each bin's points at their final place.
 *
 * One thread a bin. Writes its planned points at its series' block start plus
 * its offset, so a series' points are contiguous, in x order. Then NaN-pads
 * those of its OWN four slots (4·bin .. 4·bin+3 of the block) that lie at or
 * past the series' total: points land in [0, total), padding in [total,
 * 4·numBins), and no slot is written twice. The output is what emit then
 * compact wrote before, bit for bit.
 *
 * Always runs (no decision check). In passthrough mode every count is 0, so
 * this writes NaN everywhere: harmless, since passes 6a/6b overwrite it with
 * the raw rows.
 *
 * Group 0: emitInputLayout (x, y, color, config, plan)
 * Group 1: outputLayout (xOut, yOut, seriesOut, colorOut)
 */
const EMIT_SHADER = /* wgsl */ `
${BIN_PLAN}

${SHARED_TYPES}

// Series is not bound: it is derived from binKey / numBins. This keeps the
// stage at 8 storage buffers, the default limit.
@group(0) @binding(0) var<storage, read> xBits: array<u32>;
@group(0) @binding(1) var<storage, read> yBits: array<u32>;
@group(0) @binding(2) var<storage, read> colorBits: array<u32>;
@group(0) @binding(3) var<uniform> config: M4Config;
@group(0) @binding(4) var<storage, read> plan: array<BinPlan>;
@group(1) @binding(0) var<storage, read_write> xOut: array<u32>;
@group(1) @binding(1) var<storage, read_write> yOut: array<u32>;
@group(1) @binding(2) var<storage, read_write> seriesOut: array<u32>;
@group(1) @binding(3) var<storage, read_write> colorOut: array<u32>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
	let binKey = gid.x;
	let numBins = config.numBins;
	if (binKey >= config.numSeries * numBins) { return; }

	let series = binKey / numBins;
	let local = binKey - series * numBins;
	let blockStart = series * 4u * numBins;

	// Series value from the bin key (0-indexed, the ViewManager's convention).
	// The vertex shader breaks the line where it changes, so any distinct
	// values work.
	let seriesVal = bitcast<u32>(f32(series));

	// Points, copied as bits, so a value arrives exactly as it left.
	let p = plan[binKey];
	for (var i = 0u; i < p.count; i++) {
		let src = p.idx[i];
		let dst = blockStart + p.offset + i;
		xOut[dst] = xBits[src];
		yOut[dst] = yBits[src];
		seriesOut[dst] = seriesVal;
		colorOut[dst] = colorBits[src];
	}

	// Padding: this bin's own slots at or past the series' total.
	let last = plan[series * numBins + numBins - 1u];
	let total = last.offset + last.count;
	for (var k = 0u; k < 4u; k++) {
		let slot = 4u * local + k;
		if (slot < total) { continue; }
		let dst = blockStart + slot;
		xOut[dst] = NAN_BITS;
		yOut[dst] = NAN_BITS;
		seriesOut[dst] = NAN_BITS;
		colorOut[dst] = NAN_BITS;
	}
}
`;

/**
 * Each series' window in a windowed passthrough: the rows it copies and
 * draws, from `start`, `count` of them, at `offset` in the output. 16 bytes.
 */
const SERIES_WINDOW = /* wgsl */ `
struct SeriesWindow {
	start: u32,
	count: u32,
	offset: u32,
	_pad: u32,
};
`;

/**
 * Pass 3, windowed passthrough: each series' window. One workgroup a series.
 *
 * The rows are sorted along x in their series, so the rows to draw are one
 * run: from the last row before the view (its boundary bin's lastIdx) to the
 * first row after it (the other boundary bin's firstIdx). Where a side has no
 * row off the view, the view's own first or last row stands in. That covers a
 * segment crossing the view with both its points off it, too. Then one more
 * row each side, inside the series: a curve's tangent at the run's ends reads
 * the row before and the row after (PathShaderLib's pathPrev, pathAfter).
 * Count 0 unless both ends are there and in order: a series wholly on one
 * side of the view draws nothing.
 *
 * Which boundary bin is before the view is told by the rows' indices, not by
 * the bin number, so a reversed x domain needs nothing of its own.
 *
 * The inner bins are reduced in workgroup memory (min first, max last index);
 * no thread returns before a barrier.
 *
 * Group 0: windowLayout (config, bins as plain u32s, windows)
 */
const WINDOW_SHADER = /* wgsl */ `
${M4_CONFIG}
${SERIES_WINDOW}

struct M4BinValues {
	firstIdx: u32,
	lastIdx: u32,
	minYSortable: u32,
	maxYSortable: u32,
	minYIdx: u32,
	maxYIdx: u32,
};

const EMPTY = 0xFFFFFFFFu;
const THREADS = ${WORKGROUP_SIZE}u;

@group(0) @binding(0) var<uniform> config: M4Config;
@group(0) @binding(1) var<storage, read> bins: array<M4BinValues>;
@group(0) @binding(2) var<storage, read_write> windows: array<SeriesWindow>;

var<workgroup> innerFirst: array<u32, ${WORKGROUP_SIZE}>;
var<workgroup> innerLast: array<u32, ${WORKGROUP_SIZE}>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(
	@builtin(workgroup_id) wid: vec3<u32>,
	@builtin(local_invocation_id) lid: vec3<u32>
) {
	if (!windowing()) { return; }

	let series = wid.x;
	let tid = lid.x;
	let numBins = config.numBins;
	let base = series * numBins;

	// The inner bins, 1..numBins-2, a chunk a thread.
	let inner = numBins - 2u;
	let chunk = (inner + THREADS - 1u) / THREADS;
	let chunkStart = 1u + min(tid * chunk, inner);
	let chunkEnd = min(chunkStart + chunk, 1u + inner);
	var first = EMPTY;
	var last = 0u;
	for (var b = chunkStart; b < chunkEnd; b++) {
		let bin = bins[base + b];
		if (bin.firstIdx != EMPTY) {
			first = min(first, bin.firstIdx);
			last = max(last, bin.lastIdx);
		}
	}
	innerFirst[tid] = first;
	innerLast[tid] = last;
	workgroupBarrier();
	for (var stride = THREADS / 2u; stride > 0u; stride = stride >> 1u) {
		if (tid < stride) {
			innerFirst[tid] = min(innerFirst[tid], innerFirst[tid + stride]);
			innerLast[tid] = max(innerLast[tid], innerLast[tid + stride]);
		}
		workgroupBarrier();
	}
	if (tid != 0u) { return; }

	let inFirst = innerFirst[0];
	let inLast = innerLast[0];
	let hasIn = inFirst != EMPTY;
	let a = bins[base];
	let z = bins[base + numBins - 1u];
	let hasA = a.firstIdx != EMPTY;
	let hasZ = z.firstIdx != EMPTY;

	// The boundary bin whose rows come first is the one before the view.
	var swap = false;
	if (hasA && hasZ) {
		swap = a.firstIdx > z.firstIdx;
	} else if (hasA && hasIn) {
		swap = a.firstIdx > inFirst;
	} else if (hasZ && hasIn) {
		swap = z.firstIdx < inFirst;
	}
	var before = a;
	var after = z;
	if (swap) {
		before = z;
		after = a;
	}
	let hasBefore = select(hasA, hasZ, swap);
	let hasAfter = select(hasZ, hasA, swap);

	// The row before the view, else the view's first; the row after, else its last.
	let rawStart = select(inFirst, before.lastIdx, hasBefore);
	let hasEnd = hasAfter || hasIn;
	let rawEnd = select(inLast, after.firstIdx, hasAfter);

	var count = 0u;
	var start = 0u;
	if (rawStart != EMPTY && hasEnd && rawStart <= rawEnd) {
		// The series' own first and last binned rows bound the padding.
		var seriesFirst = inFirst;
		var seriesLast = select(0u, inLast, hasIn);
		if (hasA) {
			seriesFirst = min(seriesFirst, a.firstIdx);
			seriesLast = max(seriesLast, a.lastIdx);
		}
		if (hasZ) {
			seriesFirst = min(seriesFirst, z.firstIdx);
			seriesLast = max(seriesLast, z.lastIdx);
		}
		start = select(rawStart, rawStart - 1u, rawStart > seriesFirst);
		let end = select(rawEnd, rawEnd + 1u, rawEnd < seriesLast);
		count = end - start + 1u;
	}
	windows[series].start = start;
	windows[series].count = count;
}
`;

/**
 * Pass 4, windowed: each window's offset in the output, an exclusive prefix
 * sum of the counts over the series, and their total as the draw's instance
 * count. In auto, the decision too (M4_CONFIG): decimate when a series'
 * window holds more than four rows a bin, its instance count then the
 * output's. One workgroup, chunked as SCAN_SHADER.
 *
 * Group 0: windowScanLayout (config, windows, control)
 */
const WINDOW_SCAN_SHADER = /* wgsl */ `
${M4_CONFIG}
${SERIES_WINDOW}

const THREADS = ${WORKGROUP_SIZE}u;

@group(0) @binding(0) var<uniform> config: M4Config;
@group(0) @binding(1) var<storage, read_write> windows: array<SeriesWindow>;
@group(0) @binding(2) var<storage, read_write> control: array<atomic<u32>>;

var<workgroup> partial: array<u32, ${WORKGROUP_SIZE}>;
var<workgroup> partialMax: array<u32, ${WORKGROUP_SIZE}>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(local_invocation_id) lid: vec3<u32>) {
	if (!windowing()) { return; }

	let tid = lid.x;
	let n = config.numSeries;
	let chunk = (n + THREADS - 1u) / THREADS;
	let chunkStart = min(tid * chunk, n);
	let chunkEnd = min(chunkStart + chunk, n);

	var sum = 0u;
	var most = 0u;
	for (var s = chunkStart; s < chunkEnd; s++) {
		sum += windows[s].count;
		most = max(most, windows[s].count);
	}
	partial[tid] = sum;
	partialMax[tid] = most;
	workgroupBarrier();

	// The most rows a series' window holds (a reduction; no thread returns).
	for (var stride = THREADS / 2u; stride > 0u; stride = stride >> 1u) {
		if (tid < stride) { partialMax[tid] = max(partialMax[tid], partialMax[tid + stride]); }
		workgroupBarrier();
	}

	for (var stride = 1u; stride < THREADS; stride = stride << 1u) {
		var add = 0u;
		if (tid >= stride) { add = partial[tid - stride]; }
		workgroupBarrier();
		partial[tid] += add;
		workgroupBarrier();
	}

	var running = 0u;
	if (tid > 0u) { running = partial[tid - 1u]; }
	for (var s = chunkStart; s < chunkEnd; s++) {
		windows[s].offset = running;
		running += windows[s].count;
	}
	if (tid == 0u) {
		let total = partial[THREADS - 1u];
		if (config.decimationMode == 0u) {
			let shouldDec = partialMax[0] > 4u * config.numBins;
			atomicStore(&control[4], select(0u, 1u, shouldDec));
			atomicStore(&control[1], select(total, outputSize(), shouldDec));
		} else {
			atomicStore(&control[1], total);
		}
	}
}
`;

/**
 * Where output row `idx` of a windowed passthrough is copied from: the series
 * whose window holds it, found by binary search over the offsets (the first
 * series whose offset + count is past idx, so an empty series, sharing its
 * neighbour's offset, is passed over), and the row that far into its window.
 * NO_ROW past the windows' total: that row is NaN.
 */
const WINDOW_SOURCE = /* wgsl */ `
${ROW_OF}
const NO_ROW = 0xFFFFFFFFu;

fn windowSource(idx: u32) -> u32 {
	let n = config.numSeries;
	let last = windows[n - 1u];
	if (idx >= last.offset + last.count) { return NO_ROW; }
	var lo = 0u;
	var hi = n - 1u;
	while (lo < hi) {
		let mid = (lo + hi) / 2u;
		let w = windows[mid];
		if (w.offset + w.count <= idx) {
			lo = mid + 1u;
		} else {
			hi = mid;
		}
	}
	let w = windows[lo];
	return w.start + (idx - w.offset);
}
`;

/**
 * Pass 6a: Passthrough copy — raw x,y → output.
 *
 * Unwindowed: every row as it is, and thread 0 sets the instance count to
 * the row count. Windowed: output row i is the row windowSource(i) names,
 * NaN past the windows' total up to the row count (what a reader of the
 * output's CPU-side count sees), and the instance count is the total, set by
 * pass 4. Split from series/color copy to stay within 8 storage buffer limit.
 *
 * Early-exits entirely when decimating (control[4]).
 *
 * Group 0: passthroughInputLayout (data0, data1, config, control, windows)
 * Group 1: halfOutputLayout (out0, out1)
 */
const PASSTHROUGH_XY_SHADER = /* wgsl */ `
${M4_CONFIG}
${SERIES_WINDOW}
${NAN_WGSL}

// Copied as bits, so a null's NaN arrives exactly as it left.
@group(0) @binding(0) var<storage, read> xIn: array<u32>;
@group(0) @binding(1) var<storage, read> yIn: array<u32>;
@group(0) @binding(2) var<uniform> config: M4Config;
@group(0) @binding(3) var<storage, read_write> control: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read> windows: array<SeriesWindow>;
@group(1) @binding(0) var<storage, read_write> xOut: array<u32>;
@group(1) @binding(1) var<storage, read_write> yOut: array<u32>;

${WINDOW_SOURCE}
${DECIDED}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(
	@builtin(global_invocation_id) gid: vec3<u32>,
	@builtin(local_invocation_index) local: u32
) {
	if (config.decimationMode == 1u) { return; }
	if (decimating(local)) { return; }

	let idx = rowOf(gid);
	if (!windowing() && idx == 0u) {
		atomicStore(&control[1], config.pointCount);
	}
	if (idx >= config.pointCount) { return; }

	var src = idx;
	if (windowing()) {
		src = windowSource(idx);
		if (src == NO_ROW) {
			xOut[idx] = NAN_BITS;
			yOut[idx] = NAN_BITS;
			return;
		}
	}
	xOut[idx] = xIn[src];
	yOut[idx] = yIn[src];
}
`;

/**
 * Pass 6b: Passthrough copy — raw series,color → output.
 *
 * Companion to pass 6a: the same rows, or NaN past the windows' total.
 *
 * Early-exits entirely when decimating (control[4]).
 *
 * Group 0: passthroughInputLayout (data0, data1, config, control, windows)
 * Group 1: halfOutputLayout (out0, out1)
 */
const PASSTHROUGH_SC_SHADER = /* wgsl */ `
${M4_CONFIG}
${SERIES_WINDOW}
${NAN_WGSL}

// Copied as bits, like pass 6a.
@group(0) @binding(0) var<storage, read> seriesIn: array<u32>;
@group(0) @binding(1) var<storage, read> colorIn: array<u32>;
@group(0) @binding(2) var<uniform> config: M4Config;
@group(0) @binding(3) var<storage, read_write> control: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read> windows: array<SeriesWindow>;
@group(1) @binding(0) var<storage, read_write> seriesOut: array<u32>;
@group(1) @binding(1) var<storage, read_write> colorOut: array<u32>;

${WINDOW_SOURCE}
${DECIDED}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(
	@builtin(global_invocation_id) gid: vec3<u32>,
	@builtin(local_invocation_index) local: u32
) {
	if (config.decimationMode == 1u) { return; }
	if (decimating(local)) { return; }

	let idx = rowOf(gid);
	if (idx >= config.pointCount) { return; }

	var src = idx;
	if (windowing()) {
		src = windowSource(idx);
		if (src == NO_ROW) {
			seriesOut[idx] = NAN_BITS;
			colorOut[idx] = NAN_BITS;
			return;
		}
	}
	seriesOut[idx] = seriesIn[src];
	colorOut[idx] = colorIn[src];
}
`;

export {
	WORKGROUP_SIZE,
	X_SCALE_IMMEDIATE_SIZE,
	INIT_BINS_SHADER,
	BIN_POINTS_SHADER,
	BIN_POINTS_SUBGROUP_SHADER,
	FIND_MINMAX_SHADER,
	WINDOW_SHADER,
	WINDOW_SCAN_SHADER,
	PLAN_SHADER,
	SCAN_SHADER,
	EMIT_SHADER,
	PASSTHROUGH_XY_SHADER,
	PASSTHROUGH_SC_SHADER
};
