import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as M4 from './M4Shader';

/**
 * The M4 output stage as JS models of its kernels: the old emit then compact
 * against plan, scan and emit at final places (M4Shader.ts). Each model
 * follows its kernel step by step, the scan with the kernel's chunking over
 * 256 threads, so the claims are about the algorithm the kernels run: that
 * the new stage writes what the old one did, bit for bit, and that its emit
 * writes every slot exactly once. Whether Chrome compiles and runs the
 * kernels as written is the capture net's to show (/test/m4-decimation).
 */

const NAN = 0x7fc00000;
const EMPTY = 0xffffffff;
const SCAN_THREADS = 256;

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
const bitsOf = (v: number) => ((f32[0] = v), u32[0]);
const valueOf = (bits: number) => ((u32[0] = bits), f32[0]);
const isNanBits = (b: number) => (b & 0x7f800000) === 0x7f800000 && (b & 0x007fffff) !== 0;
const sortable = (b: number) => (b & 0x80000000 ? ~b >>> 0 : (b ^ 0x80000000) >>> 0);

interface Input {
	x: Uint32Array;
	y: Uint32Array;
	series: Uint32Array;
	color: Uint32Array;
	numBins: number;
	numSeries: number;
	/** The x scale's domain. */
	domain: [number, number];
}

interface Bin {
	firstIdx: number;
	lastIdx: number;
	minY: number;
	maxY: number;
	minYIdx: number;
	maxYIdx: number;
}

/** A row's bin key (binKeyOf), -1 for a row that is not binned; in f32. */
function keyOf({ x, y, series, numBins, numSeries, domain }: Input, idx: number): number {
	if (isNanBits(x[idx]) || isNanBits(y[idx]) || isNanBits(series[idx])) return -1;
	const s = valueOf(series[idx]);
	if (s < 0 || s >= numSeries) return -1;
	const t = Math.fround(
		Math.fround(valueOf(x[idx]) - domain[0]) / Math.fround(domain[1] - domain[0])
	);
	const inner = numBins - 2;
	const bin = t < 0 ? 0 : t > 1 ? numBins - 1 : 1 + Math.min(Math.floor(t * inner), inner - 1);
	return Math.trunc(s) * numBins + bin;
}

const emptyBins = (n: number): Bin[] =>
	Array.from({ length: n }, () => ({
		firstIdx: EMPTY,
		lastIdx: 0,
		minY: EMPTY,
		maxY: 0,
		minYIdx: EMPTY,
		maxYIdx: EMPTY
	}));

/** Passes 0–2: init, bin, find min/max, as the kernels do, in f32. */
function binPoints(input: Input): Bin[] {
	const { x, y, numBins, numSeries } = input;
	const bins = emptyBins(numBins * numSeries);
	for (let i = 0; i < x.length; i++) {
		const k = keyOf(input, i);
		if (k < 0) continue;
		const b = bins[k];
		b.firstIdx = Math.min(b.firstIdx, i);
		b.lastIdx = Math.max(b.lastIdx, i);
		b.minY = Math.min(b.minY, sortable(y[i]));
		b.maxY = Math.max(b.maxY, sortable(y[i]));
	}
	for (let i = 0; i < x.length; i++) {
		const k = keyOf(input, i);
		if (k < 0) continue;
		const b = bins[k];
		if (sortable(y[i]) === b.minY) b.minYIdx = Math.min(b.minYIdx, i);
		if (sortable(y[i]) === b.maxY) b.maxYIdx = Math.min(b.maxYIdx, i);
	}
	return bins;
}

/** A bin's unique candidates in index order: the insertion both emits share. */
function uniqueSorted(b: Bin): number[] {
	const out: number[] = [];
	for (const c of [b.firstIdx, b.lastIdx, b.minYIdx, b.maxYIdx]) {
		if (out.includes(c)) continue;
		let at = out.length;
		for (let k = 0; k < out.length; k++) {
			if (c < out[k]) {
				at = k;
				break;
			}
		}
		out.splice(at, 0, c);
	}
	return out;
}

interface Output {
	x: Uint32Array;
	y: Uint32Array;
	series: Uint32Array;
	color: Uint32Array;
}

const newOutput = (n: number): Output => ({
	x: new Uint32Array(n).fill(0xdeadbeef),
	y: new Uint32Array(n).fill(0xdeadbeef),
	series: new Uint32Array(n).fill(0xdeadbeef),
	color: new Uint32Array(n).fill(0xdeadbeef)
});

