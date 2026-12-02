// src/lib/scales/color-utils.ts
// Pure utility functions for color parsing and D3 scale creation

import { color } from 'd3-color';
import type { RGBColor, HSLColor } from 'd3-color';
import {
	scaleOrdinal,
	scaleSequential,
	scaleDiverging,
	scaleSequentialLog,
	scaleSequentialSymlog,
	scaleSequentialPow,
	scaleDivergingLog,
	scaleDivergingSymlog,
	scaleDivergingPow,
	scaleLog,
	scalePow,
	scaleLinear
} from 'd3-scale';
import { ticks as linearTicks } from 'd3-array';
import type { ScaleOrdinal, ScaleSequential, ScaleDiverging } from 'd3-scale';
import {
	// Sequential single-hue
	interpolateBlues,
	interpolateGreens,
	interpolateGreys,
	interpolateOranges,
	interpolatePurples,
	interpolateReds,
	// Sequential multi-hue
	interpolateViridis,
	interpolateInferno,
	interpolateMagma,
	interpolatePlasma,
	interpolateCividis,
	interpolateTurbo,
	interpolateWarm,
	interpolateCool,
	interpolateCubehelixDefault,
	interpolateBuGn,
	interpolateBuPu,
	interpolateGnBu,
	interpolateOrRd,
	interpolatePuBuGn,
	interpolatePuBu,
	interpolatePuRd,
	interpolateRdPu,
	interpolateYlGnBu,
	interpolateYlGn,
	interpolateYlOrBr,
	interpolateYlOrRd,
	// Diverging
	interpolateBrBG,
	interpolatePRGn,
	interpolatePiYG,
	interpolatePuOr,
	interpolateRdBu,
	interpolateRdGy,
	interpolateRdYlBu,
	interpolateRdYlGn,
	interpolateSpectral,
	// Cyclical
	interpolateRainbow,
	interpolateSinebow,
	// Ordinal
	schemeCategory10,
	schemeAccent,
	schemeDark2,
	schemePaired,
	schemePastel1,
	schemePastel2,
	schemeSet1,
	schemeSet2,
	schemeSet3,
	schemeTableau10
} from 'd3-scale-chromatic';
import type { ColorScaleType } from '$lib/types';

/** RGBA tuple with values in the 0–1 range. */
export type RGBA = [number, number, number, number];

/** Default fill color for area/rect marks (steel blue). */
export const DEFAULT_FILL_COLOR: RGBA = [0.2, 0.4, 0.8, 1.0];

/** Default stroke color for dot/line marks (forest green). */
export const DEFAULT_STROKE_COLOR: RGBA = [0.13, 0.55, 0.13, 1.0];

export type Interpolator = (t: number) => string;

/**
 * Set of valid CSS named colors for constant color detection.
 * Used by MarkLifecycle to distinguish "red" (constant) from "price" (field).
 */
