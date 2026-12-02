/**
 * Themes for /test/theme: each is a palette (light and dark lists, any length,
 * which sets how many --fjader-color-k slots the CSS mode defines), a default
 * mark colour, ramp stops, a font, and the page's chrome. `toFjaderTheme` and
 * `toCss` give the same theme as initFjader's `theme` and as custom
 * properties, so the two modes draw alike.
 */

/** @typedef {{ light: string, dark: string }} Pair */
/**
 * @typedef {{
 *   name: string,
 *   light: string[], dark: string[],
 *   color: Pair,
 *   ramp: (string | Pair)[],
 *   brand: (string | Pair)[],
 *   font: string,
 *   chrome: { bg: Pair, text: Pair, secondary: Pair, muted: Pair, accent: Pair, radius: string }
 * }} Theme
 */

/** @type {Record<string, Theme>} */
export const PRESETS = {
	coast: {
		name: 'Coast',
		light: ['#e76f51', '#2a9d8f', '#7b2cbf', '#e9c46a'],
		dark: ['#f4a261', '#8ad1c7', '#c77dff', '#f6e3a1'],
		color: { light: '#475569', dark: '#cbd5e1' },
		ramp: [{ light: '#f8fafc', dark: '#0f172a' }, '#2a9d8f'],
		brand: [
			{ light: '#264653', dark: '#a8dadc' },
			{ light: '#e63946', dark: '#ff8fa3' },
			'#f4a261'
		],
		font: 'Georgia, serif',
		chrome: {
			bg: { light: '#ffffff', dark: '#0b1120' },
			text: { light: '#111827', dark: '#e5e7eb' },
			secondary: { light: '#6b7280', dark: '#9ca3af' },
			muted: { light: '#d1d5db', dark: '#4b5563' },
			accent: { light: '#2a9d8f', dark: '#8ad1c7' },
			radius: '6px'
		}
	},
	nord: {
		name: 'Nord',
		light: ['#5e81ac', '#bf616a', '#a3be8c', '#d08770', '#b48ead'],
		dark: ['#88c0d0', '#d8848c', '#b8d1a2', '#e5a487', '#c9a7c3'],
		color: { light: '#4c566a', dark: '#d8dee9' },
		ramp: [{ light: '#eceff4', dark: '#2e3440' }, '#5e81ac', { light: '#2e3440', dark: '#eceff4' }],
		brand: ['#5e81ac', '#ebcb8b', '#bf616a'],
		font: '"Avenir Next", Avenir, "Helvetica Neue", sans-serif',
		chrome: {
			bg: { light: '#eceff4', dark: '#2e3440' },
			text: { light: '#2e3440', dark: '#eceff4' },
			secondary: { light: '#4c566a', dark: '#d8dee9' },
			muted: { light: '#d8dee9', dark: '#4c566a' },
			accent: { light: '#5e81ac', dark: '#88c0d0' },
			radius: '12px'
		}
	},
	solarized: {
		name: 'Solarized',
		light: ['#268bd2', '#dc322f', '#859900', '#b58900', '#6c71c4', '#2aa198', '#d33682'],
		dark: ['#4ea5e6', '#f0605d', '#a7bd2b', '#d4a92b', '#9094e0', '#4cc4ba', '#ea6aa9'],
		color: { light: '#586e75', dark: '#93a1a1' },
		ramp: ['#b58900', { light: '#fdf6e3', dark: '#073642' }, '#268bd2'],
		brand: ['#b58900', '#cb4b16', '#2aa198'],
		font: 'Menlo, "SF Mono", Consolas, monospace',
		chrome: {
			bg: { light: '#fdf6e3', dark: '#002b36' },
			text: { light: '#073642', dark: '#eee8d5' },
			secondary: { light: '#657b83', dark: '#93a1a1' },
			muted: { light: '#eee8d5', dark: '#0f4a57' },
			accent: { light: '#b58900', dark: '#b58900' },
			radius: '0px'
		}
	},
	newsprint: {
		name: 'Newsprint',
		light: ['#c8102e', '#3d3d3d', '#9a9a9a'],
		dark: ['#ff5a6e', '#e6e6e6', '#8a8a8a'],
		color: { light: '#3d3d3d', dark: '#e6e6e6' },
		ramp: [{ light: '#f9f7f1', dark: '#1a1a1a' }, '#c8102e'],
		brand: ['#c8102e', '#3d3d3d', '#9a9a9a'],
		font: '"Times New Roman", Times, serif',
		chrome: {
			bg: { light: '#f9f7f1', dark: '#1a1a1a' },
			text: { light: '#1a1a1a', dark: '#f2f0ea' },
			secondary: { light: '#555555', dark: '#b0b0b0' },
			muted: { light: '#dcd8cc', dark: '#3a3a3a' },
			accent: { light: '#c8102e', dark: '#ff5a6e' },
			radius: '2px'
		}
	},
	neon: {
		name: 'Neon',
		light: ['#d6006f', '#0077d6', '#00a36c', '#b35900', '#7a00cc', '#008c8c'],
		dark: ['#ff2e97', '#00e5ff', '#39ff14', '#ffb800', '#bf5fff', '#00ffd5'],
		color: { light: '#0077d6', dark: '#00e5ff' },
		ramp: [{ light: '#ffffff', dark: '#0d0221' }, '#7a00cc', '#ff2e97'],
		brand: ['#ff2e97', '#00e5ff', '#ffb800'],
		font: 'Futura, "Trebuchet MS", sans-serif',
		chrome: {
			bg: { light: '#f7f5ff', dark: '#0d0221' },
			text: { light: '#1b0a3c', dark: '#f0e6ff' },
			secondary: { light: '#5b4b8a', dark: '#b9a6ff' },
			muted: { light: '#e0d9ff', dark: '#2d1b5c' },
			accent: { light: '#d6006f', dark: '#ff2e97' },
			radius: '16px'
		}
	}
};