/** Before: emit (four slots a bin, padded with its last point), then compact. */
function emitThenCompact(input: Input, bins: Bin[]): Output {
	const { numBins, numSeries } = input;
	const out = newOutput(4 * numBins * numSeries);
	bins.forEach((b, key) => {
		const base = key * 4;
		if (b.firstIdx === EMPTY) {
			for (let i = 0; i < 4; i++) {
				out.x[base + i] = out.y[base + i] = out.series[base + i] = out.color[base + i] = NAN;
			}
			return;
		}
		const idx = uniqueSorted(b);
		const seriesVal = bitsOf(Math.floor(key / numBins));
		for (let i = 0; i < 4; i++) {
			const src = idx[Math.min(i, idx.length - 1)];
			out.x[base + i] = input.x[src];
			out.y[base + i] = input.y[src];
			out.series[base + i] = seriesVal;
			out.color[base + i] = input.color[src];
		}
	});
	for (let s = 0; s < numSeries; s++) {
		const start = s * 4 * numBins;
		const end = start + 4 * numBins;
		let w = start;
		let lastX = NAN;
		let lastY = NAN;
		for (let i = start; i < end; i++) {
			const x = out.x[i];
			if (isNanBits(x)) continue;
			const y = out.y[i];
			if (x === lastX && y === lastY) continue;
			out.x[w] = x;
			out.y[w] = y;
			out.series[w] = out.series[i];
			out.color[w] = out.color[i];
			lastX = x;
			lastY = y;
			w++;
		}
		for (let i = w; i < end; i++) {
			out.x[i] = out.y[i] = out.series[i] = out.color[i] = NAN;
		}
	}
	return out;
}

interface Plan {
	idx: number[];
	count: number;
	offset: number;
}

/**
 * After: plan, scan (chunked as the kernel), emit at final places.
 * `windowed`: a line sorted along x, whose boundary bins keep what a windowed
 * passthrough draws there (PLAN_SHADER): the row nearest the view and the
 * next one, the nearest beside the view's bins in the block's order.
 */
function planScanEmit(
	input: Input,
	bins: Bin[],
	windowed = false
): { out: Output; writes: Uint8Array } {
	const { numBins, numSeries } = input;
	const reversed = input.domain[1] < input.domain[0];
	// Plan: unique candidates, then drop a point equal in bits to the last kept.
	const plan: Plan[] = bins.map((b, key) => {
		if (b.firstIdx === EMPTY) return { idx: [], count: 0, offset: 0 };
		const local = key % numBins;
		const low = local === 0;
		const high = local === numBins - 1;
		if (windowed && (low || high)) {
			const before = (low && !reversed) || (high && reversed);
			const nearest = before ? b.lastIdx : b.firstIdx;
			const next = before ? b.lastIdx - 1 : b.firstIdx + 1;
			const idx = b.lastIdx === b.firstIdx ? [nearest] : low ? [next, nearest] : [nearest, next];
			return { idx, count: idx.length, offset: 0 };
		}
		const idx = uniqueSorted(b);
		const kept = [idx[0]];
		for (let i = 1; i < idx.length; i++) {
			const prev = kept[kept.length - 1];
			if (input.x[idx[i]] === input.x[prev] && input.y[idx[i]] === input.y[prev]) continue;
			kept.push(idx[i]);
		}
		return { idx: kept, count: kept.length, offset: 0 };
	});
	// Scan: a workgroup a series, a chunk a thread, the partials scanned.
	for (let s = 0; s < numSeries; s++) {
		const base = s * numBins;
		const chunk = Math.ceil(numBins / SCAN_THREADS);
		const partial = new Array<number>(SCAN_THREADS);
		const range = (tid: number) => {
			const start = Math.min(tid * chunk, numBins);
			return [start, Math.min(start + chunk, numBins)];
		};
		for (let tid = 0; tid < SCAN_THREADS; tid++) {
			const [start, end] = range(tid);
			let sum = 0;
			for (let b = start; b < end; b++) sum += plan[base + b].count;
			partial[tid] = sum;
		}
		for (let stride = 1; stride < SCAN_THREADS; stride <<= 1) {
			const add = partial.map((_, tid) => (tid >= stride ? partial[tid - stride] : 0));
			for (let tid = 0; tid < SCAN_THREADS; tid++) partial[tid] += add[tid];
		}
		for (let tid = 0; tid < SCAN_THREADS; tid++) {
			const [start, end] = range(tid);
			let running = tid > 0 ? partial[tid - 1] : 0;
			for (let b = start; b < end; b++) {
				plan[base + b].offset = running;
				running += plan[base + b].count;
			}
		}
	}
	// Emit: points at block start + offset; NaN in the bin's own slots past the total.
	const out = newOutput(4 * numBins * numSeries);
	const writes = new Uint8Array(out.x.length);
	plan.forEach((p, key) => {
		const series = Math.floor(key / numBins);
		const local = key - series * numBins;
		const blockStart = series * 4 * numBins;
		const seriesVal = bitsOf(series);
		for (let i = 0; i < p.count; i++) {
			const src = p.idx[i];
			const dst = blockStart + p.offset + i;
			out.x[dst] = input.x[src];
			out.y[dst] = input.y[src];
			out.series[dst] = seriesVal;
			out.color[dst] = input.color[src];
			writes[dst]++;
		}
		const last = plan[series * numBins + numBins - 1];
		const total = last.offset + last.count;
		for (let k = 0; k < 4; k++) {
			const slot = 4 * local + k;
			if (slot < total) continue;
			const dst = blockStart + slot;
			out.x[dst] = out.y[dst] = out.series[dst] = out.color[dst] = NAN;
			writes[dst]++;
		}
	});
	return { out, writes };
}