export const CSS_COLOR_NAMES: Set<string> = new Set([
	'aliceblue',
	'antiquewhite',
	'aqua',
	'aquamarine',
	'azure',
	'beige',
	'bisque',
	'black',
	'blanchedalmond',
	'blue',
	'blueviolet',
	'brown',
	'burlywood',
	'cadetblue',
	'chartreuse',
	'chocolate',
	'coral',
	'cornflowerblue',
	'cornsilk',
	'crimson',
	'cyan',
	'darkblue',
	'darkcyan',
	'darkgoldenrod',
	'darkgray',
	'darkgreen',
	'darkgrey',
	'darkkhaki',
	'darkmagenta',
	'darkolivegreen',
	'darkorange',
	'darkorchid',
	'darkred',
	'darksalmon',
	'darkseagreen',
	'darkslateblue',
	'darkslategray',
	'darkslategrey',
	'darkturquoise',
	'darkviolet',
	'deeppink',
	'deepskyblue',
	'dimgray',
	'dimgrey',
	'dodgerblue',
	'firebrick',
	'floralwhite',
	'forestgreen',
	'fuchsia',
	'gainsboro',
	'ghostwhite',
	'gold',
	'goldenrod',
	'gray',
	'green',
	'greenyellow',
	'grey',
	'honeydew',
	'hotpink',
	'indianred',
	'indigo',
	'ivory',
	'khaki',
	'lavender',
	'lavenderblush',
	'lawngreen',
	'lemonchiffon',
	'lightblue',
	'lightcoral',
	'lightcyan',
	'lightgoldenrodyellow',
	'lightgray',
	'lightgreen',
	'lightgrey',
	'lightpink',
	'lightsalmon',
	'lightseagreen',
	'lightskyblue',
	'lightslategray',
	'lightslategrey',
	'lightsteelblue',
	'lightyellow',
	'lime',
	'limegreen',
	'linen',
	'magenta',
	'maroon',
	'mediumaquamarine',
	'mediumblue',
	'mediumorchid',
	'mediumpurple',
	'mediumseagreen',
	'mediumslateblue',
	'mediumspringgreen',
	'mediumturquoise',
	'mediumvioletred',
	'midnightblue',
	'mintcream',
	'mistyrose',
	'moccasin',
	'navajowhite',
	'navy',
	'oldlace',
	'olive',
	'olivedrab',
	'orange',
	'orangered',
	'orchid',
	'palegoldenrod',
	'palegreen',
	'paleturquoise',
	'palevioletred',
	'papayawhip',
	'peachpuff',
	'peru',
	'pink',
	'plum',
	'powderblue',
	'purple',
	'rebeccapurple',
	'red',
	'rosybrown',
	'royalblue',
	'saddlebrown',
	'salmon',
	'sandybrown',
	'seagreen',
	'seashell',
	'sienna',
	'silver',
	'skyblue',
	'slateblue',
	'slategray',
	'slategrey',
	'snow',
	'springgreen',
	'steelblue',
	'tan',
	'teal',
	'thistle',
	'tomato',
	'turquoise',
	'violet',
	'wheat',
	'white',
	'whitesmoke',
	'yellow',
	'yellowgreen',
	'transparent'
]);

// Pre-compiled regex for RGB parsing
const RGB_REGEX =
	/rgba?\(\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)/;

/**
 * Parse any CSS color string to [r, g, b, a] array with values 0-1.
 * Supports: hex (#rgb, #rrggbb, #rrggbbaa), rgb(), rgba(), hsl(), hsla(), named colors.
 */
export function parseColorToRGBA(colorStr: string): RGBA {
	if (!colorStr || typeof colorStr !== 'string') {
		return [0, 0, 0, 1]; // Default to black
	}

	const trimmed = colorStr.trim().toLowerCase();

	// Colours only the page can resolve, read without one (SSR, tests, before a
	// chart has mounted): light-dark() as its light branch, var() as its
	// fallback. A chart resolves them through the page (ThemeColors).
	if (trimmed.startsWith('light-dark(')) {
		const args = cssFunctionArgs(trimmed, 'light-dark');
		if (args?.length === 2) return parseColorToRGBA(args[0]);
	}
	if (trimmed.startsWith('var(')) {
		const args = cssFunctionArgs(trimmed, 'var');
		return args && args.length > 1 ? parseColorToRGBA(args.slice(1).join(',')) : [0, 0, 0, 1];
	}
	if (trimmed === 'currentcolor') return [0, 0, 0, 1];

	// Handle hex colors
	if (trimmed.startsWith('#')) {
		return parseHexColor(trimmed);
	}

	// Handle rgb/rgba
	if (trimmed.startsWith('rgb')) {
		return parseRGBColor(trimmed);
	}

	// Handle hsl/hsla and named colors using D3
	const d3Color = color(trimmed) as RGBColor | HSLColor | null;
	if (d3Color) {
		const rgb = d3Color.rgb();
		return [rgb.r / 255, rgb.g / 255, rgb.b / 255, rgb.opacity];
	}

	// What d3 does not parse (oklch(), lab(), color-mix(), a computed style in
	// a wide-gamut space): drawn by the browser into one sRGB pixel.
	const drawn = rasterizeColor(trimmed);
	if (drawn) return drawn;

	// Fallback to black
	console.warn(`Unable to parse color: ${colorStr}`);
	return [0, 0, 0, 1];
}

