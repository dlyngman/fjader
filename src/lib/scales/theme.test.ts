/**
 * An app's data colours: the theme model, CSS colour parsing without a page,
 * the theme's defaults and named schemes in the colour scales, and a theme
 * switch reaching the GPU palette, ramp and legend alike.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { schemeTableau10, interpolateViridis } from 'd3-scale-chromatic';
import { paletteCss, themeColorCss, THEME_SCHEME } from './theme';
import {
	cssFunctionArgs,
	isColorConstant,
	isDynamicCssColor,
	parseColorToRGBA,
	type RGBA
} from './color-utils';
import { ThemeColors } from './ThemeColors.svelte';
import { ScaleRegistry } from './ScaleRegistry.svelte';
import type { ColorScaleState } from './ColorScaleState.svelte';
import { FieldIdentity } from '$lib/query-engine/categorical-identity';

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	log = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => log.mockRestore());

const rgb = (c: RGBA | number[]) => c.slice(0, 3).map((v) => Math.round(v * 255));
const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe('the theme model', () => {
	it('writes a light and dark pair as light-dark()', () => {
		expect(themeColorCss('crimson')).toBe('crimson');
		expect(themeColorCss({ light: '#111', dark: '#eee' })).toBe('light-dark(#111, #eee)');
	});

	it('pairs a light and a dark list by position, cycling the dark one', () => {
		expect(paletteCss({ light: ['#a', '#b', '#c'], dark: ['#x', '#y'] })).toEqual([
			'light-dark(#a, #x)',
			'light-dark(#b, #y)',
			'light-dark(#c, #x)'
		]);
		expect(paletteCss(['red', { light: '#111', dark: '#eee' }])).toEqual([
			'red',
			'light-dark(#111, #eee)'
		]);
	});
});

describe('CSS colours without a page', () => {
	it('reads var(), light-dark() and modern colour spaces as colours, not fields', () => {
		for (const css of [
			'var(--brand)',
			'light-dark(#000, #fff)',
			'oklch(70% 0.1 200)',
			'color-mix(in srgb, red, blue)',
			'currentColor'
		]) {
			expect(isColorConstant(css)).toBe(true);
		}
		expect(isColorConstant('species')).toBe(false);
		expect(isColorConstant('labels')).toBe(false);
	});

	it('knows which colours depend on the page', () => {
		expect(isDynamicCssColor('light-dark(#000, #fff)')).toBe(true);
		expect(isDynamicCssColor('var(--fjader-color-1)')).toBe(true);
		expect(isDynamicCssColor('#123456')).toBe(false);
		expect(isDynamicCssColor('oklch(70% 0.1 200)')).toBe(false);
	});

	it('splits a function’s arguments at its top-level commas', () => {
		expect(cssFunctionArgs('light-dark(rgb(1, 2, 3), #fff)', 'light-dark')).toEqual([
			'rgb(1, 2, 3)',
			'#fff'
		]);
		expect(cssFunctionArgs('#fff', 'light-dark')).toBeNull();
	});

	it('parses light-dark() as its light branch, var() as its fallback', () => {
		expect(rgb(parseColorToRGBA('light-dark(rgb(10, 20, 30), #ffffff)'))).toEqual([10, 20, 30]);
		expect(rgb(parseColorToRGBA('var(--x, light-dark(#ff0000, #000))'))).toEqual([255, 0, 0]);
	});
});

describe('the theme’s defaults', () => {
	it('with no theme, keeps fjader’s: no default colour, tableau10, viridis', () => {
		const theme = new ThemeColors();
		expect(theme.defaultColor).toBeNull();
		expect(theme.scheme(THEME_SCHEME.ordinal)).toEqual({ builtin: 'tableau10' });
		expect(theme.scheme(THEME_SCHEME.sequential)).toEqual({ builtin: 'viridis' });
		expect(theme.scheme('dark2')).toBeNull();
	});

	it('marks given no colour take a custom palette’s first, not a built-in one’s', () => {
		expect(new ThemeColors({ ordinal: 'dark2' }).defaultColor).toBeNull();
		expect(new ThemeColors({ ordinal: ['#123456', '#654321'] }).defaultColor).toBe('#123456');
		expect(
			new ThemeColors({ ordinal: ['#123456'], color: { light: '#000', dark: '#fff' } }).defaultColor
		).toBe('light-dark(#000, #fff)');
	});

	it('names a palette by a scheme of its own', () => {
		const theme = new ThemeColors({
			schemes: { brand: ['#111111', '#222222'] },
			ordinal: 'brand',
			sequential: 'magma'
		});
		expect(theme.scheme(THEME_SCHEME.ordinal)).toEqual({
			type: null,
			colors: ['#111111', '#222222']
		});
		expect(theme.scheme(THEME_SCHEME.sequential)).toEqual({ builtin: 'magma' });
		expect(theme.scheme('brand')).toEqual({ type: null, colors: ['#111111', '#222222'] });
	});
});

describe('page colours followed', () => {
	it('hands on one change per colour, once, however many charts report it', async () => {
		const onChange = vi.fn();
		const theme = new ThemeColors({}, onChange);
		const css = 'light-dark(#000000, #ffffff)';
		// Every chart's swatch reports what was drawn: no change.
		for (let i = 0; i < 30; i++) theme.setResolved(css, [0, 0, 0, 1]);
		await flush();
		expect(onChange).not.toHaveBeenCalled();
		// A switch to dark, reported by thirty charts, for two colours.
		for (let i = 0; i < 30; i++) {
			theme.setResolved(css, [1, 1, 1, 1]);
			theme.setResolved('var(--x, red)', [0, 0, 1, 1]);
		}
		await flush();
		expect(onChange).toHaveBeenCalledTimes(1);
		expect([...onChange.mock.calls[0][0]]).toEqual([css, 'var(--x, red)']);
	});
});

/** A GPU coordinator recording what is uploaded. */
function recordingCoordinator() {
	const palettes = new Map<number, Float32Array>();
	const ramps = new Map<number, Float32Array>();
	return {
		palettes,
		ramps,
		addAnimatedSource: () => {},
		removeAnimatedSource: () => {},
		writeColorConfig: () => {},
		writeColorConfigSlotBase: () => {},
		writeColorPalette: (slot: number, data: Float32Array) => palettes.set(slot, data),
		writeColorRamp: (slot: number, data: Float32Array) => ramps.set(slot, data),
		invalidateChart: () => {},
		scheduleTopologyUpdate: () => {},
		trackScale: () => {},
		untrackScale: () => {}
	};
}

