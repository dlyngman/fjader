/**
 * A data-driven rule beside another mark on one axis: what the rule asks for
 * (ruleScaleRequirements) resolved with what the other mark asks for.
 *
 * On the resolver itself: a ChartScales cannot show this under Vitest, whose
 * server build of Svelte does not recompute its `$derived` configuration
 * after the first registration. In the app ChartScales catches a conflict,
 * logs it and falls back to linear on BOTH axes, which is what a rule asking
 * for `linear` at PREFER did to a time axis.
 */
import { describe, it, expect } from 'vitest';
import {
	SCALE_PRIORITIES,
	resolveScaleConfiguration,
	type ScaleRequirement
} from '$lib/scales/ScalePriorities';
import { ruleFitAxis, ruleScaleRequirements } from './rule-scale';
import { resolveFitDomain } from './fit-domain';

/** What a line registers for x: its column's type, or the one it is given. */
const line = (type: string): ScaleRequirement => ({
	type,
	priority: SCALE_PRIORITIES.PREFER,
	markId: 'line-1',
	columnName: 'when',
	table: 'stocks',
	config: {}
});

/** A RuleMarkX whose column has `type`, as registered for x. */
const ruleX = (type: string): ScaleRequirement => ({
	...ruleScaleRequirements('x', type, false).x!,
	markId: 'rulex-1',
	columnName: 'at',
	table: 'events',
	config: {}
});

describe('a data-driven rule on another mark’s axis', () => {
	it('a category rule on a bar chart’s axis: its bands', () => {
		const bar = { ...line('band'), priority: SCALE_PRIORITIES.MANDATE };
		expect(resolveScaleConfiguration([bar, ruleX('band')])?.type).toBe('band');
		expect(resolveScaleConfiguration([ruleX('band')])?.type).toBe('band');
	});

	it('a date rule on a time axis: time', () => {
		expect(resolveScaleConfiguration([line('time'), ruleX('time')])?.type).toBe('time');
	});

	it('a numeric rule on a log axis: the axis stays log, with no conflict', () => {
		expect(resolveScaleConfiguration([line('log'), ruleX('linear')])?.type).toBe('log');
	});

	it('a rule alone: its column’s type', () => {
		expect(resolveScaleConfiguration([ruleX('time')])?.type).toBe('time');
		expect(resolveScaleConfiguration([ruleX('linear')])?.type).toBe('linear');
	});

	it('what the rule asked before, linear at PREFER on a time axis, is a conflict', () => {
		const before = { ...ruleX('linear'), priority: SCALE_PRIORITIES.PREFER };
		expect(() => resolveScaleConfiguration([line('time'), before])).toThrow(/Scale type conflict/);
	});
});

describe('ruleScaleRequirements', () => {
	it('the position axis by its type, the extent axis linear, only with an extent', () => {
		expect(ruleScaleRequirements('x', 'time', false)).toEqual({
			x: { type: 'time', priority: SCALE_PRIORITIES.ACCEPT, config: {} },
			y: null
		});
		expect(ruleScaleRequirements('y', 'linear', true)).toEqual({
			x: { type: 'linear', priority: SCALE_PRIORITIES.ACCEPT, config: {} },
			y: { type: 'linear', priority: SCALE_PRIORITIES.ACCEPT, config: {} }
		});
	});

	it('a fitted axis is marked, so it is the chart’s own', () => {
		expect(ruleScaleRequirements('x', 'linear', true, 'y').y?.config).toEqual({
			__fitDomain: true
		});
		expect(ruleScaleRequirements('x', 'linear', true, 'y').x?.config).toEqual({});
	});
});

describe("a rule's fitDomain with no axis named", () => {
	it('fits the extent axis of a rule with an extent, as the X and Y marks mirror', () => {
		// RuleMarkY y="category" x1="lo" x2="hi": x is the value axis, as on BarMarkX.
		expect(resolveFitDomain(true, ruleFitAxis('y', true))?.axis).toBe('x');
		expect(resolveFitDomain(true, ruleFitAxis('x', true))?.axis).toBe('y');
	});

	it('fits the position axis of a rule with none (no longer a y it does not have)', () => {
		expect(resolveFitDomain(true, ruleFitAxis('x', false))?.axis).toBe('x');
		expect(resolveFitDomain(true, ruleFitAxis('y', false))?.axis).toBe('y');
	});

	it('fits the axis the prop names, whatever the rule', () => {
		expect(resolveFitDomain('y', ruleFitAxis('y', true))?.axis).toBe('y');
		expect(resolveFitDomain({ axis: 'x', mode: 'live' }, ruleFitAxis('x', true))).toEqual({
			axis: 'x',
			mode: 'live'
		});
	});
});
