/**
 * M4 Decimation Compute Shader
 *
 * GPU compute shader that implements the M4 algorithm for line decimation.
 * For each pixel bin, keeps 4 representative points (First, Last, Min-Y, Max-Y)
 * to preserve visual fidelity while dramatically reducing vertex count.
 *
 * Uses 8 compute dispatches:
 *   Pass 0 (initBins): Read JS decision + init bin atomics
 *   Pass 1 (binPoints): Bin each point (if decimating); subgroup-reduced
 *     atomics where the device has `subgroups`
 *   Pass 2 (findMinMaxIndices): Find indices of min/max Y points per bin
 *   Pass 3 (plan): Each bin's unique points, deduplicated, and their count
 *   Pass 4 (scan): Each bin's offset in its series (prefix sum of the counts)
 *   Pass 5 (emit): Write each bin's points at their final place, NaN after
 *   Pass 6a (passthroughXY): Copy raw x,y → output + set indirect count
 *   Pass 6b (passthroughSC): Copy raw series,color → output
 *
 * JS owns the decimate/passthrough decision via DensityHost. The decision
 * is written to config.decimationMode (1=decimate, 2=passthrough) and read by INIT_BINS.
 * drawIndirect lets the GPU control its own instance count.
 *
 * Passthrough is split into two sub-dispatches (XY + series/color) to stay
 * within the 8 storage buffer per-stage limit.
 *
 * Bind group layout:
 *   Group 0: Input data + config + bins
 *   Group 1: Control buffer (OR output arrays)
 *
 * The x scale's params reach passes 1 and 2 as immediates, pushed before each
 * dispatch, rather than as an index into the global scale table.
 *
 * Every pass reads and writes the data through u32 views. NaN (a null, or an
 * empty bin) is found by its bit pattern and moved as bits, never compared as
 * a float: Metal compilers may fold `x != x` to false (see NanShaderLib), and
 * where they do, a NaN point is taken for a real one.
 */

import { NAN_WGSL } from '../NanShaderLib';

const WORKGROUP_SIZE = 256;

/**
 * Shared type definitions used across all kernels.
 */
const SHARED_TYPES = /* wgsl */ `
struct M4Config {
	pointCount: u32,
	numBins: u32,
	numSeries: u32,
	_reserved: u32,
	_reserved0: u32,
	_reserved1: u32,
	_reserved2: u32,
	decimationMode: u32,
};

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
 * Pass 0: Read JS decision + initialize bins.
 *
 * Thread 0 reads the JS-driven decimate/passthrough decision from config.decimationMode,
 * writes the decision flag to control[4], and sets instance count.
 * All threads unconditionally init bins.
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

	// Thread 0: read JS decision, set instance count
	if (binKey == 0u) {
		let outputSize = config.numBins * config.numSeries * 4u;
		// JS sets _pad: 1 = decimate, 2 = passthrough
		let shouldDec = config.decimationMode == 1u;
		atomicStore(&control[4], select(0u, 1u, shouldDec));
		atomicStore(&control[1], select(0u, outputSize, shouldDec));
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
 * Only when decimating, read from the config: a uniform, so the return is
 * uniform control flow, and no atomic read of one word by every row.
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
	if (config.decimationMode != 1u) { return; }

	let idx = gid.x;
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
	if (config.decimationMode != 1u) { return; }

	let idx = gid.x;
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
 * Only when decimating, read from the config as pass 1 does.
 *
 * Group 0: inputLayout (x, y, series, [color dummy], config, bins)
 * Group 1: controlLayout (bound, unread)
 * Immediates: the x scale (ScaleParam)
 */
const FIND_MINMAX_SHADER = /* wgsl */ `
requires immediate_address_space;
${SHARED_TYPES}
${X_SCALE_IMMEDIATE}
${BIN_BINDINGS}
${BIN_KEY_OF}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
	if (config.decimationMode != 1u) { return; }

	let idx = gid.x;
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
 * Empty bins plan nothing (count 0). In passthrough mode every bin is empty
 * (pass 1 skips binning), so every count is 0.
 *
 * Group 0: planLayout (x, y, config, bins as plain u32s, plan)
 */