function ordinalField(reg: ScaleRegistry, name: string, values: string[], scheme?: string) {
	reg.declareColorField(name);
	const scale = reg.getOrCreateScale(
		name,
		'color',
		{ type: 'ordinal', scheme },
		'chart-1'
	) as ColorScaleState;
	scale.setDomain(values);
	scale.setIdentity(new FieldIdentity(values));
	return scale;
}

/** What the GPU draws for each value: its rank's palette entry, as 0–255 RGB. */
function gpuColors(
	scale: ColorScaleState,
	coordinator: ReturnType<typeof recordingCoordinator>,
	values: string[]
) {
	const palette = coordinator.palettes.get(scale.gpuSlots.paletteSlot)!;
	return values.map((v) => {
		const rank = scale.slots.to[scale.identity!.ids.get(v as never)!];
		return rgb(Array.from(palette.slice(rank * 4, rank * 4 + 4)));
	});
}

describe('a theme in the colour scales', () => {
	it('with no theme, colours as before: tableau10, fields staggered across it', () => {
		const reg = new ScaleRegistry();
		const a = ordinalField(reg, 'a', ['x', 'y']);
		const b = ordinalField(reg, 'b', ['p', 'q']);
		expect(['x', 'y'].map((v) => a.getColor(v))).toEqual(schemeTableau10.slice(0, 2));
		expect(['p', 'q'].map((v) => b.getColor(v))).toEqual(schemeTableau10.slice(2, 4));
	});

	it('a theme palette is the default, and fields are staggered across it', () => {
		const palette = ['#111111', '#222222', '#333333', '#444444', '#555555'];
		const reg = new ScaleRegistry({ ordinal: palette });
		const a = ordinalField(reg, 'a', ['x', 'y']);
		const b = ordinalField(reg, 'b', ['p', 'q']);
		expect(a.colorBlockSize).toBe(2);
		expect(['x', 'y'].map((v) => a.getColor(v))).toEqual(palette.slice(0, 2));
		expect(['p', 'q'].map((v) => b.getColor(v))).toEqual(palette.slice(2, 4));
	});

	it('a named scheme colours a categorical field in turn, a numeric one as a ramp', () => {
		const reg = new ScaleRegistry({ schemes: { brand: ['#ff0000', '#0000ff'] } });
		reg.setGPUCoordinator(recordingCoordinator() as never);
		const cat = ordinalField(reg, 'c', ['x', 'y', 'z'], 'brand');
		expect(['x', 'y', 'z'].map((v) => cat.getColor(v))).toEqual(['#ff0000', '#0000ff', '#ff0000']);
		const num = reg.getOrCreateScale(
			'n',
			'color',
			{ type: 'sequential', scheme: 'brand', domain: [0, 10] },
			'chart-1'
		) as ColorScaleState;
		expect(num.isContinuous).toBe(true);
		expect(rgb(parseColorToRGBA(num.getColor(0)))).toEqual([255, 0, 0]);
		expect(rgb(parseColorToRGBA(num.getColor(10)))).toEqual([0, 0, 255]);
		expect(rgb(parseColorToRGBA(num.getColor(5)))).toEqual([128, 0, 128]);
	});

	it('a theme naming a built-in scheme draws it, and with no theme it is viridis', () => {
		const numeric = (reg: ScaleRegistry, scheme?: string) => {
			reg.setGPUCoordinator(recordingCoordinator() as never);
			return reg.getOrCreateScale(
				'n',
				'color',
				{ type: 'sequential', scheme, domain: [0, 1] },
				'chart-1'
			) as ColorScaleState;
		};
		const themed = numeric(new ScaleRegistry({ sequential: 'magma' }));
		const named = numeric(new ScaleRegistry(), 'magma');
		expect(themed.getColor(0.3)).toBe(named.getColor(0.3));
		expect(numeric(new ScaleRegistry()).getColor(0.3)).toBe(interpolateViridis(0.3));
	});

	it('a theme naming a built-in palette shares its placement with fields naming it', () => {
		const reg = new ScaleRegistry({ ordinal: 'dark2' });
		const a = ordinalField(reg, 'a', ['x', 'y']);
		const b = ordinalField(reg, 'b', ['p', 'q'], 'dark2');
		expect(a.paletteKey).toBe(b.paletteKey);
		expect(b.getColor('p')).not.toBe(a.getColor('x'));
	});

	it('follows a theme switch: the GPU palette and the legend agree before and after', async () => {
		const coordinator = recordingCoordinator();
		const reg = new ScaleRegistry({
			ordinal: { light: ['#ff0000', '#00ff00'], dark: ['#880000', '#008800'] }
		});
		reg.setGPUCoordinator(coordinator as never);
		const values = ['x', 'y'];
		const scale = ordinalField(reg, 'f', values);
		const cpu = () => values.map((v) => rgb(parseColorToRGBA(scale.getColor(v))));

		// Before a chart reports: the light branch.
		expect(cpu()).toEqual([
			[255, 0, 0],
			[0, 255, 0]
		]);
		expect(gpuColors(scale, coordinator, values)).toEqual(cpu());
		expect(scale.dynamicColors).toEqual([
			'light-dark(#ff0000, #880000)',
			'light-dark(#00ff00, #008800)'
		]);

		// The page goes dark: the charts' swatches report it.
		const version = scale._version;
		reg.themeColors.setResolved('light-dark(#ff0000, #880000)', [0x88 / 255, 0, 0, 1]);
		reg.themeColors.setResolved('light-dark(#00ff00, #008800)', [0, 0x88 / 255, 0, 1]);
		await flush();
		expect(scale._version).toBeGreaterThan(version);
		expect(cpu()).toEqual([
			[136, 0, 0],
			[0, 136, 0]
		]);
		expect(gpuColors(scale, coordinator, values)).toEqual(cpu());
	});

	it('follows a theme switch on custom ramp stops, the GPU ramp agreeing with the legend', async () => {
		const coordinator = recordingCoordinator();
		const stop = 'light-dark(#ffffff, #000000)';
		const reg = new ScaleRegistry({ sequential: [stop, '#0000ff'] });
		reg.setGPUCoordinator(coordinator as never);
		const scale = reg.getOrCreateScale(
			'n',
			'color',
			{ type: 'sequential', domain: [0, 1] },
			'chart-1'
		) as ColorScaleState;
		const ramp = () => coordinator.ramps.get(scale.gpuSlots.rampSlot)!;
		const gpuStart = () => rgb(Array.from(ramp().slice(0, 4)));

		expect(rgb(parseColorToRGBA(scale.getColor(0)))).toEqual([255, 255, 255]);
		expect(gpuStart()).toEqual([255, 255, 255]);

		reg.themeColors.setResolved(stop, [0, 0, 0, 1]);
		await flush();
		expect(rgb(parseColorToRGBA(scale.getColor(0)))).toEqual([0, 0, 0]);
		expect(gpuStart()).toEqual([0, 0, 0]);
	});

	it('resolves an rgb() built from a var(), a Tailwind channel colour', () => {
		const theme = new ThemeColors();
		const css = 'rgb(var(--brand, 10 20 30) / 1)';
		expect(theme.resolveList([css])).not.toEqual([css]);
		const reg = new ScaleRegistry({ ordinal: [css, '#ffffff'] });
		reg.setGPUCoordinator(recordingCoordinator() as never);
		const scale = ordinalField(reg, 'f', ['x']);
		expect(scale.dynamicColors).toEqual([css]);
		expect(() => scale.getColor('x')).not.toThrow();
	});

	it('a mark’s explicit range wins over the theme, and is followed too', () => {
		const reg = new ScaleRegistry({ ordinal: ['#111111'] });
		reg.declareColorField('f');
		const scale = reg.getOrCreateScale(
			'f',
			'color',
			{ type: 'ordinal', range: ['var(--a, #abcdef)'] },
			'chart-1'
		) as ColorScaleState;
		scale.setDomain(['x']);
		scale.setIdentity(new FieldIdentity(['x']));
		expect(rgb(parseColorToRGBA(scale.getColor('x')))).toEqual([0xab, 0xcd, 0xef]);
		expect(scale.dynamicColors).toEqual(['var(--a, #abcdef)']);
	});
});

