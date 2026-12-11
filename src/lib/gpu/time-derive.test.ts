import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	deriveReference,
	originDue,
	originFor,
	ORIGIN_SOFT_WIDTHS,
	ORIGIN_HARD_WIDTHS,
	TIME_DERIVE_WGSL,
	TIME_NULL_MICROS
} from './time-derive';

/**
 * A time column's derivation: an i64 of microseconds a row to one f32 near the view.
 * The arithmetic is the kernel's, step by step in f32; the kernel's WGSL is
 * validated by naga where it is installed. That a device computes it as
 * written is /test/time-precision's GPU check.
 */

const f = Math.fround;
const YEAR = 365 * 86400;
const W = 3408;
const us = (seconds: number) => BigInt(Math.round(seconds * 1e6));

/** Instants across a view, as microseconds and their exact place in it. */
function across(start: number, span: number, n = 257) {
	const rows = [];
	const first = us(start);
	const width = us(span);
	for (let i = 0; i < n; i++) {
		const off = (width * BigInt(Math.round(((i + 0.37) / n) * 1e6))) / 1_000_000n;
		rows.push({ micros: first + off, at: Number(off) / Number(width) });
	}
	return rows;
}

/** The largest error, in px of W, of a view drawn from derived values: `(derived - (start - g)) / span`, in f32. */
function worst(start: number, span: number, g: number): number {
	const p1 = f(start - g);
	const p3 = f(1 / span);
	let err = 0;
	for (const r of across(start, span)) {
		const d = deriveReference(r.micros, us(g));
		err = Math.max(err, Math.abs(f(f(d - p1) * p3) - r.at) * W);
	}
	return err;
}

describe('a time value derived for the GPU', () => {
	it('is exact to a hundredth of a pixel with g chosen for the view, at every depth', () => {
		for (const [start, span] of [
			[0, 10 * YEAR],
			[YEAR, 3600],
			[10 * YEAR - 3600, 3600],
			[10 * YEAR - 60, 60],
			[10 * YEAR - 1, 1],
			[-30 * YEAR, 86400]
		]) {
			expect(worst(start, span, originFor(start, span))).toBeLessThan(0.01);
		}
	});

	it('stays within a fiftieth of a pixel until the soft margin, a quarter until the hard', () => {
		const span = 3600;
		const start = 10 * YEAR;
		expect(worst(start, span, start - (ORIGIN_SOFT_WIDTHS - 1) * span)).toBeLessThan(0.02);
		expect(worst(start, span, start - (ORIGIN_HARD_WIDTHS - 1) * span)).toBeLessThan(0.25);
		// One f32 from the data's start, as today: thirty pixels.
		expect(worst(start, span, 0)).toBeGreaterThan(10);
	});

	it('is exact either side of g, to the microsecond next to it', () => {
		const g = us(10 * YEAR);
		expect(deriveReference(g, g)).toBe(0);
		expect(deriveReference(g + 1n, g)).toBe(f(1e-6));
		expect(deriveReference(g - 1n, g)).toBe(-f(1e-6));
		expect(deriveReference(g + 1_500_000n, g)).toBe(1.5);
		expect(deriveReference(g - 1_500_000n, g)).toBe(-1.5);
		// A low word that borrows from the high: 2^32 µs, one µs either side.
		const word = 2n ** 32n;
		expect(deriveReference(word - 1n, 0n)).toBe(f(f(4294967295) * f(1e-6)));
		expect(deriveReference(word, 0n)).toBe(f(4294967296 * f(1e-6)));
		expect(deriveReference(word + 1n, word * 3n)).toBe(-f(f(2 * 4294967296 - 1) * f(1e-6)));
		expect(deriveReference(-1n, word)).toBe(-f(f(4294967297) * f(1e-6)));
	});

	it('reaches any date a timestamp holds: three centuries either side', () => {
		const far = us(300 * YEAR);
		expect(deriveReference(far, -far)).toBeCloseTo(600 * YEAR, -4);
		expect(deriveReference(-far, far)).toBeCloseTo(-600 * YEAR, -4);
		// Before the epoch, near g: as exact as after it.
		expect(deriveReference(-far + 250_000n, -far)).toBe(0.25);
	});

	it('is NaN for a NULL', () => {
		expect(deriveReference(TIME_NULL_MICROS, 0n)).toBeNaN();
	});
});

describe('where g is', () => {
	it('is whole seconds on a power-of-two grid, within half a view of its middle', () => {
		for (const [start, span] of [
			[10 * YEAR - 1800, 3600],
			[123456.7, 60],
			[-5 * YEAR, 30 * 86400],
			[1e6 + 0.3, 5]
		]) {
			const g = originFor(start, span);
			const step = 2 ** Math.floor(Math.log2(span));
			expect(Number.isInteger(g)).toBe(true);
			expect(Math.abs(g % step)).toBe(0);
			expect(Math.abs(g - (start + span / 2))).toBeLessThanOrEqual(step / 2);
		}
		// Under a second: whole seconds still.
		expect(originFor(1000.2, 0.001)).toBe(1000);
	});

	it('is wanted at rest past the soft margin and at once past the hard', () => {
		const span = 60;
		expect(originDue(1000, span, 1000)).toBe('no');
		expect(originDue(1000 + (ORIGIN_SOFT_WIDTHS - 2) * span, span, 1000)).toBe('no');
		expect(originDue(1000 + (ORIGIN_SOFT_WIDTHS + 1) * span, span, 1000)).toBe('soft');
		expect(originDue(1000 - (ORIGIN_HARD_WIDTHS + 1) * span, span, 1000)).toBe('hard');
		// A zoom in about a point far from g is what makes it due.
		expect(originDue(10 * YEAR, 10 * YEAR, 0)).toBe('no');
		expect(originDue(10 * YEAR - 3600, 3600, 0)).toBe('hard');
		expect(originDue(NaN, 1, 0)).toBe('no');
	});
});

const naga = spawnSync('naga', ['--version']).status === 0;

describe.skipIf(!naga)('the derive kernel’s WGSL (naga)', () => {
	it('validates', () => {
		const dir = mkdtempSync(join(tmpdir(), 'fjader-time-derive-'));
		const file = join(dir, 'derive.wgsl');
		writeFileSync(file, TIME_DERIVE_WGSL);
		const run = spawnSync('naga', [file], { encoding: 'utf8' });
		expect(run.stderr).toBe('');
		expect(run.status).toBe(0);
	});
});