/** A small deterministic PRNG (mulberry32), so a failure reproduces. */
function rng(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Random rows with what the output stage must handle: x and y from small sets
 * (repeated points, ties for min and max), rows off either end of the domain
 * (the boundary bins), NaN x and y, a null series, and series left empty.
 */
function randomInput(seed: number, rows: number, numBins: number, numSeries: number): Input {
	const r = rng(seed);
	const x = new Uint32Array(rows);
	const y = new Uint32Array(rows);
	const series = new Uint32Array(rows);
	const color = new Uint32Array(rows);
	const xs = Array.from({ length: 1 + Math.floor(r() * 3 * numBins) }, () => r() * 1.4 - 0.2);
	const ys = Array.from({ length: 1 + Math.floor(r() * 12) }, () => r() * 2 - 1);
	// Some series get no rows.
	const used = Array.from({ length: numSeries }, (_, s) => s === 0 || r() < 0.7);
	for (let i = 0; i < rows; i++) {
		x[i] = r() < 0.03 ? NAN : bitsOf(xs[Math.floor(r() * xs.length)]);
		y[i] = r() < 0.03 ? NAN : bitsOf(ys[Math.floor(r() * ys.length)]);
		let s = Math.floor(r() * numSeries);
		if (!used[s]) s = 0;
		series[i] = r() < 0.02 ? bitsOf(-1) : bitsOf(s);
		color[i] = bitsOf(r());
	}
	return { x, y, series, color, numBins, numSeries, domain: [0, 1] };
}

/** Every bin holds four distinct points: the series' block has no padding. */
function fullInput(numBins: number): Input {
	const inner = numBins - 2;
	const xs: number[] = [];
	const ys: number[] = [];
	for (let b = 0; b < numBins; b++) {
		// Bin 0 and the last take points off the domain's ends.
		const lo = b === 0 ? -1 : b === numBins - 1 ? 1.5 : (b - 1 + 0.1) / inner;
		const step = b === 0 || b === numBins - 1 ? 0.1 : 0.2 / inner;
		// first (y mid), min, max, last (another mid): four unique points.
		[0.5, 0, 1, 0.25].forEach((yv, i) => {
			xs.push(lo + i * step);
			ys.push(yv + b);
		});
	}
	const n = xs.length;
	return {
		x: Uint32Array.from(xs, bitsOf),
		y: Uint32Array.from(ys, bitsOf),
		series: new Uint32Array(n).fill(bitsOf(0)),
		color: Uint32Array.from({ length: n }, (_, i) => bitsOf(i)),
		numBins,
		numSeries: 1,
		domain: [0, 1]
	};
}

function check(input: Input) {
	const bins = binPoints(input);
	const before = emitThenCompact(input, bins);
	const { out: after, writes } = planScanEmit(input, bins);
	expect(Array.from(writes).every((w) => w === 1)).toBe(true);
	expect(after.x).toEqual(before.x);
	expect(after.y).toEqual(before.y);
	expect(after.series).toEqual(before.series);
	expect(after.color).toEqual(before.color);
	return before;
}

describe('M4 output stage: plan, scan and emit write what emit then compact did', () => {
	// Internal bin counts (the boundary bins included): the smallest, one past
	// the scan's 256 threads (chunks of two, half the threads idle), and a
	// chart's width.
	for (const numBins of [3, 257, 802]) {
		it(`on random rows, ${numBins} bins`, () => {
			for (let seed = 1; seed <= 20; seed++) {
				const rows = 1 + Math.floor(rng(seed * 7919)() * 6 * numBins);
				check(randomInput(seed, rows, numBins, 3));
			}
		});

		it(`with a series whose every bin is full (no padding), ${numBins} bins`, () => {
			const out = check(fullInput(numBins));
			expect(out.x.some(isNanBits)).toBe(false);
		});
	}

	it('with no rows to bin: every slot NaN, as in passthrough', () => {
		const input = randomInput(5, 100, 257, 3);
		input.x.fill(NAN);
		const out = check(input);
		expect(Array.from(out.x).every(isNanBits)).toBe(true);
	});

	it('drops a point repeated in a bin: one point, the bin’s every candidate', () => {
		// Three rows at one x and y: first, last, min and max all equal in bits.
		const input: Input = {
			x: Uint32Array.from([0.5, 0.5, 0.5], bitsOf),
			y: Uint32Array.from([1, 1, 1], bitsOf),
			series: new Uint32Array(3).fill(bitsOf(0)),
			color: Uint32Array.from([1, 2, 3], bitsOf),
			numBins: 5,
			numSeries: 1,
			domain: [0, 1]
		};
		const out = check(input);
		expect(Array.from(out.x.slice(0, 2), isNanBits)).toEqual([false, true]);
		// The first row's colour: kept is the lowest index.
		expect(valueOf(out.color[0])).toBe(1);
	});
});

// ----- The WGSL, where naga is installed -----

const naga = spawnSync('naga', ['--version'], { encoding: 'utf8' });
const hasNaga = naga.status === 0;

describe.skipIf(!hasNaga)('the M4 kernels’ WGSL (naga)', () => {
	const dir = hasNaga ? mkdtempSync(join(tmpdir(), 'fjader-m4-')) : '';
	/**
	 * naga's run on `wgsl`. Without `requires immediate_address_space`: naga
	 * (30) validates `var<immediate>` but does not know the directive, which
	 * Chrome requires.
	 */
	const run = (name: string, wgsl: string) => {
		const file = join(dir, `${name}.wgsl`);
		writeFileSync(file, wgsl.replace(/^requires immediate_address_space;$/m, ''));
		return spawnSync('naga', [file], { encoding: 'utf8' });
	};

	it.each([
		['init', M4.INIT_BINS_SHADER],
		['bin', M4.BIN_POINTS_SHADER],
		['minmax', M4.FIND_MINMAX_SHADER],
		['window', M4.WINDOW_SHADER],
		['window-scan', M4.WINDOW_SCAN_SHADER],
		['plan', M4.PLAN_SHADER],
		['scan', M4.SCAN_SHADER],
		['emit', M4.EMIT_SHADER],
		['pass-xy', M4.PASSTHROUGH_XY_SHADER],
		['pass-sc', M4.PASSTHROUGH_SC_SHADER]
	])('%s validates', (name, wgsl) => {
		const r = run(name, wgsl);
		expect(r.status, `${name}\n${r.stderr}`).toBe(0);
	});

	it('bin with subgroups validates, where naga parses `enable subgroups`', (ctx) => {
		const r = run('bin-subgroups', M4.BIN_POINTS_SUBGROUP_SHADER);
		// naga 30 rejects the directive as standard functionality it lacks: the
		// kernel is then checked only by Chrome compiling it (/test/m4-decimation).
		if (r.status !== 0 && /subgroups.*not yet supported/.test(r.stderr)) {
			ctx.skip(`naga ${naga.stdout.trim()} cannot parse \`enable subgroups\``);
		}
		expect(r.status, r.stderr).toBe(0);
	});
});

/**
 * Pass 1 with subgroups (BIN_POINTS_SUBGROUP_SHADER), lanes of `size`
 * threads: a subgroup whose binned lanes are all in one bin does its four
 * atomics once with the reduced values; any other, a lane at a time. Threads
 * run to the dispatch's whole workgroups, past the last row.
 */
function binPointsSubgroups(input: Input, size: number): { bins: Bin[]; atomics: number } {
	const bins = emptyBins(input.numBins * input.numSeries);
	const threads = Math.ceil(input.x.length / 256) * 256;
	let atomics = 0;
	const apply = (k: number, first: number, last: number, minY: number, maxY: number) => {
		const b = bins[k];
		b.firstIdx = Math.min(b.firstIdx, first);
		b.lastIdx = Math.max(b.lastIdx, last);
		b.minY = Math.min(b.minY, minY);
		b.maxY = Math.max(b.maxY, maxY);
		atomics += 4;
	};
	for (let base = 0; base < threads; base += size) {
		const lanes = Array.from({ length: size }, (_, l) => {
			const idx = base + l;
			const key = idx < input.x.length ? keyOf(input, idx) : -1;
			return { idx, key, y: key < 0 ? 0 : sortable(input.y[idx]) };
		});
		const valid = lanes.filter((l) => l.key >= 0);
		const leader = valid.length > 0 ? valid[0].key : -1;
		if (leader >= 0 && valid.every((l) => l.key === leader)) {
			apply(
				leader,
				Math.min(...valid.map((l) => l.idx)),
				Math.max(...valid.map((l) => l.idx)),
				Math.min(...valid.map((l) => l.y)),
				Math.max(...valid.map((l) => l.y))
			);
		} else {
			for (const l of valid) apply(l.key, l.idx, l.idx, l.y, l.y);
		}
	}
	return { bins, atomics };
}

/** Rows sorted by (series, x), as a line's are, some off either end of the view. */
function sortedInput(seed: number, rows: number, numBins: number, numSeries: number): Input {
	const input = randomInput(seed, rows, numBins, numSeries);
	const r = rng(seed + 1);
	// NaN x last in its series, as NULLS LAST: compared as NaN, it would scatter.
	const xKey = (i: number) => (isNanBits(input.x[i]) ? Infinity : valueOf(input.x[i]));
	const order = Array.from({ length: rows }, (_, i) => i).sort((a, b) => {
		const sa = valueOf(input.series[a]);
		const sb = valueOf(input.series[b]);
		return sa - sb || xKey(a) - xKey(b) || a - b;
	});
	const pick = (col: Uint32Array) => Uint32Array.from(order, (i) => col[i]);
	// A view zoomed in on part of the extent: most rows fall in the boundary bins.
	const lo = r() * 0.5;
	return {
		...input,
		x: pick(input.x),
		y: pick(input.y),
		series: pick(input.series),
		color: pick(input.color),
		domain: [lo, lo + 0.05 + r() * 0.3]
	};
}

describe('M4 binning with subgroups: the bins binning a row at a time makes', () => {
	const strip = (bins: Bin[]) =>
		bins.map(({ firstIdx, lastIdx, minY, maxY }) => ({ firstIdx, lastIdx, minY, maxY }));

	for (const size of [8, 32, 64]) {
		it(`subgroups of ${size}, on random and on sorted rows`, () => {
			for (let seed = 1; seed <= 12; seed++) {
				for (const input of [randomInput(seed, 3000, 257, 3), sortedInput(seed, 3000, 257, 3)]) {
					expect(strip(binPointsSubgroups(input, size).bins)).toEqual(strip(binPoints(input)));
				}
			}
		});
	}

	it('does fewer atomics on sorted rows zoomed in: the boundary bins come in whole subgroups', () => {
		const input = sortedInput(3, 20_000, 802, 3);
		const rowAtATime = 4 * input.x.filter((_, i) => keyOf(input, i) >= 0).length;
		expect(binPointsSubgroups(input, 32).atomics).toBeLessThan(rowAtATime / 4);
	});
});

// ----- Windowed passthrough -----

/** The window kernel, its scan and the copy's source rows (WINDOW_SHADER and on). */
function windowedRows(input: Input, bins: Bin[]): number[] {
	const { numBins, numSeries } = input;
	const windows: { start: number; count: number }[] = [];
	for (let s = 0; s < numSeries; s++) {
		const base = s * numBins;
		let inFirst = EMPTY;
		let inLast = 0;
		for (let b = 1; b < numBins - 1; b++) {
			const bin = bins[base + b];
			if (bin.firstIdx === EMPTY) continue;
			inFirst = Math.min(inFirst, bin.firstIdx);
			inLast = Math.max(inLast, bin.lastIdx);
		}
		const hasIn = inFirst !== EMPTY;
		const a = bins[base];
		const z = bins[base + numBins - 1];
		const hasA = a.firstIdx !== EMPTY;
		const hasZ = z.firstIdx !== EMPTY;
		let swap = false;
		if (hasA && hasZ) swap = a.firstIdx > z.firstIdx;
		else if (hasA && hasIn) swap = a.firstIdx > inFirst;
		else if (hasZ && hasIn) swap = z.firstIdx < inFirst;
		const [before, after] = swap ? [z, a] : [a, z];
		const [hasBefore, hasAfter] = swap ? [hasZ, hasA] : [hasA, hasZ];
		const rawStart = hasBefore ? before.lastIdx : inFirst;
		const hasEnd = hasAfter || hasIn;
		const rawEnd = hasAfter ? after.firstIdx : inLast;
		let start = 0;
		let count = 0;
		if (rawStart !== EMPTY && hasEnd && rawStart <= rawEnd) {
			let seriesFirst = inFirst;
			let seriesLast = hasIn ? inLast : 0;
			for (const [has, bin] of [
				[hasA, a],
				[hasZ, z]
			] as const) {
				if (!has) continue;
				seriesFirst = Math.min(seriesFirst, bin.firstIdx);
				seriesLast = Math.max(seriesLast, bin.lastIdx);
			}
			start = rawStart > seriesFirst ? rawStart - 1 : rawStart;
			const end = rawEnd < seriesLast ? rawEnd + 1 : rawEnd;
			count = end - start + 1;
		}
		windows.push({ start, count });
	}
	// Scan, then each output row's source by the kernel's binary search.
	const offsets: number[] = [];
	let total = 0;
	for (const w of windows) {
		offsets.push(total);
		total += w.count;
	}
	const rows: number[] = [];
	for (let idx = 0; idx < total; idx++) {
		let lo = 0;
		let hi = numSeries - 1;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (offsets[mid] + windows[mid].count <= idx) lo = mid + 1;
			else hi = mid;
		}
		rows.push(windows[lo].start + idx - offsets[lo]);
	}
	return rows;
}

