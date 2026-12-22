import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scaleTemplateSystem } from '$lib/gpu/ScaleTemplateSystem';
import { axisDefinition, axisShader } from './axis-shader';

const naga = spawnSync('naga', ['--version']).status === 0;

/**
 * An axis's shader for every pair of scale types, validated by naga where it is
 * installed: an axis changes its type while mounted, and the band code must
 * compile on one with no bands. The chart's scales are declared to it as a
 * uniform, as in dots-cull.test.ts.
 */
describe.skipIf(!naga)('the axis shader (naga)', () => {
	const dir = naga ? mkdtempSync(join(tmpdir(), 'fjader-axis-')) : '';
	const types = ['linear', 'log', 'symlog', 'time', 'band'];
	const cases = (['x', 'y'] as const).flatMap((axis) =>
		types.flatMap((x) => types.map((y) => [axis, x, y] as const))
	);

	it('compiles for every pair of scales', { timeout: 60_000 }, () => {
		for (const [axis, x, y] of cases) {
			const { shaderCode } = scaleTemplateSystem.generateShader(
				{ x, y },
				axisShader(axis),
				axisDefinition(axis) as never,
				`axis-${axis}`
			);
			const file = join(dir, `${axis}-${x}-${y}.wgsl`);
			writeFileSync(
				file,
				shaderCode
					.replace(/^requires immediate_address_space;/m, '')
					.replace(
						'var<immediate> chartScales: ChartScales;',
						'@group(3) @binding(0) var<uniform> chartScales: ChartScales;'
					)
			);
			const run = spawnSync('naga', [file], { encoding: 'utf8' });
			expect(run.status, `${axis} axis, ${x}/${y}\n${run.stderr}`).toBe(0);
		}
	});
});