/**
 * The top-level, comma-separated arguments of the CSS function call `css` to
 * `name` (`light-dark(a, rgb(1, 2, 3))` gives `['a', 'rgb(1, 2, 3)']`), or
 * null when `css` is not one.
 */
export function cssFunctionArgs(css: string, name: string): string[] | null {
	const s = css.trim();
	if (s.slice(0, name.length + 1).toLowerCase() !== `${name}(` || !s.endsWith(')')) return null;
	const inner = s.slice(name.length + 1, -1);
	const args: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (ch === '(') depth++;
		else if (ch === ')') depth--;
		else if (ch === ',' && depth === 0) {
			args.push(inner.slice(start, i).trim());
			start = i + 1;
		}
	}
	args.push(inner.slice(start).trim());
	return args;
}

let rasterContext: OffscreenCanvasRenderingContext2D | null | undefined;
const rasterCache = new Map<string, RGBA>();
const RASTER_CACHE_MAX = 256;
/** A fill no colour string is likely to name: one that did not parse leaves it set. */
const RASTER_SENTINEL = '#010203';

/** `css` drawn by the browser into one sRGB pixel, or null where there is none to draw it. */
function rasterizeColor(css: string): RGBA | null {
	if (rasterContext === undefined) {
		rasterContext =
			typeof OffscreenCanvas === 'undefined'
				? null
				: new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
	}
	const ctx = rasterContext;
	if (!ctx) return null;
	const cached = rasterCache.get(css);
	if (cached) return cached;
	ctx.fillStyle = RASTER_SENTINEL;
	ctx.fillStyle = css;
	if (ctx.fillStyle === RASTER_SENTINEL) return null;
	ctx.clearRect(0, 0, 1, 1);
	ctx.fillRect(0, 0, 1, 1);
	const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
	const rgba: RGBA = [r / 255, g / 255, b / 255, a / 255];
	if (rasterCache.size >= RASTER_CACHE_MAX) rasterCache.clear();
	rasterCache.set(css, rgba);
	return rgba;
}

/** `rgba` as a CSS colour string any parser reads (d3, the DOM, this file). */
export function rgbaToCss(rgba: Readonly<RGBA>): string {
	const [r, g, b, a] = rgba;
	return `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`;
}

/**
 * Parse hex color string to RGBA array.
 */
function parseHexColor(hex: string): RGBA {
	// Remove #
	let h = hex.slice(1);

	// Expand shorthand (#rgb → #rrggbb, #rgba → #rrggbbaa)
	if (h.length === 3) {
		h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
	} else if (h.length === 4) {
		h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
	}

	const r = parseInt(h.slice(0, 2), 16) / 255;
	const g = parseInt(h.slice(2, 4), 16) / 255;
	const b = parseInt(h.slice(4, 6), 16) / 255;
	const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;

	return [r, g, b, a];
}

/**
 * Parse rgb() or rgba() color string to RGBA array.
 */
function parseRGBColor(rgb: string): RGBA {
	const match = rgb.match(RGB_REGEX);

	if (!match) {
		return [0, 0, 0, 1];
	}

	const parseComponent = (val: string): number => {
		if (val.endsWith('%')) {
			return parseFloat(val) / 100;
		}
		return parseFloat(val) / 255;
	};

	const parseAlpha = (val: string | undefined): number => {
		if (!val) return 1;
		if (val.endsWith('%')) {
			return parseFloat(val) / 100;
		}
		return parseFloat(val);
	};

	return [
		parseComponent(match[1]),
		parseComponent(match[2]),
		parseComponent(match[3]),
		parseAlpha(match[4])
	];
}

/**
 * D3 color scheme mappings.
 */