/**
 * What any passthrough must draw, from the rows alone: every segment of a
 * series (two neighbouring rows, both binned) that reaches into the view, and
 * the rows a curve's tangents read on either side of it, when they are binned
 * rows of the series. Each as [row before, row, next, row after].
 */
function visibleSegments(input: Input): number[][] {
	const lo = Math.min(...input.domain);
	const hi = Math.max(...input.domain);
	const binned = (i: number) => i >= 0 && i < input.x.length && keyOf(input, i) >= 0;
	const sameSeries = (i: number, j: number) => input.series[i] === input.series[j];
	const out: number[][] = [];
	for (let i = 0; i + 1 < input.x.length; i++) {
		if (!binned(i) || !binned(i + 1) || !sameSeries(i, i + 1)) continue;
		const a = valueOf(input.x[i]);
		const b = valueOf(input.x[i + 1]);
		if (Math.max(a, b) < lo || Math.min(a, b) > hi) continue;
		const prev = binned(i - 1) && sameSeries(i - 1, i) ? i - 1 : i;
		const after = binned(i + 2) && sameSeries(i + 2, i) ? i + 2 : i + 1;
		out.push([prev, i, i + 1, after]);
	}
	return out;
}

/** Every visible segment's four rows appear in the output, adjacent, in order. */
function expectDrawsEverySegment(input: Input) {
	const rows = windowedRows(input, binPoints(input));
	const at = new Map<number, number>();
	rows.forEach((r, i) => at.set(r, i));
	for (const seg of visibleSegments(input)) {
		const first = at.get(seg[0]);
		expect(first, `segment ${seg}`).toBeDefined();
		const placed = seg.map((r) => at.get(r));
		const want = seg.map((r) => first! + r - seg[0]);
		expect(placed, `segment ${seg}`).toEqual(want);
	}
	return rows;
}

