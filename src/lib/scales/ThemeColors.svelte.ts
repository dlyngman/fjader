// src/lib/scales/ThemeColors.svelte.ts
// A registry's theme: its default palettes and the page colours they resolve to.

import {
	CSS_COLOR_NAMES,
	isDynamicCssColor,
	parseColorToRGBA,
	rgbaToCss,
	type RGBA
} from './color-utils';
import {
	DEFAULT_MISSING_COLOR,
	THEME_SCHEME,
	paletteCss,
	themeColorCss,
	type FjaderTheme
} from './theme';

/** What a scheme name stands for: a built-in scheme, or a theme's colours (CSS strings). */
export type SchemeSource =
	| { builtin: string }
	| {
			/** null: a named palette, a categorical field's colours or a numeric one's ramp. */
			type: 'ordinal' | 'sequential' | 'diverging' | null;
			colors: readonly string[];
	  };

/** Palette slots read from the page, at most: --fjader-color-1 to --fjader-color-32. */
const MAX_CSS_SLOTS = 32;

/** Called with the CSS colours that now resolve differently, or null when the palettes changed. */
type OnChange = (changed: ReadonlySet<string> | null) => void;

/**
 * The theme a ScaleRegistry draws with: the app's (initFjader's or a spec's),
 * then the page's CSS custom properties, then fjader's defaults.
 *
 * It also resolves the colours that depend on the page (light-dark(), var()):
 * through a probe element in the first chart mounted, then as the charts'
 * text atlases report them (TextAtlas.watchColor, from MarkColor), so a theme
 * switch reaches palettes, ramps and legends with no media-query listener.
 * Reports come from every chart showing a colour, so the same change arrives
 * once per chart: an unchanged colour is ignored, and the changes of one
 * paint are handed on together, once (`setResolved`).
 */
export class ThemeColors {
	readonly #theme: FjaderTheme;
	readonly #schemes = new Map<string, SchemeSource>();
	readonly #ordinal: SchemeSource | null;
	readonly #sequential: SchemeSource;
	readonly #diverging: SchemeSource;
	readonly #onChange: OnChange;

	/** The page's palette (var(--fjader-color-k) per slot it defines), read from the first chart's root. */
	#cssPalette = $state.raw<SchemeSource | null>(null);
	/** var(--fjader-color), if the page defines it. */
	#cssColor = $state<string | null>(null);
	/** var(--fjader-null-color) and var(--fjader-other-color), if the page defines them. */
	#cssNull = $state<string | null>(null);
	#cssOther = $state<string | null>(null);

	/** Probes of mounted charts, the first resolving: one that unmounts hands over to the next. */
	#probes: HTMLElement[] = [];
	/** Dynamic colours as last resolved: the page's value, and as a string d3 parses. */
	readonly #resolved = new Map<string, { rgba: RGBA; css: string }>();
	#changed = new Set<string>();
	#flushQueued = false;

	constructor(theme: FjaderTheme = {}, onChange: OnChange = () => {}) {
		this.#theme = theme;
		this.#onChange = onChange;
		for (const [name, palette] of Object.entries(theme.schemes ?? {})) {
			this.#schemes.set(name, { type: null, colors: paletteCss(palette) });
		}
		const { ordinal, sequential, diverging } = theme;
		this.#ordinal =
			ordinal == null
				? null
				: typeof ordinal === 'string'
					? this.#named(ordinal)
					: { type: 'ordinal', colors: paletteCss(ordinal) };
		this.#sequential = this.#ramp(sequential, 'sequential');
		this.#diverging = this.#ramp(diverging, 'diverging');
	}

