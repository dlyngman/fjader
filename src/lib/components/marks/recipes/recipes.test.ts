import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sql } from '@uwdata/mosaic-sql';
import { bin } from '$lib/sql/bin';
import { binned, boxStats, medianGroup, SMOOTH } from './recipes';

describe('a violin mark', () => {
	it('puts its values in bins, unless they are', () => {
		expect(String(binned('mass'))).toBe(String(bin('mass')));
		const own = bin('mass', { steps: 40 }) as never;
		expect(binned(own)).toBe(own);
	});

	it('is smoothed by a kde()', () => {
		expect(SMOOTH.map((t) => t.type)).toEqual(['kde']);
	});
});

describe('a box mark', () => {
	it('shows a column’s ends, quartiles and median, an expression’s too', () => {
		const stats = boxStats('mass');
		expect(Object.values(stats).map(String)).toEqual([
			'min("mass")',
			'quantile_cont("mass", 0.25)',
			'median("mass")',
			'quantile_cont("mass", 0.75)',
			'max("mass")'
		]);
		expect(String(boxStats(sql`"mass" / 1000`).median)).toBe('median("mass" / 1000)');
	});

	it('groups its median, of one colour, by the field its box is coloured by', () => {
		expect(medianGroup(true, 'sex')).toBe('sex');
		expect(medianGroup(true, { field: 'sex' })).toBe('sex');
		expect(medianGroup('sex', 'species')).toBe('sex');
		for (const none of [false, undefined]) expect(medianGroup(none, 'sex')).toBe(none);
		// Of no field: refused, as the box is.
		expect(medianGroup(true, 'steelblue')).toBe(true);
		expect(medianGroup(true, null)).toBe(true);
	});
});

/** A backstop, as selection-response.test.ts is for the marks themselves. */
describe('a mark made of others', () => {
	const dir = fileURLToPath(new URL('.', import.meta.url));
	const recipes = readdirSync(dir).filter((f) => f.endsWith('.svelte'));

	it.each(recipes)(
		'%s hands each of them what it was given: a selection, nulls, hidden',
		(file) => {
			const markup = readFileSync(dir + file, 'utf8').split('</script>')[1];
			const parts = markup.match(/<[A-Z]\w+[^]*?\/>/g)!;
			expect(parts).toHaveLength(file.startsWith('Box') ? 3 : 1);
			for (const part of parts) expect(part).toMatch(/^<\w+\s+\{\.\.\.(rest|shared)\}/);
		}
	);

	it('is one of a pair, each way round', () => {
		expect(recipes).toEqual([
			'BoxMarkX.svelte',
			'BoxMarkY.svelte',
			'ViolinMarkX.svelte',
			'ViolinMarkY.svelte'
		]);
	});
});
