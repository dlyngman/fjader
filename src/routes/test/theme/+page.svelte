<script>
	/**
	 * Data colours from a theme, through light/dark switches.
	 *
	 * ?mode=css (default): the palette comes from the page's CSS, on the wrapper:
	 *   --fjader-color-1..N as light-dark() pairs (N is the theme's palette
	 *   length, so the default palette has exactly that many colours),
	 *   --fjader-color for marks given no colour, --fjader-font.
	 * ?mode=js: the same from initFjader({ theme }), as { light, dark } lists,
	 *   plus a named scheme `brand` and custom ramp stops (the CSS mode shows
	 *   brand as a range of light-dark() colours, and its ramp is viridis).
	 *
	 * ?theme=coast|nord|solarized|newsprint|neon picks a preset; Randomize makes
	 * ?theme=random&seed=N: 3 to 9 oklch hues, a random font, tint and corner
	 * radius, the same for the same seed. A theme is read when the page loads
	 * (initFjader's theme, and the page palette's length when the first chart
	 * mounts), so these reload; the light/dark switch is live.
	 *
	 * Check: on a switch, every chart's colours (bars, dots, legend swatches,
	 * the tooltip's swatch, the ramp) follow the chrome with no rebuild; the
	 * species dots take the palette strip's first colours; the uncoloured bars
	 * take the theme's mark colour; chart text is in the theme's font.
	 */
	import { count } from '@uwdata/mosaic-sql';
	import { loadParquet } from '@uwdata/mosaic-sql';
	import { page } from '$app/state';
	import { onMount } from 'svelte';
	import { initFjader } from '$lib';
	import {
		ChartContainer,
		Frame,
		AxisLeft,
		AxisBottom,
		BarMarkY,
		DotsMark,
		RuleMarkY,
		Legend
	} from '$lib/components';
	import { stack } from '$lib/transforms';
	import { PRESETS, randomTheme, toFjaderTheme, toCss, brandRange } from './themes.js';

	const params = page.url.searchParams;
	const mode = params.get('mode') === 'js' ? 'js' : 'css';
	const themeKey = params.get('theme') ?? 'coast';
	const seed = Number(params.get('seed')) || 1;
	const theme = themeKey === 'random' ? randomTheme(seed) : (PRESETS[themeKey] ?? PRESETS.coast);

	const { queryEngine } = initFjader(mode === 'js' ? { theme: toFjaderTheme(theme) } : undefined);

	let scheme = $state(params.get('scheme') === 'dark' ? 'dark' : 'light');
	let isLoaded = $state(false);
	let loadError = $state(null);

	// The wrapper's custom properties stand in for the app's CSS: the chrome
	// always, the data colours and font in CSS mode.
	const wrapperCss = toCss(theme, mode === 'css');

	/** This page with some parameters changed: a reload, since a theme is read at load. */
	function href(changes) {
		const next = new URLSearchParams({ mode, theme: themeKey, scheme });
		if (themeKey === 'random') next.set('seed', String(seed));
		for (const [k, v] of Object.entries(changes)) {
			if (v == null) next.delete(k);
			else next.set(k, String(v));
		}
		return `?${next}`;
	}

	const go = (changes) => (window.location.href = href(changes));
	const randomize = () => go({ theme: 'random', seed: Math.floor(Math.random() * 1e6) });

	onMount(async () => {
		try {
			await queryEngine.exec(
				loadParquet('penguins', `${window.location.origin}/data/penguins.parquet`).toString()
			);
			isLoaded = true;
		} catch (error) {
			console.error(error);
			loadError = error.message;
		}
	});
</script>

