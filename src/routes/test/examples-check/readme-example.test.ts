import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * /test/examples-check mounts the README's Svelte example from a copy
 * (ReadmeExample.svelte): the README's first ```svelte block, byte for byte,
 * but importing from `$lib` where the README imports `@fjader/svelte` (in
 * this repository that name is the last build in dist/, not the source).
 */
describe("the README's Svelte example", () => {
	it('is what /test/examples-check mounts', () => {
		const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
		const readme = readFileSync(at('../../../../README.md'), 'utf8');
		const block = /^```svelte\n([\s\S]*?)^```$/m.exec(readme);
		expect(block, 'a ```svelte block in README.md').not.toBeNull();
		const copy = readFileSync(at('./ReadmeExample.svelte'), 'utf8');
		expect(copy.replace("from '$lib';", "from '@fjader/svelte';")).toBe(block![1]);
	});
});
