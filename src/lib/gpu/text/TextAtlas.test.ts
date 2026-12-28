import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	TextAtlas,
	WARM_FLOOR,
	styleCss,
	type AtlasSurface,
	type TextStyle
} from './TextAtlas.svelte';
import type { GPUCoordinator } from '$lib/gpu/GPUCoordinator.svelte';
import { ATLAS_MAX_ENTRIES } from './atlas-bindings';

const style: TextStyle = { fontSize: 12, fontWeight: 'normal', fontFamily: null };
const bold: TextStyle = { ...style, fontWeight: 'bold' };
const tick = () => new Promise<void>((r) => queueMicrotask(r));

describe('TextAtlas slots', () => {
	it('gives one slot per string and style, counted', async () => {
		const atlas = new TextAtlas();
		const a = atlas.acquire('12.3k', style);
		const b = atlas.acquire('12.3k', style);
		const c = atlas.acquire('12.3k', bold);
		expect(a).toBe(b);
		expect(c).not.toBe(a);
		await tick();
		expect(atlas.items.map((i) => i.text)).toEqual(['12.3k', '12.3k']);

		atlas.release(a);
		await tick();
		expect(atlas.items).toHaveLength(2); // still held once
		atlas.release(b);
		await tick();
		// Released: its span is kept as it is, for whatever takes the slot next.
		expect(atlas.items.map((i) => i.slot)).toEqual([a, c]);
		expect(atlas.items[a].text).toBe('12.3k');
	});

	it('a release changes nothing that is rendered: no publish, the same items', async () => {
		const atlas = new TextAtlas();
		const a = atlas.acquire('a', style);
		atlas.acquire('b', style);
		await tick();
		const published = atlas.items;
		atlas.release(a);
		await tick();
		expect(atlas.items).toBe(published);
	});

	it('finds a released string again by its key: the same slot, and no publish', async () => {
		const atlas = new TextAtlas();
		const a = atlas.acquire('100', style);
		await tick();
		const published = atlas.items;
		atlas.release(a);
		// Its span would not change, so nothing would paint it again: it must
		// come back as it is, not as a new entry waiting for a paint.
		expect(atlas.acquire('100', style)).toBe(a);
		await tick();
		expect(atlas.items).toBe(published);
	});

	it('gives a released slot to a new string under the same key in the list: its text changes in place', async () => {
		const atlas = new TextAtlas();
		const a = atlas.acquire('old', style);
		await tick();
		atlas.release(a);
		expect(atlas.acquire('new', style)).toBe(a);
		await tick();
		expect(atlas.items).toHaveLength(1);
		expect(atlas.items[0]).toMatchObject({ slot: a, text: 'new', free: false });
		// And the old string is another entry now, if it is asked for again.
		expect(atlas.acquire('old', style)).not.toBe(a);
	});

	it('keeps a released string as it is through a publish: found again, and no span hidden', async () => {
		const atlas = new TextAtlas();
		const a = atlas.acquire('a', style);
		const b = atlas.acquire('b', style);
		await tick();
		atlas.release(a);
		atlas.release(b);
		// A publish, for a string that takes the older of the two slots.
		const c = atlas.acquire('c', style);
		await tick();
		expect(c).toBe(a);
		expect(atlas.items).toHaveLength(2);
		expect(atlas.items.some((item) => item.free)).toBe(false);
		// The other is still there, by its key.
		expect(atlas.acquire('b', style)).toBe(b);
	});

	it('empties and hides the oldest released strings only when they outnumber what is in use', async () => {
		const atlas = new TextAtlas();
		const many = Array.from({ length: WARM_FLOOR + 10 }, (_, i) =>
			atlas.acquire(`old-${i}`, style)
		);
		const kept = atlas.acquire('kept', bold);
		await tick();
		for (const slot of many) atlas.release(slot);
		// One string in use and a new one: room for WARM_FLOOR released ones.
		const fresh = atlas.acquire('fresh', bold);
		await tick();
		expect(fresh).toBe(many[0]);
		const cold = atlas.items.filter((item) => item.free).map((item) => item.slot);
		// 41 were released and still are; 32 stay: the nine oldest went.
		expect(cold).toEqual(many.slice(1, 10));
		expect(atlas.items[kept]).toMatchObject({ text: 'kept', free: false });
		// A span emptied is kept, as the same item, for the string that takes it.
		expect(atlas.items[many[1]]).toMatchObject({ text: '', css: '', free: true });
		const untouched = atlas.items[many[2]];
		atlas.release(atlas.acquire('again', bold));
		await tick();
		// 'again' took the oldest free slot: the first emptied one. The next
		// one's item is the same object: the keyed list sees no change there.
		expect(atlas.items[many[1]]).toMatchObject({ text: 'again', free: false });
		expect(atlas.items[many[2]]).toBe(untouched);
	});

	it('makes spans only while more slots are in use at once than ever before', async () => {
		const atlas = new TextAtlas();
		let held = [0, 1, 2].map((i) => atlas.acquire(`v0-${i}`, style));
		await tick();
		// A label layer's change: the new strings first, then the old released.
		for (let version = 1; version <= 20; version++) {
			const next = [0, 1, 2].map((i) => atlas.acquire(`v${version}-${i}`, style));
			await tick();
			for (const slot of held) atlas.release(slot);
			held = next;
		}
		await tick();
		// Old and new of one change at once: six, however many changes.
		expect(atlas.items).toHaveLength(6);
	});

	it('a string released and asked for again, over and over, takes no more room', async () => {
		const atlas = new TextAtlas();
		let on = atlas.acquire('A', style);
		for (let i = 0; i < 100; i++) {
			const next = atlas.acquire(i % 2 ? 'A' : 'B', style);
			atlas.release(on);
			on = next;
		}
		// Many releases of two slots: each is free once, not once a release.
		const taken = [0, 1, 2, 3].map((i) => atlas.acquire(`n${i}`, style));
		expect(new Set(taken).size).toBe(4);
		expect(taken).not.toContain(on);
		await tick();
		expect(atlas.items.length).toBeLessThanOrEqual(5);
	});

	it('reuses a freed slot', () => {
		const atlas = new TextAtlas();
		const a = atlas.acquire('a', style);
		atlas.acquire('b', style);
		atlas.release(a);
		expect(atlas.acquire('c', style)).toBe(a);
	});

	it('republishes items once per microtask, as a new array', async () => {
		const atlas = new TextAtlas();
		const before = atlas.items;
		for (let i = 0; i < 50; i++) atlas.acquire(`s${i}`, style);
		expect(atlas.items).toBe(before);
		await tick();
		expect(atlas.items).not.toBe(before);
		expect(atlas.items).toHaveLength(50);
	});

	it('returns -1 once full, and warns once', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const atlas = new TextAtlas();
		for (let i = 0; i < ATLAS_MAX_ENTRIES; i++) expect(atlas.acquire(`${i}`, style)).toBe(i);
		expect(atlas.acquire('one more', style)).toBe(-1);
		expect(atlas.acquire('and another', style)).toBe(-1);
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});

	it('ignores releasing -1 and unknown slots', () => {
		const atlas = new TextAtlas();
		expect(() => {
			atlas.release(-1);
			atlas.release(7);
		}).not.toThrow();
	});
});

