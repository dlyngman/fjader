import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Every GPU driver declares its opacity slot with the value to ease it to,
 * and RendererHost runs the easing: an opacity change glides on the
 * renderer's uniform with no commit. A driver that writes the opacity into
 * its own uniform, or eases it itself, would snap or ease twice.
 */

const DRIVERS = [
	'AreasDriver.svelte.ts',
	'DotsDriver.svelte.ts',
	'LinesDriver.svelte.ts',
	'RectsDriver.svelte.ts',
	'RulesDriver.svelte.ts',
	'TextsDriver.svelte.ts'
];

const source = (file: string) =>
	readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');

describe('driver opacity', () => {
	it.each(DRIVERS)('%s gives RendererHost its opacity slot and value', (file) => {
		const text = source(file);
		const slot = /\n\t\topacity: \{([\s\S]*?)\}/.exec(text)?.[1] ?? '';
		expect(slot, file).toMatch(/offset: UNIFORM_OFFSETS\.\w+/);
		expect(slot, file).toMatch(/value: \(\) => \w+/);
	});

	it.each(DRIVERS)('%s leaves the easing to RendererHost', (file) => {
		expect(source(file)).not.toMatch(/easeOpacityTo\(/);
	});
});
