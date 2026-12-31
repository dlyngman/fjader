import { describe, it, expect, vi } from 'vitest';
import {
	centredWithin,
	clearTitleOffset,
	defaultTitleOffset,
	sameTicks,
	textWidth,
	DEFAULT_TITLE_OFFSET
} from './axis-title';

describe('clearTitleOffset', () => {
	it('keeps the default for short labels', () => {
		expect(clearTitleOffset(10, 75)).toBe(DEFAULT_TITLE_OFFSET);
	});

	it('moves out past the widest label, its gap and a clearance', () => {
		expect(clearTitleOffset(40, 75)).toBe(9 + 40 + 12);
	});

	it('stays inside the margin, with room for the title itself', () => {
		expect(clearTitleOffset(120, 75)).toBe(65);
	});

	it('never goes negative in a very narrow margin', () => {
		expect(clearTitleOffset(20, 4)).toBe(0);
	});
});

describe('textWidth', () => {
	it('measures a label, and the same label the same each time', () => {
		// No document under Node: the per-character estimate.
		expect(textWidth('40,000')).toBe(36);
		expect(textWidth('40,000')).toBe(36);
		expect(textWidth('')).toBe(0);
	});
});

describe('sameTicks', () => {
	it('is true for equal values, and false for none, another length or another value', () => {
		expect(sameTicks([0, 5, 10], [0, 5, 10])).toBe(true);
		expect(sameTicks(null, [0])).toBe(false);
		expect(sameTicks([0, 5], [0, 5, 10])).toBe(false);
		expect(sameTicks([0, 5, 10], [0, 5, 15])).toBe(false);
	});

	it('takes band ticks of the same key as the same, whatever else moved', () => {
		expect(sameTicks([{ key: 1, pos: 3 }], [{ key: 1, pos: 4 }])).toBe(true);
		expect(sameTicks([{ key: 1 }], [{ key: 2 }])).toBe(false);
	});
});

describe('defaultTitleOffset', () => {
	it('moves past a column of group names, within the margin', () => {
		expect(defaultTitleOffset(0, 20)).toBe(DEFAULT_TITLE_OFFSET);
		expect(defaultTitleOffset(48, 123)).toBe(DEFAULT_TITLE_OFFSET + 48);
		expect(defaultTitleOffset(48, 75)).toBe(65);
		expect(defaultTitleOffset(48, 20)).toBe(DEFAULT_TITLE_OFFSET);
	});
});

describe('a text that follows the pointer', () => {
	it('is centred on it, and stops where it is whole at either end', () => {
		// 6px a character where nothing measures: 60 wide.
		const text = '0123456789';
		expect(centredWithin(text, 300, -6, 1006)).toBe(300);
		expect(centredWithin(text, 40, -6, 1006)).toBe(40);
		expect(centredWithin(text, 0, -6, 1006)).toBe(24);
		expect(centredWithin(text, 1000, -6, 1006)).toBe(976);
	});

	it('is measured only near an end, and leaves the tick labels’ widths kept', async () => {
		let measured = 0;
		const context = { font: '', measureText: (t: string) => (measured++, { width: t.length * 6 }) };
		vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
		vi.resetModules();
		const title = await import('./axis-title');
		title.textWidth('1,000');
		expect(measured).toBe(1);
		for (let i = 0; i < 5000; i++) title.centredWithin(`v${i}`, 500, 0, 1000);
		expect(measured).toBe(1);
		for (let i = 0; i < 5000; i++) title.centredWithin(`v${i}`, 1, 0, 1000);
		const before = measured;
		title.textWidth('1,000');
		expect(measured).toBe(before);
		vi.unstubAllGlobals();
	});
});