describe('M4 windowed passthrough: draws every segment in view, from a window of the rows', () => {
	it('on sorted rows with NaN, null and empty series, zoomed anywhere', () => {
		for (let seed = 1; seed <= 30; seed++) {
			expectDrawsEverySegment(sortedInput(seed, 2000, 802, 4));
		}
	});

	it('copies only the rows in view and one each side on rows without NaN', () => {
		for (let seed = 1; seed <= 20; seed++) {
			const input = sortedInput(seed, 3000, 802, 3);
			// No NaN, no null series, every x distinct.
			const n = input.x.length;
			input.x = Uint32Array.from({ length: n }, (_, i) => bitsOf(-0.2 + (1.4 * (i % 1000)) / 1000));
			input.y = Uint32Array.from({ length: n }, (_, i) => bitsOf(Math.sin(i)));
			input.series = Uint32Array.from({ length: n }, (_, i) => bitsOf(Math.floor(i / 1000)));
			const rows = expectDrawsEverySegment(input);
			const needed = new Set(visibleSegments(input).flat());
			expect(rows.length).toBe(needed.size);
		}
	});

	it('a segment crossing the view with both points off it: its four rows', () => {
		const input: Input = {
			x: Uint32Array.from([-3, -2, -1, 2, 3, 4], bitsOf),
			y: Uint32Array.from([0, 1, 2, 3, 4, 5], bitsOf),
			series: new Uint32Array(6).fill(bitsOf(0)),
			color: new Uint32Array(6),
			numBins: 10,
			numSeries: 1,
			domain: [0, 1]
		};
		expect(expectDrawsEverySegment(input)).toEqual([1, 2, 3, 4]);
	});

	it('a series wholly on one side of the view: nothing', () => {
		const input: Input = {
			x: Uint32Array.from([-3, -2, -1, 0.5, 0.6], bitsOf),
			y: new Uint32Array(5),
			series: Uint32Array.from([0, 0, 0, 1, 1], bitsOf),
			color: new Uint32Array(5),
			numBins: 10,
			numSeries: 2,
			domain: [0, 1]
		};
		// Series 0 left of the view; series 1 in it, its two rows alone.
		expect(expectDrawsEverySegment(input)).toEqual([3, 4]);
	});

	it('with the x domain reversed', () => {
		for (let seed = 1; seed <= 10; seed++) {
			const input = sortedInput(seed, 2000, 257, 3);
			input.domain = [input.domain[1], input.domain[0]];
			expectDrawsEverySegment(input);
		}
	});
});