const SEQUENTIAL_SCHEMES: Record<string, Interpolator> = {
	// Single-hue
	blues: interpolateBlues,
	greens: interpolateGreens,
	greys: interpolateGreys,
	oranges: interpolateOranges,
	purples: interpolatePurples,
	reds: interpolateReds,

	// Multi-hue
	viridis: interpolateViridis,
	inferno: interpolateInferno,
	magma: interpolateMagma,
	plasma: interpolatePlasma,
	cividis: interpolateCividis,
	turbo: interpolateTurbo,
	warm: interpolateWarm,
	cool: interpolateCool,
	cubehelixdefault: interpolateCubehelixDefault,

	// Multi-hue sequential
	bugn: interpolateBuGn,
	bupu: interpolateBuPu,
	gnbu: interpolateGnBu,
	orrd: interpolateOrRd,
	pubugn: interpolatePuBuGn,
	pubu: interpolatePuBu,
	purd: interpolatePuRd,
	rdpu: interpolateRdPu,
	ylgnbu: interpolateYlGnBu,
	ylgn: interpolateYlGn,
	ylorbr: interpolateYlOrBr,
	ylorrd: interpolateYlOrRd
};

const DIVERGING_SCHEMES: Record<string, Interpolator> = {
	brbg: interpolateBrBG,
	prgn: interpolatePRGn,
	piyg: interpolatePiYG,
	puor: interpolatePuOr,
	rdbu: interpolateRdBu,
	rdgy: interpolateRdGy,
	rdylbu: interpolateRdYlBu,
	rdylgn: interpolateRdYlGn,
	spectral: interpolateSpectral,
	// Observable Plot's reversed pairs: blue low, red high (an anomaly).
	burd: (t: number) => interpolateRdBu(1 - t),
	buylrd: (t: number) => interpolateRdYlBu(1 - t)
};

const CYCLICAL_SCHEMES: Record<string, Interpolator> = {
	rainbow: interpolateRainbow,
	sinebow: interpolateSinebow
};

const ORDINAL_SCHEMES: Record<string, readonly string[]> = {
	category10: schemeCategory10,
	accent: schemeAccent,
	dark2: schemeDark2,
	paired: schemePaired,
	pastel1: schemePastel1,
	pastel2: schemePastel2,
	set1: schemeSet1,
	set2: schemeSet2,
	set3: schemeSet3,
	tableau10: schemeTableau10
};

/**
 * Get the interpolator function for a scheme name.
 * Returns null if scheme is ordinal (discrete colors, not interpolatable).
 */
export function getInterpolator(scheme: string): Interpolator | null {
	const key = scheme.toLowerCase();
	return SEQUENTIAL_SCHEMES[key] || DIVERGING_SCHEMES[key] || CYCLICAL_SCHEMES[key] || null;
}

/**
 * Get the color array for an ordinal scheme.
 */
export function getOrdinalColors(scheme: string): readonly string[] | null {
	const key = scheme.toLowerCase();
	return ORDINAL_SCHEMES[key] || null;
}

/**
 * All available scheme names, grouped by type.
 */
export function getAllSchemeNames(): {
	ordinal: string[];
	sequential: string[];
	diverging: string[];
	cyclical: string[];
} {
	return {
		ordinal: Object.keys(ORDINAL_SCHEMES),
		sequential: Object.keys(SEQUENTIAL_SCHEMES),
		diverging: Object.keys(DIVERGING_SCHEMES),
		cyclical: Object.keys(CYCLICAL_SCHEMES)
	};
}

/**
 * A sequential, diverging or cyclical scheme as `n` categorical colours, for a
 * categorical field given one (`scheme: 'blues'` on levels): sampled at
 * (i + 1) / (n + 1), so the near-white and near-black ends of a sequential
 * ramp are left out and the colours stay apart. Null for a scheme with no
 * interpolator (a categorical palette, an unknown name).
 */
export function sampleSchemeColors(scheme: string, n: number): string[] | null {
	const interpolator = getInterpolator(scheme);
	return interpolator ? sampleInterpolator(interpolator, n) : null;
}

/** `n` colours sampled from `interpolator`, as sampleSchemeColors samples a scheme. */
export function sampleInterpolator(interpolator: Interpolator, n: number): string[] {
	const k = Math.max(1, n);
	return Array.from({ length: k }, (_, i) => interpolator((i + 1) / (k + 1)));
}

