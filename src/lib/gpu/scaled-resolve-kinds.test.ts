import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scaledResolveReference, scaledResolveShader } from './ResolveShader';
import {
	INVERT_EXP_MAX,
	invertReference,
	normalizeReference,
	type FoldScaleKind
} from './ScaleNormalize';

/**
 * The pixel-space resolve between two kinds of scale (a column switch from a
 * linear axis to a log one, or the axis alone changing kind): `from` placed
 * by its kind, `to` and the mix by the channel's. The JS reference is pinned
 * here; the shader is checked to paste the same expressions, and compiled by
 * naga where it is installed.
 */

const KINDS: FoldScaleKind[] = ['linear', 'log', 'symlog'];

/** A scale's params over a domain of data values, as the GPU packs them. */
function paramsFor(kind: FoldScaleKind, min: number, max: number, c = 1): number[] {
	const f =
		kind === 'linear'
			? (v: number) => v
			: kind === 'log'
				? Math.log
				: (v: number) => Math.sign(v) * Math.log(1 + Math.abs(v / c));
	const a = f(min);
	const b = f(max);
	return [a, b, 1 / (b - a), kind === 'symlog' ? c : 0];
}

const PAIRS = KINDS.flatMap((from) => KINDS.map((to) => [from, to] as const));
/** Each kind's domain and values on it, all positive so log places them. */
const DOMAIN: Record<FoldScaleKind, [number, number]> = {
	linear: [0, 100],
	log: [1, 1000],
	symlog: [-10, 500]
};
const VALUES = [2, 7.5, 40, 90];

describe('scaledResolveReference across kinds', () => {
	it.each(PAIRS)('%s → %s: at t = 0 every value is on the pixel it was drawn at', (from, to) => {
		const fromP = paramsFor(from, ...DOMAIN[from]);
		const now = paramsFor(to, ...DOMAIN[to]);
		const out = new Float32Array(VALUES.length);
		scaledResolveReference([from, to], VALUES, VALUES, 0, fromP, now, now, out);
		for (let j = 0; j < VALUES.length; j++) {
			// Drawn under `now` with the channel's kind: where `from` was drawn.
			expect(normalizeReference(to, out[j], now)).toBeCloseTo(
				normalizeReference(from, VALUES[j], fromP),
				5
			);
		}
	});

	it.each(PAIRS)('%s → %s: at t = 1 it is `to`, and halfway half the pixels', (from, to) => {
		const fromP = paramsFor(from, ...DOMAIN[from]);
		const now = paramsFor(to, ...DOMAIN[to]);
		const b = [3, 30, 60, 99];
		const end = new Float32Array(4);
		scaledResolveReference([from, to], VALUES, b, 1, fromP, now, now, end);
		for (let j = 0; j < 4; j++) expect(end[j]).toBeCloseTo(b[j], 3);
		const half = new Float32Array(4);
		scaledResolveReference([from, to], VALUES, b, 0.5, fromP, now, now, half);
		for (let j = 0; j < 4; j++) {
			const p0 = normalizeReference(from, VALUES[j], fromP);
			const p1 = normalizeReference(to, b[j], now);
			expect(normalizeReference(to, half[j], now)).toBeCloseTo((p0 + p1) / 2, 5);
		}
	});

	it('landed, it takes `to` exactly', () => {
		const out = new Float32Array(1);
		const fromP = paramsFor('linear', 0, 100);
		const now = paramsFor('log', 1, 1000);
		scaledResolveReference(['linear', 'log'], [5], [0.1 + 0.2], 0.3, fromP, now, now, out, true);
		expect(out[0]).toBe(Math.fround(0.1 + 0.2));
	});

	describe('a value at or below 0 on a log side, between two kinds', () => {
		const lin = paramsFor('linear', -50, 50);
		const log = paramsFor('log', 1, 1000);

		it('to a log axis: it takes `to` at once (leaves the plot), the others travel', () => {
			const out = new Float32Array(2);
			scaledResolveReference(['linear', 'log'], [-20, 10], [-20, 10], 0.25, lin, log, log, out);
			expect(out[0]).toBe(-20);
			expect(out[1]).not.toBe(10);
		});

		it('from a log axis: it takes `to` at once (appears where it lands)', () => {
			const out = new Float32Array(2);
			scaledResolveReference(['log', 'linear'], [0, 10], [-20, 10], 0.25, log, lin, lin, out);
			expect(out[0]).toBe(-20);
			expect(out[1]).not.toBe(10);
		});

		it('on one log axis it travels as before: grown from the bottom, not cut', () => {
			const out = new Float32Array(1);
			scaledResolveReference('log', [0], [10], 0.5, log, log, log, out);
			expect(out[0]).not.toBe(10);
			expect(out[0]).toBeGreaterThan(0);
		});
	});

	it('a position far off a log axis inverts to a finite value', () => {
		// From a linear axis whose domain is tiny against the value: placed
		// thousands of plot widths out, which as a log exponent overflows f32.
		const fromP = paramsFor('linear', 0, 1);
		const now = paramsFor('log', 1, 10);
		const out = new Float32Array(1);
		scaledResolveReference(['linear', 'log'], [1e6], [5], 0, fromP, now, now, out);
		expect(Number.isFinite(out[0])).toBe(true);
		expect(invertReference('log', 1e9, now)).toBe(Math.exp(INVERT_EXP_MAX));
		expect(Number.isFinite(invertReference('symlog', -1e9, paramsFor('symlog', -1, 1)))).toBe(true);
	});
});

describe('scaledResolveShader across kinds', () => {
	it('one kind compiles to the shader it always was: no log cut', () => {
		for (const kind of KINDS) {
			expect(scaledResolveShader(kind)).toBe(scaledResolveShader(kind, kind));
			expect(scaledResolveShader(kind)).not.toContain('<= 0.0');
		}
	});

	it('two kinds place each end by its own, and cut only a log side', () => {
		const wgsl = scaledResolveShader('linear', 'log');
		expect(wgsl).toContain('((a) - fromP.p1) * fromP.p3');
		expect(wgsl).toContain('(log(max(b, 1e-38)) - toP.p1) * toP.p3');
		expect(wgsl).toContain('|| b <= 0.0');
		expect(wgsl).not.toContain('a <= 0.0');
		expect(scaledResolveShader('log', 'symlog')).toContain('|| a <= 0.0');
		expect(scaledResolveShader('symlog', 'linear')).not.toContain('<= 0.0');
	});
});

const naga = spawnSync('naga', ['--version']).status === 0;

describe.skipIf(!naga)('the scaled resolve’s WGSL, every pair of kinds (naga)', () => {
	// Without `requires immediate_address_space`: naga (30) validates
	// `var<immediate>` but does not know the directive (as M4Shader.test.ts).
	it('compiles', () => {
		const dir = mkdtempSync(join(tmpdir(), 'fjader-scaled-resolve-'));
		for (const [from, to] of PAIRS) {
			const file = join(dir, `resolve-${from}-${to}.wgsl`);
			writeFileSync(
				file,
				scaledResolveShader(from, to).replace(/^requires immediate_address_space;$/m, '')
			);
			const run = spawnSync('naga', [file], { encoding: 'utf8' });
			expect(run.status, `${from} → ${to}\n${run.stderr}`).toBe(0);
		}
	});
});