/**
 * Auto (decimationMode 0) as the window scan decides it: decimate when a
 * series' window holds more than four rows a bin, the most a decimated series
 * draws, else pass the window through. Modelled from the windows the window
 * kernel makes (windowedRows), a series' count being its rows there.
 */
function autoDecides(input: Input): { decimate: boolean; perSeries: number[]; total: number } {
	const rows = windowedRows(input, binPoints(input));
	const perSeries = Array.from({ length: input.numSeries }, () => 0);
	for (const r of rows) perSeries[Math.trunc(valueOf(input.series[r]))]++;
	const most = Math.max(0, ...perSeries);
	return { decimate: most > 4 * input.numBins, perSeries, total: rows.length };
}

/** `n` rows of one series evenly across the view [0, 1], none off it. */
function evenRows(n: number, numBins: number, numSeries = 1, series = 0): Input {
	return {
		x: Uint32Array.from({ length: n }, (_, i) => bitsOf((i + 0.5) / n)),
		y: Uint32Array.from({ length: n }, (_, i) => bitsOf(Math.sin(i))),
		series: new Uint32Array(n).fill(bitsOf(series)),
		color: new Uint32Array(n),
		numBins,
		numSeries,
		domain: [0, 1]
	};
}

describe('M4 auto: the GPU picks decimate or passthrough from the drawn view', () => {
	it('passes a sparse view through, and decimates a dense one', () => {
		expect(autoDecides(evenRows(200, 102)).decimate).toBe(false);
		expect(autoDecides(evenRows(5000, 102)).decimate).toBe(true);
	});

	it('at four rows a bin passes through; one more decimates', () => {
		expect(autoDecides(evenRows(4 * 102, 102)).decimate).toBe(false);
		expect(autoDecides(evenRows(4 * 102 + 1, 102)).decimate).toBe(true);
	});

	it('decimates one dense series among empty ones, by the series, not the total', () => {
		// Series 2 of 4 dense, the rest empty: the total is under the output's
		// size, a series is not under its block.
		const input = evenRows(4 * 102 + 50, 102, 4, 2);
		const { decimate, total } = autoDecides(input);
		expect(total).toBeLessThan(4 * 102 * 4);
		expect(decimate).toBe(true);
	});

	it('passing through, no series exceeds its block and the rows fit the blocks', () => {
		// What lets the decimator read the blocks whole in auto (outputFor).
		let passed = 0;
		for (let seed = 1; seed <= 40; seed++) {
			const input = sortedInput(seed, 3000, 257, 4);
			const { decimate, perSeries, total } = autoDecides(input);
			if (decimate) continue;
			passed++;
			for (const n of perSeries) expect(n).toBeLessThanOrEqual(4 * input.numBins);
			expect(total).toBeLessThanOrEqual(4 * input.numBins * input.numSeries);
		}
		// Not vacuous: some of these views pass through.
		expect(passed).toBeGreaterThan(5);
	});

	it('a view of nothing draws nothing either way: passthrough, no rows', () => {
		const input = evenRows(1000, 102);
		input.domain = [5, 6];
		expect(autoDecides(input)).toMatchObject({ decimate: false, total: 0 });
	});
});