const FONTS = [
	'Georgia, serif',
	'"Times New Roman", Times, serif',
	'"Palatino Linotype", Palatino, serif',
	'Menlo, "SF Mono", Consolas, monospace',
	'"Courier New", Courier, monospace',
	'"Avenir Next", Avenir, sans-serif',
	'Futura, "Trebuchet MS", sans-serif',
	'"Gill Sans", "Gill Sans MT", sans-serif',
	'Optima, Candara, sans-serif',
	'"American Typewriter", "Courier New", monospace',
	'system-ui, sans-serif'
];

/** mulberry32: the same theme for the same seed, so a random one has a URL. */
function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const r2 = (x) => Math.round(x * 1000) / 1000;
const oklch = (l, c, h) => `oklch(${r2(l)} ${r2(c)} ${r2(((h % 360) + 360) % 360)})`;

/**
 * A random theme: 3 to 9 hues spread around the wheel from a random start, in
 * oklch (so the CSS mode also exercises colours d3 cannot parse), darker on
 * light pages and lighter on dark ones; a random font, tint and corner radius.
 * @param {number} seed
 * @returns {Theme}
 */
export function randomTheme(seed) {
	const rand = rng(seed);
	const n = 3 + Math.floor(rand() * 7);
	const start = rand() * 360;
	const chroma = 0.08 + rand() * 0.14;
	const step = 360 / n;
	const hues = Array.from({ length: n }, (_, i) => start + i * step + (rand() - 0.5) * step * 0.3);
	const tint = rand() * 360;
	const tintChroma = rand() * 0.03;
	return {
		name: `Random #${seed}`,
		light: hues.map((h) => oklch(0.55 + rand() * 0.1, chroma, h)),
		dark: hues.map((h) => oklch(0.75 + rand() * 0.1, chroma, h)),
		color: { light: oklch(0.45, chroma, hues[0]), dark: oklch(0.82, chroma, hues[0]) },
		ramp: [
			{ light: oklch(0.97, tintChroma, tint), dark: oklch(0.2, tintChroma, tint) },
			oklch(0.6, chroma, hues[Math.floor(n / 2)])
		],
		brand: hues
			.slice(0, 3)
			.map((h) => ({ light: oklch(0.5, chroma, h), dark: oklch(0.8, chroma, h) })),
		font: FONTS[Math.floor(rand() * FONTS.length)],
		chrome: {
			bg: { light: oklch(0.98, tintChroma, tint), dark: oklch(0.18, tintChroma, tint) },
			text: { light: oklch(0.2, tintChroma, tint), dark: oklch(0.94, tintChroma, tint) },
			secondary: { light: oklch(0.5, tintChroma, tint), dark: oklch(0.72, tintChroma, tint) },
			muted: { light: oklch(0.88, tintChroma, tint), dark: oklch(0.32, tintChroma, tint) },
			accent: { light: oklch(0.55, chroma, hues[0]), dark: oklch(0.78, chroma, hues[0]) },
			radius: `${Math.floor(rand() * 20)}px`
		}
	};
}

const ld = (p) => (typeof p === 'string' ? p : `light-dark(${p.light}, ${p.dark})`);

/** The theme as initFjader's `theme`. */
export function toFjaderTheme(t) {
	return {
		color: t.color,
		ordinal: { light: t.light, dark: t.dark },
		sequential: t.ramp,
		schemes: { brand: t.brand },
		font: t.font
	};
}

/**
 * The theme's custom properties, for the page's wrapper. `withData`: the data
 * colours and font too (CSS mode); without, only the chrome (JS mode, where
 * initFjader's theme gives them).
 */
export function toCss(t, withData) {
	const c = t.chrome;
	const chrome = [
		`--page-bg: ${ld(c.bg)}`,
		`--page-text: ${ld(c.text)}`,
		`--page-accent: ${ld(c.accent)}`,
		`--page-radius: ${c.radius}`,
		`--fjader-bg: ${ld(c.bg)}`,
		`--fjader-text-secondary: ${ld(c.secondary)}`,
		`--fjader-text-muted: ${ld(c.muted)}`,
		`--fjader-primary: ${ld(c.accent)}`
	];
	if (!withData) return chrome.join('; ');
	const data = [
		...t.light.map((l, i) => `--fjader-color-${i + 1}: light-dark(${l}, ${t.dark[i]})`),
		`--fjader-color: ${ld(t.color)}`,
		`--fjader-font: ${t.font}`
	];
	return [...chrome, ...data].join('; ');
}

/** The brand scheme as a range, for the CSS mode (a named scheme is JS-only). */
export function brandRange(t) {
	return t.brand.map(ld);
}
