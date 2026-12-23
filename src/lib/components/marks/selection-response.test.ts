import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * A backstop: every mark passes selectionResponse to its lifecycle next to
 * selection, so routing and the group index see it. The behaviour itself is
 * tested in activity-reads.test.ts.
 */
const dir = fileURLToPath(new URL('.', import.meta.url));

describe('selectionResponse plumbing', () => {
	const marks = readdirSync(dir).filter(
		(f) => f.endsWith('Mark.svelte') || /Mark[XY]\.svelte$/.test(f)
	);

	it.each(marks)('%s passes selectionResponse', (file) => {
		const source = readFileSync(dir + file, 'utf8');
		expect(source).toMatch(/selectionResponse = undefined,/);
		if (source.includes('selection: () => selection,')) {
			expect(source).toMatch(/selectionResponse: \(\) => selectionResponse,/);
		} else {
			// TextMark builds its reactive config from its own getters.
			expect(source).toMatch(/get selectionResponse\(\) \{\s*return selectionResponse;/);
		}
	});
});

describe('nulls plumbing', () => {
	const marks = readdirSync(dir).filter(
		(f) => f.endsWith('Mark.svelte') || /Mark[XY]\.svelte$/.test(f)
	);

	it.each(marks)('%s passes nulls', (file) => {
		const source = readFileSync(dir + file, 'utf8');
		expect(source).toMatch(/nulls = undefined,/);
		if (source.includes('selection: () => selection,')) {
			expect(source).toMatch(/nulls: \(\) => nulls,/);
		} else {
			expect(source).toMatch(/get nulls\(\) \{\s*return nulls;/);
		}
	});
});

/**
 * A backstop, by the source: a lifecycle's deriveds keep their first value in
 * these tests (they compile for the server), so what is checked is that the
 * fields a mark dims by follow identity setup. Setup asks for the route before
 * the band scale has an identity, and kept from then, a click on the band's
 * field filtered the mark where it should dim it.
 */
describe('the fields a mark dims by', () => {
	it('are read again once identity setup has run', () => {
		const source = readFileSync(dir + 'lifecycle/MarkLifecycleV2.svelte.ts', 'utf8');
		const reads = /#reads: readonly string\[\] = \$derived\.by\(\(\) => \{([\s\S]*?)\n\t\}\);/.exec(
			source
		)?.[1];
		expect(reads).toMatch(/void this\.#identity;/);
	});
});
