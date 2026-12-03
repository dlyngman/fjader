/**
 * Which axes a mark's transforms put in other units than its values: what a
 * tooltip writes as plain numbers instead of with the axis's format.
 */
import { describe, it, expect } from 'vitest';
import { TransformCompiler } from './TransformCompiler';
import { stackX, stackY, normalize } from './index';

describe('TransformCompiler.rescalesAxis', () => {
	it('a stack with offset expand: its axis is shares, the value a measure', () => {
		const y = new TransformCompiler([stackY({ offset: 'expand' })]);
		expect(y.rescalesAxis('y')).toBe(true);
		expect(y.rescalesAxis('x')).toBe(false);
		expect(new TransformCompiler([stackX({ offset: 'expand' })]).rescalesAxis('x')).toBe(true);
		expect(
			new TransformCompiler([stackY({ offset: 'expand', engine: 'js' })]).rescalesAxis('y')
		).toBe(true);
	});

	it('a plain or centred stack, or a normalize (which rewrites the value): the same units', () => {
		expect(new TransformCompiler([stackY()]).rescalesAxis('y')).toBe(false);
		expect(new TransformCompiler([stackY({ offset: 'center' })]).rescalesAxis('y')).toBe(false);
		expect(new TransformCompiler([normalize()]).rescalesAxis('y')).toBe(false);
	});
});