/**
 * A ramp through `stops`, evenly spaced and interpolated in RGB (d3's default),
 * for a custom continuous scheme. The stops must be colours d3 parses: a
 * theme's are resolved first (ThemeColors).
 */
export function interpolateStops(stops: readonly string[]): Interpolator {
	if (stops.length === 0) return interpolateViridis;
	if (stops.length === 1) return () => stops[0];
	const last = stops.length - 1;
	const ramp = scaleLinear<string>()
		.domain(stops.map((_, i) => i / last))
		.range(stops as string[])
		.clamp(true);
	return (t: number) => ramp(t);
}

export function getSchemeType(
	scheme: string
): 'ordinal' | 'sequential' | 'diverging' | 'cyclical' | null {
	const key = scheme.toLowerCase();
	if (ORDINAL_SCHEMES[key]) return 'ordinal';
	if (SEQUENTIAL_SCHEMES[key]) return 'sequential';
	if (DIVERGING_SCHEMES[key]) return 'diverging';
	if (CYCLICAL_SCHEMES[key]) return 'cyclical';
	return null;
}

/** A D3 scale that maps numeric input to color strings and exposes its domain. */
interface GradientScale {
	(value: number): string;
	domain(): number[];
}

/**
 * Bake a configured D3 scale into a GPU-ready Float32Array.
 * This ensures domain asymmetry, midpoints, and clamping are correctly baked in.
 *
 * The scale's domain logic is preserved: for diverging scales with asymmetric
 * domains (e.g., [-10, 0, 100]), the midpoint color will appear at the correct
 * texture coordinate.
 */
export function bakeGradient(d3Scale: GradientScale, steps: number = 256): Float32Array {
	const result = new Float32Array(steps * 4);

	// Get the input domain from the scale itself
	const domain = d3Scale.domain();
	const min = domain[0];
	const max = domain[domain.length - 1];

	for (let i = 0; i < steps; i++) {
		// Map texture coordinate (0..1) back to data domain
		const t = i / (steps - 1);
		const value = min + t * (max - min);

		// Pass data value through d3Scale - this handles diverging logic, midpoints, etc.
		const c = color(d3Scale(value))!.rgb();

		const idx = i * 4;
		result[idx] = c.r / 255;
		result[idx + 1] = c.g / 255;
		result[idx + 2] = c.b / 255;
		result[idx + 3] = c.opacity;
	}

	return result;
}

/**
 * Bake a raw interpolator into a GPU-ready Float32Array.
 * Unlike bakeGradient, this produces a linearly-spaced ramp in interpolator
 * space — the GPU shader is responsible for the domain transform (log, symlog,
 * sqrt, pow) before indexing into this ramp.
 */
export function bakeInterpolator(interpolator: Interpolator, steps: number = 256): Float32Array {
	const result = new Float32Array(steps * 4);

	for (let i = 0; i < steps; i++) {
		const t = i / (steps - 1);
		const c = color(interpolator(t))!.rgb();

		const idx = i * 4;
		result[idx] = c.r / 255;
		result[idx + 1] = c.g / 255;
		result[idx + 2] = c.b / 255;
		result[idx + 3] = c.opacity;
	}

	return result;
}

interface BakePaletteOptions {
	reverse?: boolean;
}

/**
 * Bake an ordinal palette into a Float32Array for GPU upload.
 * Pads to exactly 32 colors (max palette size).
 */
export function bakePalette(
	schemeOrColors: string | readonly string[],
	options: BakePaletteOptions = {}
): Float32Array {
	const maxColors = 32;
	const result = new Float32Array(maxColors * 4);
	const { reverse = false } = options;

	let colors: readonly string[];
	if (typeof schemeOrColors === 'string') {
		const looked = getOrdinalColors(schemeOrColors);
		if (!looked) {
			console.warn(`Unknown ordinal scheme: ${schemeOrColors}, falling back to tableau10`);
			colors = schemeTableau10;
		} else {
			colors = looked;
		}
	} else if (schemeOrColors.length === 0) {
		// No colours (an unknown scheme a scale resolved to none): as an unknown name.
		console.warn('Empty palette, falling back to tableau10');
		colors = schemeTableau10;
	} else {
		colors = schemeOrColors;
	}

	if (reverse) {
		colors = [...colors].reverse();
	}

	// Fill palette, cycling if needed for indices beyond color count
	for (let i = 0; i < maxColors; i++) {
		const c = color(colors[i % colors.length])!.rgb();
		const idx = i * 4;
		result[idx] = c.r / 255;
		result[idx + 1] = c.g / 255;
		result[idx + 2] = c.b / 255;
		result[idx + 3] = c.opacity;
	}

	return result;
}

