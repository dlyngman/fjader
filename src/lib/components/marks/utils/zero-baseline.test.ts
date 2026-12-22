import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { avg, column, count, sum, min } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { zeroBaselineFor, zeroBaselineFrom } from './zero-baseline';

describe('zeroBaselineFor', () => {
	it('an aggregate is read from 0, on its own axis', () => {
		expect(zeroBaselineFor('y', count())).toEqual({ y: true });
		expect(zeroBaselineFor('y', sum('v'))).toEqual({ y: true });
		expect(zeroBaselineFor('x', avg('v'))).toEqual({ x: true });
	});

	it('anything else keeps the domain of its values', () => {
		for (const value of ['v', column('v'), bin('v'), 3, null, undefined]) {
			expect(zeroBaselineFor('y', value)).toBeNull();
		}
	});
});

describe('marks', () => {
	const dir = fileURLToPath(new URL('..', import.meta.url));
	const marks = readdirSync(dir).filter((f) => /Mark[XY]?\.svelte$/.test(f));

	// A class name is the bundler's: '_AggregateNode' is what Vite's dev server
	// calls mosaic's AggregateNode, and nothing in a build is called that.
	it.each(marks)('%s tests no class by its name', (file) => {
		expect(readFileSync(dir + file, 'utf8')).not.toMatch(/constructor\??\.name/);
	});
});

describe('zeroBaselineFrom', () => {
	it('0 for a length from 0, and none for a mark that gives its own start', () => {
		expect(zeroBaselineFrom('y', undefined, sum('v'))).toEqual({ y: true });
		expect(zeroBaselineFrom('y', min('v'), sum('v'))).toBeNull();
		expect(zeroBaselineFrom('y', 50, sum('v'))).toBeNull();
	});
});