	#ramp(ramp: FjaderTheme['sequential'], type: 'sequential' | 'diverging'): SchemeSource {
		if (ramp == null) return { builtin: 'viridis' };
		if (typeof ramp === 'string') return this.#named(ramp);
		return { type, colors: ramp.map(themeColorCss) };
	}

	/** A name in the theme's schemes, else a built-in one. */
	#named(name: string): SchemeSource {
		return this.#schemes.get(name) ?? { builtin: name };
	}

	/** The font chart text is set in, if the theme names one. */
	get font(): string | undefined {
		return this.#theme.font;
	}

	/**
	 * What scheme `name` stands for, when it is a theme's (THEME_SCHEME, or one
	 * of the theme's `schemes`); null for any other name, a built-in one.
	 * Reactive: the page's palette is read when the first chart mounts.
	 */
	scheme(name: string): SchemeSource | null {
		switch (name) {
			case THEME_SCHEME.ordinal:
				return this.#ordinal ?? this.#cssPalette ?? DEFAULT_ORDINAL;
			case THEME_SCHEME.sequential:
				return this.#sequential;
			case THEME_SCHEME.diverging:
				return this.#diverging;
			default:
				return this.#schemes.get(name) ?? null;
		}
	}

	/**
	 * The colour of marks given none, as CSS: the theme's, the page's
	 * --fjader-color, else the first colour of a custom categorical palette.
	 * Null for fjader's own default, so an app with no theme draws as before.
	 */
	get defaultColor(): string | null {
		if (this.#theme.color != null) return themeColorCss(this.#theme.color);
		if (this.#cssColor) return this.#cssColor;
		const ordinal = this.scheme(THEME_SCHEME.ordinal)!;
		return 'colors' in ordinal && ordinal.colors.length > 0 ? ordinal.colors[0] : null;
	}

	/**
	 * The colour of the NULL category, as CSS: the theme's, the page's
	 * --fjader-null-color, else fjader's grey. The GPU's frame uniform and the
	 * legend both read it, so they agree. Reactive.
	 */
	get nullColor(): string {
		if (this.#theme.nullColor != null) return themeColorCss(this.#theme.nullColor);
		return this.#cssNull ?? DEFAULT_MISSING_COLOR;
	}

	/**
	 * The colour of the Other buckets and of categories a pinned domain leaves
	 * out, as CSS: the theme's, the page's --fjader-other-color, else fjader's
	 * grey. Reactive.
	 */
	get otherColor(): string {
		if (this.#theme.otherColor != null) return themeColorCss(this.#theme.otherColor);
		return this.#cssOther ?? DEFAULT_MISSING_COLOR;
	}

	/**
	 * Resolve page colours through `probe` (a hidden element in a chart) while
	 * it is the first attached, and read the page's palette from it. Returns the
	 * detach, for when its chart unmounts.
	 */
	attachProbe(probe: HTMLElement): () => void {
		this.#probes.push(probe);
		if (this.#probes.length === 1) this.#useProbe();
		return () => {
			const i = this.#probes.indexOf(probe);
			if (i < 0) return;
			this.#probes.splice(i, 1);
			if (i === 0) this.#useProbe();
		};
	}

	/** The first probe took over: read the palette, and resolve what is in use again. */
	#useProbe(): void {
		const probe = this.#probes[0];
		if (!probe) return;
		this.#discover(probe);
		for (const css of this.#resolved.keys()) this.setResolved(css, this.#probe(css, probe));
	}

	/**
	 * The page's palette: --fjader-color-1, -2, … up to the first it leaves
	 * empty, and --fjader-color. The slots are followed as var() colours, so a
	 * theme that redefines them is followed too; how many there are is read
	 * here, once per probe.
	 */
	#discover(probe: HTMLElement): void {
		const style = getComputedStyle(probe);
		const slots: string[] = [];
		for (let k = 1; k <= MAX_CSS_SLOTS; k++) {
			if (style.getPropertyValue(`--fjader-color-${k}`).trim() === '') break;
			slots.push(`var(--fjader-color-${k})`);
		}
		const color = style.getPropertyValue('--fjader-color').trim() ? 'var(--fjader-color)' : null;
		const nullColor = style.getPropertyValue('--fjader-null-color').trim()
			? 'var(--fjader-null-color)'
			: null;
		const otherColor = style.getPropertyValue('--fjader-other-color').trim()
			? 'var(--fjader-other-color)'
			: null;
		const current = this.#cssPalette;
		const samePalette =
			current !== null && 'colors' in current
				? current.colors.length === slots.length
				: slots.length === 0;
		if (
			samePalette &&
			color === this.#cssColor &&
			nullColor === this.#cssNull &&
			otherColor === this.#cssOther
		) {
			return;
		}
		this.#cssPalette = slots.length > 0 ? { type: 'ordinal', colors: slots } : null;
		this.#cssColor = color;
		this.#cssNull = nullColor;
		this.#cssOther = otherColor;
		// Only the default palette changed, but which scales read it is cheap to
		// find again: hand on everything.
		this.#changed.clear();
		this.#queueFlush(true);
	}

	/** `css` as the probe's page computes it. */
	#probe(css: string, probe: HTMLElement): RGBA {
		probe.style.color = '';
		probe.style.color = css;
		// An invalid colour leaves the property unset: the probe's inherited one.
		return parseColorToRGBA(getComputedStyle(probe).color);
	}

	/**
	 * `css` resolved where the first chart is: light-dark() to the branch of
	 * its color-scheme, var() to the property's value. Without a mounted chart
	 * (SSR, tests), the light branch or the var() fallback (parseColorToRGBA).
	 */
	resolveRGBA(css: string): RGBA {
		if (!isDynamicCssColor(css)) return parseColorToRGBA(css);
		const known = this.#resolved.get(css);
		if (known) return known.rgba;
		const probe = this.#probes[0];
		if (!probe) return parseColorToRGBA(css);
		const rgba = this.#probe(css, probe);
		this.#resolved.set(css, { rgba, css: rgbaToCss(rgba) });
		return rgba;
	}

	/** `css` as a colour string d3 parses: resolved if it depends on the page or d3 cannot read it. */
	resolve(css: string): string {
		if (isPlainColor(css)) return css;
		if (isDynamicCssColor(css)) {
			this.resolveRGBA(css);
			return this.#resolved.get(css)?.css ?? rgbaToCss(parseColorToRGBA(css));
		}
		return rgbaToCss(parseColorToRGBA(css));
	}

	/** `colors` resolved (`resolve`); the list itself when every colour is plain already. */
	resolveList(colors: readonly string[]): readonly string[] {
		return colors.every(isPlainColor) ? colors : colors.map((c) => this.resolve(c));
	}

	/**
	 * A chart's swatch reports `css` as `rgba` now. Ignored when unchanged (the
	 * other charts reporting the same switch); otherwise the scales reading it
	 * are refreshed once, after every report of this paint.
	 */
	setResolved(css: string, rgba: Readonly<RGBA>): void {
		// Not resolved here before: what was drawn used the probe-less reading.
		const was = this.#resolved.get(css)?.rgba ?? parseColorToRGBA(css);
		if (was[0] === rgba[0] && was[1] === rgba[1] && was[2] === rgba[2] && was[3] === rgba[3]) {
			if (!this.#resolved.has(css)) this.#resolved.set(css, { rgba: was, css: rgbaToCss(was) });
			return;
		}
		const copy: RGBA = [rgba[0], rgba[1], rgba[2], rgba[3]];
		this.#resolved.set(css, { rgba: copy, css: rgbaToCss(copy) });
		this.#changed.add(css);
		this.#queueFlush(false);
	}

	/** Whether the queued flush hands on everything (the palettes changed). */
	#all = false;
	#queueFlush(all: boolean): void {
		this.#all ||= all;
		if (this.#flushQueued) return;
		this.#flushQueued = true;
		queueMicrotask(() => {
			this.#flushQueued = false;
			const all = this.#all;
			this.#all = false;
			const changed = this.#changed;
			this.#changed = new Set();
			if (all || changed.size > 0) this.#onChange(all ? null : changed);
		});
	}
}

const DEFAULT_ORDINAL: SchemeSource = { builtin: 'tableau10' };

/** A colour d3 reads as it is: hex, rgb(), hsl(), a name. */
function isPlainColor(css: string): boolean {
	// rgb(var(--brand) / 1), a Tailwind channel colour: rgb() d3 cannot read.
	if (isDynamicCssColor(css)) return false;
	const c = css.trim().toLowerCase();
	return (
		c.startsWith('#') ||
		c.startsWith('rgb') ||
		c.startsWith('hsl') ||
		(CSS_COLOR_NAMES.has(c) && c !== 'currentcolor')
	);
}