describe('TextAtlas surfaces (one per canvas: a facet grid paints one per cell)', () => {
	const style: TextStyle = { fontSize: 10, fontWeight: 'normal', fontFamily: null };

	// Node has no WebGPU: the usage flags paint reads, as plain numbers.
	beforeAll(() => {
		vi.stubGlobal('GPUBufferUsage', { UNIFORM: 0x40, COPY_DST: 0x8 });
		vi.stubGlobal('GPUTextureUsage', {
			TEXTURE_BINDING: 0x4,
			COPY_DST: 0x2,
			RENDER_ATTACHMENT: 0x10
		});
		vi.stubGlobal('devicePixelRatio', 2);
		vi.stubGlobal('document', { fonts: page.fonts });
		vi.stubGlobal('getComputedStyle', () => ({
			letterSpacing: page.spacing,
			fontFamily: page.font,
			getPropertyValue: () => page.fjaderFont
		}));
	});
	/** What the page's CSS says of the container. */
	const page = {
		font: 'Inter',
		fjaderFont: '',
		spacing: 'normal',
		fonts: { status: 'loaded' }
	};
	afterAll(() => vi.unstubAllGlobals());

	/** Just what attach and paint touch: buffers, textures, uploads, rebinding. */
	function fakeGpu() {
		const writes: Array<{ buffer: unknown; offset: number }> = [];
		const bound: Record<string, unknown> = {};
		/** Times the strings were drawn, and the chart asked to draw. */
		const count = { drawn: 0, asked: 0 };
		const device = {
			limits: { maxTextureDimension2D: 8192 },
			createBuffer: (d: { label: string }) => ({ label: d.label, destroy() {} }),
			createTexture: (d: { size: [number, number] }) => ({
				width: d.size[0],
				height: d.size[1],
				createView: () => ({}),
				destroy() {}
			}),
			queue: {
				writeBuffer: (buffer: unknown, offset: number) => writes.push({ buffer, offset }),
				drawElementImageToTexture: () => void count.drawn++
			}
		} as unknown as GPUDevice;
		const coordinator = {
			setChartTextAtlas: (id: string, binding: unknown) => (bound[id] = binding),
			invalidateChart: () => void count.asked++
		} as unknown as GPUCoordinator;
		return { device, coordinator, writes, bound, count };
	}

	/** A canvas and an atlas container holding spans for `slots` (their strings as acquired). */
	function paintWith(
		atlas: TextAtlas,
		surface: AtlasSurface,
		spans: Array<[number, string]>,
		height = 40,
		{ resized = false, measured = { n: 0 } } = {}
	): void {
		const canvas = {
			getElementImageDefaultSize: () => ({ width: 200, height })
		} as unknown as HTMLCanvasElement;
		const box = { left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40 };
		const container = {
			children: spans.map(([slot, text], i) => ({
				dataset: { slot: String(slot) },
				textContent: text,
				getBoundingClientRect: () => (
					measured.n++,
					{ left: i * 40, top: 0, right: i * 40 + 30, bottom: 12 }
				)
			})),
			getBoundingClientRect: () => box
		} as unknown as HTMLElement;
		atlas.paint(canvas, container, surface, resized);
	}

	describe('a paint a resize fired', () => {
		const resized = { resized: true };
		function painted() {
			const gpu = fakeGpu();
			const atlas = new TextAtlas();
			const slot = atlas.acquire('42', style);
			const surface = atlas.attach(gpu.device, gpu.coordinator, 'c');
			paintWith(atlas, surface, [[slot, '42']]);
			expect(gpu.count).toEqual({ drawn: 1, asked: 1 });
			return { ...gpu, atlas, slot, surface };
		}

		it('draws nothing when the strings are as they were, nor asks the chart to', () => {
			const { atlas, surface, slot, count } = painted();
			const measured = { n: 0 };
			paintWith(atlas, surface, [[slot, '42']], 40, { ...resized, measured });
			paintWith(atlas, surface, [[slot, '42']], 40, { ...resized, measured });
			expect(count).toEqual({ drawn: 1, asked: 1 });
			// Nor is a span measured.
			expect(measured.n).toBe(0);
			expect(atlas.isRasterized(slot)).toBe(true);
		});

		it('draws when it was not a resize that fired it', () => {
			const { atlas, surface, slot, count } = painted();
			paintWith(atlas, surface, [[slot, '42']]);
			expect(count).toEqual({ drawn: 2, asked: 2 });
		});

		it('draws a string that is new, or in a slot that had another', () => {
			const { atlas, surface, slot, count } = painted();
			const more = atlas.acquire('43', style);
			paintWith(atlas, surface, [[slot, '42'], [more, '43']], 40, resized); // prettier-ignore
			expect(count.drawn).toBe(2);
			expect(atlas.isRasterized(more)).toBe(true);
			atlas.release(slot);
			expect(atlas.acquire('99', style)).toBe(slot);
			// The slot's span still shows its old string: drawn, and again once it does not.
			paintWith(atlas, surface, [[slot, '42'], [more, '43']], 40, resized); // prettier-ignore
			expect(atlas.isRasterized(slot)).toBe(false);
			paintWith(atlas, surface, [[slot, '99'], [more, '43']], 40, resized); // prettier-ignore
			expect(atlas.isRasterized(slot)).toBe(true);
			expect(count.drawn).toBe(4);
		});

		it('draws a string whose span came after a paint that lacked it', () => {
			const { atlas, surface, slot, count } = painted();
			const more = atlas.acquire('43', style);
			// Acquired, and its span not in the page yet.
			paintWith(atlas, surface, [[slot, '42']], 40, resized);
			expect(atlas.isRasterized(more)).toBe(false);
			paintWith(atlas, surface, [[slot, '42'], [more, '43']], 40, resized); // prettier-ignore
			expect(atlas.isRasterized(more)).toBe(true);
			expect(count.drawn).toBe(3);
		});

		it('draws nothing for a string released, or found again, as its span stays', () => {
			const { atlas, surface, slot, count } = painted();
			atlas.release(slot);
			paintWith(atlas, surface, [[slot, '42']], 40, resized);
			expect(atlas.acquire('42', style)).toBe(slot);
			paintWith(atlas, surface, [[slot, '42']], 40, resized);
			expect(count.drawn).toBe(1);
		});

		it('draws when the container is another size, or its letters are spaced otherwise', () => {
			const { atlas, surface, slot, count } = painted();
			paintWith(atlas, surface, [[slot, '42']], 80, resized);
			expect(count.drawn).toBe(2);
			page.spacing = '1px';
			paintWith(atlas, surface, [[slot, '42']], 80, resized);
			expect(count.drawn).toBe(3);
			page.spacing = 'normal';
		});

		it('draws while the page’s fonts load, and once after', () => {
			const { atlas, surface, slot, count } = painted();
			const again = () => paintWith(atlas, surface, [[slot, '42']], 40, resized);
			page.fonts.status = 'loading';
			again();
			expect(count.drawn).toBe(2);
			page.fonts.status = 'loaded';
			again();
			expect(count.drawn).toBe(3);
			again();
			expect(count.drawn).toBe(3);
		});

		it('draws at another device pixel ratio, and in another font', () => {
			const { atlas, surface, slot, count } = painted();
			const again = () => paintWith(atlas, surface, [[slot, '42']], 40, resized);
			vi.stubGlobal('devicePixelRatio', 1);
			again();
			expect(count.drawn).toBe(2);
			vi.stubGlobal('devicePixelRatio', 2);
			page.font = 'Georgia';
			again();
			expect(count.drawn).toBe(3);
			page.fjaderFont = 'Menlo';
			again();
			expect(count.drawn).toBe(4);
			again();
			expect(count.drawn).toBe(4);
			page.font = 'Inter';
			page.fjaderFont = '';
		});

		it('draws when a theme colour changed, whose swatch is no string, and not when it stays', () => {
			const { atlas, surface, slot, count } = painted();
			const color = atlas.watchColor('currentColor', [0, 0, 0, 1]);
			const container = {
				children: [
					{ dataset: { swatch: 'currentColor' }, getBoundingClientRect: () => ({}) },
					{
						dataset: { slot: String(slot) },
						textContent: '42',
						getBoundingClientRect: () => ({ left: 0, top: 0, right: 30, bottom: 12 })
					}
				],
				getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 40 })
			} as unknown as HTMLElement;
			const canvas = {
				getElementImageDefaultSize: () => ({ width: 200, height: 40 })
			} as unknown as HTMLCanvasElement;
			vi.stubGlobal('getComputedStyle', () => ({
				backgroundColor: 'rgb(255, 0, 0)',
				fontFamily: page.font,
				getPropertyValue: () => page.fjaderFont
			}));
			atlas.paint(canvas, container, surface, true);
			expect(color.rgba).toEqual([1, 0, 0, 1]);
			expect(count).toEqual({ drawn: 2, asked: 2 });
			atlas.paint(canvas, container, surface, true);
			expect(count).toEqual({ drawn: 2, asked: 2 });
		});
	});

	it('a string is drawable once every canvas that paints has it; one not painted yet holds nothing back', () => {
		const { device, coordinator } = fakeGpu();
		const atlas = new TextAtlas();
		const slot = atlas.acquire('42', style);
		const a = atlas.attach(device, coordinator, 'cell-a');
		const b = atlas.attach(device, coordinator, 'cell-b');
		expect(atlas.isRasterized(slot)).toBe(false);

		paintWith(atlas, a, [[slot, '42']]);
		// cell-b has not painted: it does not hold the label back.
		expect(atlas.isRasterized(slot)).toBe(true);

		paintWith(atlas, b, []);
		// cell-b painted without it: not drawable everywhere yet.
		expect(atlas.isRasterized(slot)).toBe(false);

		paintWith(atlas, b, [[slot, '42']]);
		expect(atlas.isRasterized(slot)).toBe(true);
	});

	it('each canvas binds its own texture and table, by its own chart id', () => {
		const { device, coordinator, bound } = fakeGpu();
		const atlas = new TextAtlas();
		const slot = atlas.acquire('a', style);
		const a = atlas.attach(device, coordinator, 'cell-a');
		const b = atlas.attach(device, coordinator, 'cell-b');
		paintWith(atlas, a, [[slot, 'a']]);
		paintWith(atlas, b, [[slot, 'a']]);
		expect(Object.keys(bound).sort()).toEqual(['cell-a', 'cell-b']);
		expect(bound['cell-a']).not.toBe(bound['cell-b']);
	});

	it('a release clears the slot in every canvas; a detached canvas no longer counts', () => {
		const { device, coordinator, writes, bound } = fakeGpu();
		const atlas = new TextAtlas();
		const slot = atlas.acquire('x', style);
		const a = atlas.attach(device, coordinator, 'cell-a');
		const b = atlas.attach(device, coordinator, 'cell-b');
		paintWith(atlas, a, [[slot, 'x']]);
		paintWith(atlas, b, []);
		expect(atlas.isRasterized(slot)).toBe(false);

		// Detaching the canvas that held it back makes it drawable, and says so:
		// the layers waiting on paintVersion look again.
		const version = atlas.paintVersion;
		atlas.detach(b);
		expect(bound['cell-b']).toBeNull();
		expect(atlas.isRasterized(slot)).toBe(true);
		expect(atlas.paintVersion).toBeGreaterThan(version);

		// A release uploads nothing and forgets nothing: the string is still
		// painted, for whoever asks for it again.
		const before = writes.length;
		atlas.release(slot);
		expect(writes.length).toBe(before);
		expect(atlas.acquire('x', style)).toBe(slot);
		expect(atlas.isRasterized(slot)).toBe(true);

		// Another string in the slot: its row is zeroed at once, in the one
		// canvas still attached, so the old one is never drawn under it.
		atlas.release(slot);
		expect(atlas.acquire('y', style)).toBe(slot);
		expect(writes.length - before).toBe(1);
		expect(atlas.isRasterized(slot)).toBe(false);
		paintWith(atlas, a, [[slot, 'y']]);
		expect(atlas.isRasterized(slot)).toBe(true);
	});

	it('a released string emptied for room is cleared in every canvas, in that publish', async () => {
		const { device, coordinator, writes } = fakeGpu();
		const atlas = new TextAtlas();
		const many = Array.from({ length: WARM_FLOOR + 3 }, (_, i) => atlas.acquire(`o${i}`, style));
		const a = atlas.attach(device, coordinator, 'cell-a');
		paintWith(
			atlas,
			a,
			many.map((slot, i) => [slot, `o${i}`])
		);
		for (const slot of many) atlas.release(slot);
		const before = writes.length;
		const next = atlas.acquire('next', style);
		await new Promise<void>((r) => queueMicrotask(r));
		// One row zeroed for the slot taken; 34 stay released, 32 may: two more.
		expect(next).toBe(many[0]);
		expect(writes.length - before).toBe(3);
		expect(atlas.isRasterized(many[1])).toBe(false);
		expect(atlas.isRasterized(many[3])).toBe(true);
	});

	it('a canvas detaching keeps a newer canvas with the same chart id bound', () => {
		// A facet grid's cell ids are positional: a new cell can take an id whose
		// old canvas is destroyed after it.
		const { device, coordinator, bound } = fakeGpu();
		const atlas = new TextAtlas();
		const slot = atlas.acquire('n', style);
		const old = atlas.attach(device, coordinator, 'fx-0');
		paintWith(atlas, old, [[slot, 'n']]);
		const fresh = atlas.attach(device, coordinator, 'fx-0');
		paintWith(atlas, fresh, [[slot, 'n']]);
		const freshBinding = bound['fx-0'];

		atlas.detach(old);
		expect(bound['fx-0']).toBe(freshBinding);
		expect(atlas.isRasterized(slot)).toBe(true);

		atlas.detach(fresh);
		expect(bound['fx-0']).toBeNull();
	});

	it('a canvas that is not laid out holds nothing back, and saying so lets labels look again', () => {
		// display: none or zero size: no paint events come for it.
		const { device, coordinator } = fakeGpu();
		const atlas = new TextAtlas();
		const slot = atlas.acquire('h', style);
		const shown = atlas.attach(device, coordinator, 'fx-0');
		const hidden = atlas.attach(device, coordinator, 'fx-1');
		paintWith(atlas, shown, [[slot, 'h']]);
		paintWith(atlas, hidden, []);
		expect(atlas.isRasterized(slot)).toBe(false);

		const version = atlas.paintVersion;
		atlas.setLaidOut(hidden, false);
		expect(atlas.isRasterized(slot)).toBe(true);
		expect(atlas.paintVersion).toBeGreaterThan(version);

		atlas.setLaidOut(hidden, true);
		expect(atlas.isRasterized(slot)).toBe(false);
	});

	it('an old canvas that took the binding back returns it on detach', () => {
		// The old canvas paints and grows its texture after the new one bound,
		// which rebinds the id to it; its detach must hand the id back.
		const { device, coordinator, bound } = fakeGpu();
		const atlas = new TextAtlas();
		const slot = atlas.acquire('r', style);
		const old = atlas.attach(device, coordinator, 'fx-0');
		paintWith(atlas, old, [[slot, 'r']]);
		const fresh = atlas.attach(device, coordinator, 'fx-0');
		paintWith(atlas, fresh, [[slot, 'r']]);
		const freshBinding = bound['fx-0'];
		paintWith(atlas, old, [[slot, 'r']], 4000);
		expect(bound['fx-0']).not.toBe(freshBinding);

		atlas.detach(old);
		// The fresh canvas's texture and table again (a new view of them).
		expect(bound['fx-0']).not.toBeNull();
		expect((bound['fx-0'] as { entries: unknown }).entries).toBe(
			(freshBinding as { entries: unknown }).entries
		);
		atlas.detach(fresh);
		expect(bound['fx-0']).toBeNull();
	});
});

describe('a string’s style', () => {
	it('inherits the page’s font unless --fjader-font is set, in longhands', () => {
		// `inherit` is a var() fallback only as a whole declaration: in the `font`
		// shorthand the declaration was invalid, and the browser dropped it.
		const css = styleCss({ fontSize: 10, fontWeight: 'bold', fontFamily: null });
		expect(css).toContain('font-family: var(--fjader-font, inherit)');
		expect(css).toContain('font-size: 10px');
		expect(css).toContain('font-weight: bold');
		expect(css).not.toMatch(/(^|; )font:/);
		expect(styleCss({ fontSize: 10, fontWeight: 'normal', fontFamily: 'serif' })).toContain(
			'font-family: serif'
		);
	});
});