export type D3ColorScale =
	| ScaleOrdinal<string, string>
	| ScaleSequential<string>
	| ScaleDiverging<string>;

interface CreateD3ScaleOptions {
	reverse?: boolean;
	midpoint?: number;
	transform?: ColorScaleType;
	constant?: number;
	exponent?: number;
}

/**
 * Create a D3 scale for a color scheme.
 * Used for legends, CPU-side color lookups, AND as input to bakeGradient.
 *
 * When `transform` is log/symlog/sqrt/pow, the returned D3 scale applies
 * the transform internally (using scaleSequentialLog etc.), so CPU-side
 * lookups (legends, tooltips) are correct.
 */
export function createD3Scale(
	scheme: string,
	domain: number[],
	options: CreateD3ScaleOptions = {}
): D3ColorScale {
	const schemeType = getSchemeType(scheme);
	const { reverse = false } = options;

	if (schemeType === 'ordinal') {
		let colors = getOrdinalColors(scheme)!;
		if (reverse) colors = [...colors].reverse();
		return scaleOrdinal<string, string>()
			.domain(domain.map(String))
			.range(colors as string[]);
	}

	// Get interpolator, handle reverse
	let interpolator = getInterpolator(scheme);
	if (!interpolator) {
		console.warn(`Unknown scheme: ${scheme}, falling back to viridis`);
		interpolator = interpolateViridis;
	}

	if (reverse) {
		const original = interpolator;
		interpolator = (t: number) => original(1 - t);
	}

	return createInterpolatorScale(interpolator, schemeType === 'diverging', domain, options);
}

/**
 * A continuous D3 colour scale over `interpolator`, already reversed if it is
 * to be: createD3Scale for a scheme by name, and a scale on a custom ramp
 * (interpolateStops), which has no name to look up.
 */
export function createInterpolatorScale(
	interpolator: Interpolator,
	diverging: boolean,
	domain: number[],
	options: Omit<CreateD3ScaleOptions, 'reverse'> = {}
): ScaleSequential<string> | ScaleDiverging<string> {
	const { midpoint, transform, constant = 1, exponent = 1 } = options;
	const [min, max] = [domain[0], domain[domain.length - 1]];

	// Diverging scales use scaleDiverging with 3-point domain
	if (diverging) {
		const mid = midpoint ?? (min + max) / 2;
		return createDivergingScale(interpolator, [min, mid, max], transform, constant, exponent);
	}

	// Sequential and cyclical
	return createSequentialScale(interpolator, [min, max], transform, constant, exponent);
}

// D3's type definitions for scaleSequentialPow/Symlog and scaleDivergingPow/Symlog
// return ScaleSequential/ScaleDiverging without .exponent()/.constant() methods,
// even though the runtime objects support them. These types add the missing method.
type WithConstant<S> = S & { constant(constant: number): S };
type WithExponent<S> = S & { exponent(exponent: number): S };

/** Create a sequential (or cyclical) D3 scale, optionally with a non-linear transform. */
function createSequentialScale(
	interpolator: Interpolator,
	domain: [number, number],
	transform?: ColorScaleType,
	constant?: number,
	exponent?: number
): ScaleSequential<string> {
	switch (transform) {
		case 'log':
			return scaleSequentialLog(interpolator).domain(domain);
		case 'symlog':
			return (
				scaleSequentialSymlog(interpolator).domain(domain) as WithConstant<ScaleSequential<string>>
			).constant(constant ?? 1);
		case 'sqrt':
			return (
				scaleSequentialPow(interpolator).domain(domain) as WithExponent<ScaleSequential<string>>
			).exponent(0.5);
		case 'pow':
			return (
				scaleSequentialPow(interpolator).domain(domain) as WithExponent<ScaleSequential<string>>
			).exponent(exponent ?? 1);
		default:
			return scaleSequential(interpolator).domain(domain);
	}
}

