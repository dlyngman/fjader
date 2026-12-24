import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LANE_MAX, LANE_WGSL, laneCode, laneId, laneProblem } from './lane-code';

const f = Math.fround;

describe('a lane code', () => {
	it('gives back the ids it was made of, the absent one too, through an f32', () => {
		for (const band of [-1, 0, 7, LANE_MAX.band]) {
			for (const series of [-1, 0, 3, LANE_MAX.series]) {
				for (const group of [-1, 0, LANE_MAX.group]) {
					const code = f(laneCode(band, series, group));
					expect(code).toBe(laneCode(band, series, group));
					expect([laneId.band(code), laneId.series(code), laneId.group(code)]).toEqual([
						band,
						series,
						group
					]);
				}
			}
		}
	});

	it('is 0 for the lane of nothing, and at most what an f32 holds whole', () => {
		expect(laneCode(-1)).toBe(0);
		expect(laneCode(LANE_MAX.band, LANE_MAX.series, LANE_MAX.group)).toBe(2 ** 24 - 1);
	});

	it('is NaN for an id past its field, never another lane’s', () => {
		expect(laneCode(LANE_MAX.band + 1)).toBeNaN();
		expect(laneCode(0, LANE_MAX.series + 1)).toBeNaN();
		expect(laneCode(0, 0, LANE_MAX.group + 1)).toBeNaN();
		for (const read of Object.values(laneId)) expect(read(NaN)).toBe(-1);
	});

	it('is refused for a field with more ids than it holds', () => {
		expect(laneProblem('band', LANE_MAX.band + 1)).toBeNull();
		expect(laneProblem('band', LANE_MAX.band + 2)).toContain('1024 categories');
	});

	it('is read in WGSL as its twins read it', () => {
		// The WGSL's own arithmetic, run as JavaScript.
		for (const [name, read] of [
			['laneBand', laneId.band],
			['laneSeries', laneId.series],
			['laneGroup', laneId.group]
		] as const) {
			const body = new RegExp(`fn ${name}\\(code: f32\\) -> f32 \\{([\\s\\S]*?)\\n    \\}`).exec(
				LANE_WGSL
			)![1];
			const js = body
				.replace(/if \(.*\n/, '')
				.replace(/(\d)u\b/g, '$1')
				.replace(/u32\(code\)/g, 'code');
			const shader = new Function('code', 'f32', js);
			for (const code of [laneCode(0), laneCode(5, 2, 1), laneCode(1022, 510, 30), 0]) {
				expect(shader(code, Number), name).toBe(read(code));
			}
		}
	});

	it.skipIf(spawnSync('naga', ['--version']).status !== 0)('is valid WGSL (naga)', () => {
		const file = join(mkdtempSync(join(tmpdir(), 'fjader-lane-')), 'lane.wgsl');
		writeFileSync(
			file,
			`${LANE_WGSL}
			@fragment fn main(@location(0) c: f32) -> @location(0) vec4<f32> {
				return vec4<f32>(laneBand(c), laneSeries(c), laneGroup(c), 1.0);
			}`
		);
		const run = spawnSync('naga', [file], { encoding: 'utf8' });
		expect(run.status, run.stderr).toBe(0);
	});
});