<div class="themed" style:color-scheme={scheme} style={wrapperCss}>
	<header>
		<h1>{theme.name}</h1>
		<span class="mode">{mode === 'js' ? 'initFjader({ theme })' : 'CSS custom properties'}</span>

		<label>
			Theme
			<select
				value={themeKey}
				onchange={(e) =>
					go({
						theme: e.currentTarget.value,
						seed: e.currentTarget.value === 'random' ? seed : null
					})}
			>
				{#each Object.entries(PRESETS) as [key, preset] (key)}
					<option value={key}>{preset.name}</option>
				{/each}
				<option value="random">Random #{seed}</option>
			</select>
		</label>
		<button onclick={randomize}>Randomize</button>
		<button onclick={() => (scheme = scheme === 'light' ? 'dark' : 'light')}>
			Switch to {scheme === 'light' ? 'dark' : 'light'}
		</button>
		<a href={href({ mode: mode === 'js' ? 'css' : 'js' })} data-sveltekit-reload>
			Use {mode === 'js' ? 'CSS' : 'JS theme'}
		</a>
	</header>

	<div class="strip" title="The theme's palette, in order">
		{#each theme.light as light, i (i)}
			<span style:background="light-dark({light}, {theme.dark[i]})"></span>
		{/each}
		<code>{theme.light.length} colours · {theme.font}</code>
	</div>

	{#if loadError}
		<p>Error: {loadError}</p>
	{:else if !isLoaded}
		<p>Loading…</p>
	{:else}
		<div class="grid">
			<section>
				<h2>No colour: the theme's default; rules at 50 (no stroke) and 150 (light-dark)</h2>
				<div class="chart">
					<ChartContainer xLabel="Island" yLabel="Penguins">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY table="penguins" x="island" y={count()} tooltip />
						<!-- A constant rule given no stroke takes the theme's mark colour. -->
						<RuleMarkY y={50} strokeWidth={2} />
						<!-- Red in light, pink in dark, following the switch. -->
						<RuleMarkY y={150} stroke="light-dark(#dc2626, #fca5a5)" strokeWidth={2} />
					</ChartContainer>
				</div>
			</section>

			<section>
				<h2>By species: the default palette</h2>
				<div class="chart">
					<ChartContainer xLabel="Bill length" yLabel="Bill depth">
						<Legend color="species" />
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<DotsMark table="penguins" x="bill_length" y="bill_depth" fill="species" tooltip />
					</ChartContainer>
				</div>
			</section>

			<section>
				<h2>
					{mode === 'js' ? 'scheme="brand" (theme.schemes)' : 'A range of light-dark() colours'}
				</h2>
				<div class="chart">
					<ChartContainer xLabel="Species" yLabel="Penguins">
						<Legend color="island" />
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY
							table="penguins"
							x="species"
							y={count()}
							fill={mode === 'js'
								? { field: 'island', scheme: 'brand' }
								: { field: 'island', range: brandRange(theme) }}
							transforms={[stack()]}
							tooltip
						/>
					</ChartContainer>
				</div>
			</section>

			<section>
				<h2>By body mass: {mode === 'js' ? 'the theme’s ramp stops' : 'viridis'}</h2>
				<div class="chart">
					<ChartContainer xLabel="Bill length" yLabel="Bill depth">
						<Legend color="body_mass" />
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<DotsMark table="penguins" x="bill_length" y="bill_depth" fill="body_mass" tooltip />
					</ChartContainer>
				</div>
			</section>

			<section>
				<h2>fill="light-dark(#1d4ed8, #fbbf24)": blue in light, amber in dark</h2>
				<div class="chart">
					<ChartContainer xLabel="Species" yLabel="Penguins">
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY
							table="penguins"
							x="species"
							y={count()}
							fill="light-dark(#1d4ed8, #fbbf24)"
							tooltip
						/>
					</ChartContainer>
				</div>
			</section>

			<section>
				<h2>By island, stacked: the palette after species' block</h2>
				<div class="chart">
					<ChartContainer xLabel="Island" yLabel="Penguins">
						<Legend color="sex" />
						<Frame />
						<AxisLeft />
						<AxisBottom />
						<BarMarkY
							table="penguins"
							x="island"
							y={count()}
							fill="sex"
							transforms={[stack()]}
							tooltip
						/>
					</ChartContainer>
				</div>
			</section>
		</div>
	{/if}
</div>

<style>
	.themed {
		min-height: 100vh;
		padding: 1.5rem 2rem;
		background: var(--page-bg);
		color: var(--page-text);
		font-family: var(--fjader-font, system-ui, sans-serif);
		transition:
			background-color 0.3s ease,
			color 0.3s ease;
	}
	header {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem 1rem;
		align-items: center;
		margin-bottom: 0.75rem;
	}
	h1 {
		font-size: 1.4rem;
		margin: 0;
	}
	.mode {
		color: var(--fjader-text-secondary);
		font-size: 0.85rem;
	}
	label {
		display: flex;
		gap: 0.4rem;
		align-items: center;
		font-size: 0.9rem;
	}
	button,
	select {
		font: inherit;
		font-size: 0.9rem;
		color: inherit;
		background: transparent;
		border: 1px solid var(--page-accent);
		border-radius: var(--page-radius);
		padding: 0.3rem 0.7rem;
		cursor: pointer;
	}
	button:hover {
		background: color-mix(in srgb, var(--page-accent) 15%, transparent);
	}
	a {
		color: var(--page-accent);
		font-size: 0.9rem;
	}
	.strip {
		display: flex;
		gap: 4px;
		align-items: center;
		margin-bottom: 1.25rem;
	}
	.strip span {
		width: 28px;
		height: 18px;
		border-radius: calc(var(--page-radius) / 2);
	}
	.strip code {
		margin-left: 0.75rem;
		font-size: 0.8rem;
		color: var(--fjader-text-secondary);
	}
	h2 {
		font-size: 0.95rem;
		font-weight: 600;
		margin: 0 0 0.5rem;
	}
	.grid {
		display: grid;
		grid-template-columns: repeat(2, max-content);
		gap: 1.5rem;
	}
	section {
		padding: 1rem;
		border: 1px solid var(--fjader-text-muted);
		border-radius: var(--page-radius);
		border-top: 3px solid var(--page-accent);
	}
	.chart {
		width: 560px;
		height: 300px;
	}
</style>