const PLAN_SHADER = /* wgsl */ `
${BIN_PLAN}

struct M4Config {
	pointCount: u32,
	numBins: u32,
	numSeries: u32,
	_reserved: u32,
	_reserved0: u32,
	_reserved1: u32,
	_reserved2: u32,
	decimationMode: u32,
};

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

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
	let binKey = gid.x;
	if (binKey >= config.numSeries * config.numBins) { return; }

	let bin = bins[binKey];
	var indices: array<u32, 4>;
	var count = 0u;

	if (bin.firstIdx != 0xFFFFFFFFu) {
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

struct M4Config {
	pointCount: u32,
	numBins: u32,
	numSeries: u32,
	_reserved: u32,
	_reserved0: u32,
	_reserved1: u32,
	_reserved2: u32,
	decimationMode: u32,
};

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
 * Pass 6a: Passthrough copy — raw x,y → output + set indirect count.
 *
 * When density is below the decimation threshold, copies raw x/y data
 * directly to the output buffers. Thread 0 sets instanceCount.
 * Split from series/color copy to stay within 8 storage buffer limit.
 *
 * Early-exits entirely in decimate mode.
 *
 * Group 0: passthroughInputLayout (data0, data1, config, control)
 * Group 1: halfOutputLayout (out0, out1)
 */
const PASSTHROUGH_XY_SHADER = /* wgsl */ `
struct M4Config {
	pointCount: u32,
	numBins: u32,
	numSeries: u32,
	_reserved: u32,
	_reserved0: u32,
	_reserved1: u32,
	_reserved2: u32,
	decimationMode: u32,
};

// Copied as bits, so a null's NaN arrives exactly as it left.
@group(0) @binding(0) var<storage, read> xIn: array<u32>;
@group(0) @binding(1) var<storage, read> yIn: array<u32>;
@group(0) @binding(2) var<uniform> config: M4Config;
@group(0) @binding(3) var<storage, read_write> control: array<atomic<u32>>;
@group(1) @binding(0) var<storage, read_write> xOut: array<u32>;
@group(1) @binding(1) var<storage, read_write> yOut: array<u32>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
	// Only run in passthrough mode
	if (atomicLoad(&control[4]) == 1u) { return; }

	let idx = gid.x;

	// Thread 0 sets instance count to raw point count
	if (idx == 0u) {
		atomicStore(&control[1], config.pointCount);
	}

	if (idx >= config.pointCount) { return; }

	xOut[idx] = xIn[idx];
	yOut[idx] = yIn[idx];
}
`;

/**
 * Pass 6b: Passthrough copy — raw series,color → output.
 *
 * Companion to pass 6a. Copies series/color channels.
 * Split to stay within 8 storage buffer limit.
 *
 * Early-exits entirely in decimate mode.
 *
 * Group 0: passthroughInputLayout (data0, data1, config, control)
 * Group 1: halfOutputLayout (out0, out1)
 */
const PASSTHROUGH_SC_SHADER = /* wgsl */ `
struct M4Config {
	pointCount: u32,
	numBins: u32,
	numSeries: u32,
	_reserved: u32,
	_reserved0: u32,
	_reserved1: u32,
	_reserved2: u32,
	decimationMode: u32,
};

// Copied as bits, like pass 6a.
@group(0) @binding(0) var<storage, read> seriesIn: array<u32>;
@group(0) @binding(1) var<storage, read> colorIn: array<u32>;
@group(0) @binding(2) var<uniform> config: M4Config;
@group(0) @binding(3) var<storage, read_write> control: array<atomic<u32>>;
@group(1) @binding(0) var<storage, read_write> seriesOut: array<u32>;
@group(1) @binding(1) var<storage, read_write> colorOut: array<u32>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
	// Only run in passthrough mode
	if (atomicLoad(&control[4]) == 1u) { return; }

	let idx = gid.x;
	if (idx >= config.pointCount) { return; }

	seriesOut[idx] = seriesIn[idx];
	colorOut[idx] = colorIn[idx];
}
`;

export {
	WORKGROUP_SIZE,
	X_SCALE_IMMEDIATE_SIZE,
	INIT_BINS_SHADER,
	BIN_POINTS_SHADER,
	BIN_POINTS_SUBGROUP_SHADER,
	FIND_MINMAX_SHADER,
	PLAN_SHADER,
	SCAN_SHADER,
	EMIT_SHADER,
	PASSTHROUGH_XY_SHADER,
	PASSTHROUGH_SC_SHADER
};