describe('the null and Other colours', () => {
	it('are fjader’s grey with no theme, and the theme’s when it sets them', () => {
		const plain = new ThemeColors();
		expect(plain.nullColor).toBe('#808080');
		expect(plain.otherColor).toBe('#808080');
		const themed = new ThemeColors({
			nullColor: '#aaaaaa',
			otherColor: { light: '#111111', dark: '#eeeeee' }
		});
		expect(themed.nullColor).toBe('#aaaaaa');
		expect(themed.otherColor).toBe('light-dark(#111111, #eeeeee)');
	});

	it('colour the legend as the GPU draws them: NULL, an Other bucket, a pinned-out value', () => {
		const reg = new ScaleRegistry({ nullColor: '#ff0000', otherColor: '#0000ff' });
		reg.setGPUCoordinator(recordingCoordinator() as never);
		const scale = reg.getOrCreateScale(
			'f',
			'color',
			{ type: 'ordinal' },
			'chart-1'
		) as ColorScaleState;
		const identity = new FieldIdentity();
		identity.reset(['a', null, 'b', 'Other'], [3]);
		scale.setDomain(['a', null as unknown as string, 'b', 'Other']);
		scale.setIdentity(identity);
		expect(scale.getColor(null)).toBe('#ff0000');
		// An Other bucket's label is no value: its id is how a legend or a
		// tooltip reaches its colour.
		expect(scale.getColor('Other')).toBe('#ff0000');
		expect(scale.getColorById(3)).toBe('#0000ff');
		expect(scale.getColorById(1)).toBe('#ff0000');
		expect(scale.getColor('a')).not.toMatch(/#ff0000|#0000ff/);
		expect(scale.getColorById(0)).toBe(scale.getColor('a'));

		const pinned = reg.getOrCreateScale(
			'g',
			'color',
			{ type: 'ordinal', range: ['#00ff00'], pinnedDomain: ['a'] },
			'chart-1'
		) as ColorScaleState;
		pinned.setDomain(['a', 'c']);
		pinned.setIdentity(new FieldIdentity(['a', 'c']));
		expect(pinned.getColor('c')).toBe('#0000ff');
	});

	it('are followed through theme switches when they depend on the page', () => {
		const reg = new ScaleRegistry({ otherColor: 'light-dark(#111111, #eeeeee)' });
		reg.setGPUCoordinator(recordingCoordinator() as never);
		const scale = ordinalField(reg, 'f', ['x', 'y']);
		expect(scale.dynamicColors).toContain('light-dark(#111111, #eeeeee)');
		expect(new ScaleRegistry().themeColors.nullColor).toBe('#808080');
	});
});

describe('no value on a continuous colour scale', () => {
	it('draws the null colour for null and NaN, as the shader does, not the ramp at 0', () => {
		const reg = new ScaleRegistry({ nullColor: '#ff0000' });
		reg.setGPUCoordinator(recordingCoordinator() as never);
		const scale = reg.getOrCreateScale(
			'n',
			'color',
			{ type: 'sequential', domain: [0, 10] },
			'chart-1'
		) as ColorScaleState;
		expect(scale.getColor(null)).toBe('#ff0000');
		expect(scale.getColor(NaN)).toBe('#ff0000');
		expect(scale.getColor(0)).not.toBe('#ff0000');
	});
});