/** Create a diverging D3 scale, optionally with a non-linear transform. */
function createDivergingScale(
	interpolator: Interpolator,
	domain: [number, number, number],
	transform?: ColorScaleType,
	constant?: number,
	exponent?: number
): ScaleDiverging<string> {
	switch (transform) {
		case 'log':
			return scaleDivergingLog(interpolator).domain(domain);
		case 'symlog':
			return (
				scaleDivergingSymlog(interpolator).domain(domain) as WithConstant<ScaleDiverging<string>>
			).constant(constant ?? 1);
		case 'sqrt':
			return (
				scaleDivergingPow(interpolator).domain(domain) as WithExponent<ScaleDiverging<string>>
			).exponent(0.5);
		case 'pow':
			return (
				scaleDivergingPow(interpolator).domain(domain) as WithExponent<ScaleDiverging<string>>
			).exponent(exponent ?? 1);
		default:
			return scaleDiverging(interpolator).domain(domain);
	}
}

/**
 * Check if a string looks like a color value (constant) vs a field name.
 */
export function isColorConstant(value: string): boolean {
	if (!value || typeof value !== 'string') return false;

	const trimmed = value.trim().toLowerCase();

	// Hex color
	if (trimmed.startsWith('#')) return true;

	// RGB/RGBA/HSL/HSLA
	if (trimmed.startsWith('rgb') || trimmed.startsWith('hsl')) return true;

	// Named CSS color
	if (CSS_COLOR_NAMES.has(trimmed)) return true;

	// CSS colour functions: var(), light-dark(), the modern colour spaces
	if (CSS_COLOR_FUNCTIONS.some((f) => trimmed.startsWith(f))) return true;

	return trimmed === 'currentcolor';
}

/** CSS colour functions a colour prop may hold, beyond rgb() and hsl(). */
const CSS_COLOR_FUNCTIONS = [
	'var(',
	'light-dark(',
	'oklch(',
	'oklab(',
	'lab(',
	'lch(',
	'hwb(',
	'color(',
	'color-mix('
];

/**
 * Whether colour `css` depends on the page it is used in: a custom property
 * (var()), a light-dark() pair, currentColor. Its value is resolved there, and
 * followed through theme switches (ThemeColors), where a static colour is
 * parsed once.
 */
export function isDynamicCssColor(css: string): boolean {
	const s = css.trim().toLowerCase();
	return s.includes('var(') || s.includes('light-dark(') || s.includes('currentcolor');
}

// ---------------------------------------------------------------------------
// Color scale transform helpers
// ---------------------------------------------------------------------------

/** ColorScaleType values that imply a non-linear normalization transform. */
const TRANSFORM_TYPES = new Set(['log', 'symlog', 'sqrt', 'pow']);

/** Whether a ColorScaleType is a non-linear transform (vs a scheme rendering type). */
export function isTransformType(type: ColorScaleType | string): boolean {
	return TRANSFORM_TYPES.has(type);
}

/**
 * Resolve a user-facing ColorScaleType into the two internal concepts:
 *   renderType — controls ramp vs palette and cyclical wrapping (always one of the 4 base types)
 *   transformType — controls the normalization math on the GPU
 *
 * When the user specifies a transform type (log/symlog/sqrt/pow), the render
 * type is inferred from the scheme name.  When the user specifies a base type
 * (sequential/diverging/cyclical/ordinal), the transform is linear.
 */
type RenderType = 'ordinal' | 'sequential' | 'diverging' | 'cyclical';
type TransformType = 'linear' | 'log' | 'symlog' | 'sqrt' | 'pow';