/** A series' points in a decimated output: its block's rows before the NaN padding, as source rows. */
function decimatedRows(input: Input, windowed: boolean): number[][] {
	const bins = binPoints(input);
	// The output holds bits, not sources: map each emitted point back by the plan.
	const { numBins, numSeries } = input;
	const out: number[][] = Array.from({ length: numSeries }, () => []);
	const reversed = input.domain[1] < input.domain[0];
	bins.forEach((b, key) => {
		if (b.firstIdx === EMPTY) return;
		const series = Math.floor(key / numBins);
		const local = key % numBins;
		const low = local === 0;
		const high = local === numBins - 1;
		if (windowed && (low || high)) {
			const before = (low && !reversed) || (high && reversed);
			const nearest = before ? b.lastIdx : b.firstIdx;
			const next = before ? b.lastIdx - 1 : b.firstIdx + 1;
			out[series].push(
				...(b.lastIdx === b.firstIdx ? [nearest] : low ? [next, nearest] : [nearest, next])
			);
		} else {
			out[series].push(...uniqueSorted(b));
		}
	});
	return out;
}

describe('M4 decimate at the view’s edges: the rows a windowed passthrough draws there', () => {
	/** Each series' rows in the passthrough window, in order. */
	const windowBySeries = (input: Input) => {
		const rows = windowedRows(input, binPoints(input));
		const by: number[][] = Array.from({ length: input.numSeries }, () => []);
		for (const r of rows) by[Math.trunc(valueOf(input.series[r]))].push(r);
		return by;
	};

	for (const reversed of [false, true]) {
		it(`the same two rows each side, the nearest next to the view${reversed ? ' (x reversed)' : ''}`, () => {
			let checked = 0;
			for (let seed = 1; seed <= 30; seed++) {
				const input = sortedInput(seed, 3000, 257, 3);
				if (reversed) input.domain = [input.domain[1], input.domain[0]];
				const window = windowBySeries(input);
				const decimated = decimatedRows(input, true);
				const bins = binPoints(input);
				for (let s = 0; s < input.numSeries; s++) {
					const w = window[s];
					const d = decimated[s];
					if (w.length < 2) continue;
					// Block order is bin order: x ascending, or descending when reversed.
					const [first, last] = [
						bins[s * input.numBins],
						bins[s * input.numBins + input.numBins - 1]
					];
					const lowRows = first.firstIdx === EMPTY ? 0 : first.lastIdx === first.firstIdx ? 1 : 2;
					const highRows = last.firstIdx === EMPTY ? 0 : last.lastIdx === last.firstIdx ? 1 : 2;
					const inOrder = reversed ? [...w].reverse() : w;
					// The low bin's rows lead the block; the high bin's end it.
					expect(d.slice(0, lowRows)).toEqual(inOrder.slice(0, lowRows));
					if (highRows > 0) expect(d.slice(-highRows)).toEqual(inOrder.slice(-highRows));
					checked += lowRows + highRows > 0 ? 1 : 0;
				}
			}
			expect(checked).toBeGreaterThan(20);
		});
	}

	it('unwindowed, a boundary bin keeps its four (a line in its own order can loop back in x)', () => {
		const input = sortedInput(3, 3000, 257, 3);
		const bins = binPoints(input);
		const d = decimatedRows(input, false);
		const b0 = bins[0];
		if (b0.firstIdx !== EMPTY)
			expect(d[0].slice(0, uniqueSorted(b0).length)).toEqual(uniqueSorted(b0));
	});
});
