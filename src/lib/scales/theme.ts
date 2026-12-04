// src/lib/scales/theme.ts
// An app's data colours: the theme model and its one runtime form, CSS strings.

/** A colour, or a pair for light and dark pages (CSS light-dark()). */
export type ThemeColor = string | { light: string; dark: string };

/**
 * A palette: a scheme's name (built-in or one of the theme's `schemes`), a list
 * of colours, or a light and a dark list (paired by position).
 */
export type ThemePalette =
	| string
	| readonly ThemeColor[]
	| { light: readonly string[]; dark: readonly string[] };

/**
 * An app's data colours, for initFjader({ theme }), a spec's `theme`, or a
 * notebook's fj.set_theme(). Each part is optional; what is left out comes from
 * the page's CSS (--fjader-color, --fjader-color-1..N), then fjader's defaults.
 * A mark's own colour, scheme or range wins over all of them.
 *
 * Colours are any CSS colour, light-dark() and var() included: those follow the
 * page through theme switches, as `{ light, dark }` pairs do.
 */
export interface FjaderTheme {
	/**
	 * Colour of marks given none. Defaults to --fjader-color, else the first
	 * colour of a custom ordinal palette (`ordinal`, --fjader-color-1), else
	 * fjader's blue.
	 */
	color?: ThemeColor;
	/** Categorical palette of fields given no scheme. Defaults to --fjader-color-1..N, else tableau10. */
	ordinal?: ThemePalette;
	/** Ramp of numeric fields given no scheme: a scheme's name or colour stops. Defaults to viridis. */
	sequential?: string | readonly ThemeColor[];
	/** Ramp of diverging fields given no scheme: a scheme's name or colour stops. Defaults to viridis. */
	diverging?: string | readonly ThemeColor[];
	/**
	 * Named palettes, usable wherever a scheme is (`scheme="brand"`): a
	 * categorical field takes their colours in turn, a numeric one a ramp
	 * through them.
	 */
	schemes?: Record<string, Exclude<ThemePalette, string>>;
	/**
	 * Colour of the NULL category: missing data. Defaults to
	 * --fjader-null-color, else fjader's grey.
	 */
	nullColor?: ThemeColor;
	/**
	 * Colour of the Other buckets (a topN's rest) and of categories a pinned
	 * colour domain leaves out. Defaults to --fjader-other-color, else fjader's
	 * grey.
	 */
	otherColor?: ThemeColor;
	/** Font of chart text: sets --fjader-font, which otherwise inherits the page's font. */
	font?: string;
}

/** The null and Other colour when neither the theme nor the page sets one. */
export const DEFAULT_MISSING_COLOR = '#808080';

/**
 * The scheme names fields without a scheme of their own are given: the theme's
 * defaults, resolved by ThemeColors (to a palette, a ramp, or a built-in name).
 * One name per role, so fields on the default palette share it, and their
 * colours are staggered across it (ScaleRegistry.#placeColorFields).
 */
export const THEME_SCHEME = {
	ordinal: 'theme:ordinal',
	sequential: 'theme:sequential',
	diverging: 'theme:diverging'
} as const;

/** A theme colour as one CSS string: a pair as light-dark(). */
export function themeColorCss(c: ThemeColor): string {
	return typeof c === 'string' ? c : `light-dark(${c.light}, ${c.dark})`;
}

/**
 * A palette's colours as CSS strings: pairs as light-dark(), a light and a dark
 * list paired by position (the dark one cycled if shorter).
 */
export function paletteCss(p: Exclude<ThemePalette, string>): string[] {
	if (isLightDarkLists(p)) {
		const { light, dark } = p;
		if (dark.length === 0) return [...light];
		return light.map((c, i) => `light-dark(${c}, ${dark[i % dark.length]})`);
	}
	return (p as readonly ThemeColor[]).map(themeColorCss);
}

function isLightDarkLists(
	p: Exclude<ThemePalette, string>
): p is { light: readonly string[]; dark: readonly string[] } {
	return !Array.isArray(p) && typeof p === 'object' && 'light' in p && Array.isArray(p.light);
}