export function resolveColorScaleTypes(
	scaleType: ColorScaleType,
	scheme: string,
	/** The scheme's type, for a name getSchemeType does not know (a theme's). */
	schemeType: RenderType | null = getSchemeType(scheme)
): { renderType: RenderType; transformType: TransformType } {
	if (
		scaleType === 'log' ||
		scaleType === 'symlog' ||
		scaleType === 'sqrt' ||
		scaleType === 'pow'
	) {
		// Transform type — infer render type from the scheme
		const inferred = schemeType;
		return {
			renderType: inferred || 'sequential',
			transformType: scaleType
		};
	}
	// Base type — no transform
	return { renderType: scaleType, transformType: 'linear' };
}

/**
 * Get the (possibly reversed) interpolator for a scheme.
 * Returns null for ordinal schemes.
 */
export function getResolvedInterpolator(scheme: string, reverse: boolean): Interpolator | null {
	let interpolator = getInterpolator(scheme);
	if (!interpolator) return null;
	if (reverse) {
		const orig = interpolator;
		interpolator = (t: number) => orig(1 - t);
	}
	return interpolator;
}

/** GPU integer constant for a color transform type. */
export function transformTypeToGPU(type: 'linear' | 'log' | 'symlog' | 'sqrt' | 'pow'): number {
	switch (type) {
		case 'linear':
			return 0;
		case 'log':
			return 1;
		case 'symlog':
			return 2;
		case 'sqrt':
			return 3;
		case 'pow':
			return 4;
	}
}

/** CPU-side transform functions matching the GPU shader's applyColorTransform. */
export function applyTransform(
	value: number,
	type: 'linear' | 'log' | 'symlog' | 'sqrt' | 'pow',
	param: number
): number {
	switch (type) {
		case 'log':
			return Math.log(Math.max(value, 1e-38));
		case 'symlog':
			return Math.sign(value) * Math.log1p(Math.abs(value / param));
		case 'sqrt':
			return Math.sign(value) * Math.sqrt(Math.abs(value));
		case 'pow':
			return Math.sign(value) * Math.pow(Math.abs(value), param);
		default:
			return value;
	}
}

// ---------------------------------------------------------------------------
// Transform-aware tick generation for color legends
// ---------------------------------------------------------------------------

const LOG_CLAMP = 1e-6;

/**
 * Generate ticks appropriate for a color scale's transform type.
 * Results are hard-limited to `count` entries to prevent label overlap
 * in compact legend bars.
 *
 * - log: powers of 10 only (sub-decade ticks filtered out)
 * - symlog: powers of 10 for each half ± zero
 * - sqrt/pow: d3 pow scale ticks
 * - linear: d3-array linear ticks
 */
export function colorScaleTicks(
	lo: number,
	hi: number,
	count: number,
	transformType: TransformType,
	constant: number = 1,
	exponent: number = 1
): number[] {
	switch (transformType) {
		case 'log':
			return scaleLog()
				.domain([Math.max(lo, LOG_CLAMP), Math.max(hi, LOG_CLAMP)])
				.ticks();

		case 'symlog':
			return symlogTicks(lo, hi, constant);

		case 'sqrt':
			return scalePow().exponent(0.5).domain([lo, hi]).ticks(count);

		case 'pow':
			return scalePow().exponent(exponent).domain([lo, hi]).ticks(count);

		default:
			return linearTicks(lo, hi, count);
	}
}

/** Symlog ticks: D3 log ticks for each half, plus zero if the domain spans it. */
function symlogTicks(lo: number, hi: number, constant: number): number[] {
	const result: number[] = [];
	if (lo <= 0 && hi >= 0) result.push(0);

	if (hi > constant) {
		const posLo = Math.max(constant, lo > 0 ? lo : constant);
		for (const t of scaleLog().domain([posLo, hi]).ticks()) {
			if (t > 0 && t >= lo && t <= hi) result.push(t);
		}
	}

	if (lo < -constant) {
		const negHi = Math.max(constant, hi < 0 ? -hi : constant);
		for (const t of scaleLog().domain([negHi, -lo]).ticks()) {
			if (t > 0 && -t >= lo && -t <= hi) result.push(-t);
		}
	}

	return [...new Set(result)].sort((a, b) => a - b);
}
