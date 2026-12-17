import { describe, expect, it } from 'vitest';
import { parseTransforms } from './TransformParser';
import { TransformCompiler } from '$lib/transforms/TransformCompiler';
import type { TransformSpec } from './types';

const stages = (specs: TransformSpec[]) =>
	parseTransforms(specs).map((t) => `${t.type}:${t.stage}`);

describe('parseTransforms: a stack or normalize after a JS transform', () => {
	it('runs in JS after kde(), so the SQL-before-JS check passes', () => {
		const specs: TransformSpec[] = [
			{ transform: 'kde' },
			{ transform: 'stackY', offset: 'center' }
		];
		expect(stages(specs)).toEqual(['kde:js', 'stack:js']);
		expect(() => new TransformCompiler(parseTransforms(specs))).not.toThrow();
		expect(stages([{ transform: 'kde' }, { transform: 'normalize' }])).toEqual([
			'kde:js',
			'normalize:js'
		]);
		expect(stages([{ transform: 'kde' }, { transform: 'stackX' }])).toEqual(['kde:js', 'stack:js']);
	});

	it('stays SQL before any JS transform, or with none', () => {
		expect(stages([{ transform: 'topN', n: 3 }, { transform: 'stackY' }])).toEqual([
			'topN:sql',
			'stack:sql'
		]);
		expect(stages([{ transform: 'normalize' }, { transform: 'kde' }])).toEqual([
			'normalize:sql',
			'kde:js'
		]);
	});

	it('keeps a normalize exported as JS (engine: js) in JS', () => {
		const exported = { transform: 'normalize', engine: 'js' } as unknown as TransformSpec;
		expect(stages([exported])).toEqual(['normalize:js']);
	});
});
