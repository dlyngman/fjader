<script>
	/**
	 * Every example, and the README's Svelte example, mounted one after the
	 * other, each for a few seconds: what each says while it runs. Before a
	 * release tag (the release process in outstanding.md): 0.11.0 shipped
	 * with /examples/bar-chart and the README example drawing nothing.
	 *
	 * Each example sets up fjader for itself (initFjader), as on its own
	 * route; this page calls nothing of fjader. Collected per example:
	 * console warnings and errors (a mark's problems are said there as
	 * `fjader: …`, a setup that stalls among them: setup-stall.ts), and
	 * uncaught errors and rejections. Saved by itself as examples-check.json
	 * when the last one is done; the page lists the examples that said
	 * anything.
	 *
	 * What it cannot see: a chart that draws nothing without any mark saying
	 * so. A stalled setup says so after 3 s (15 s for its queries), so an
	 * example runs for 8 s by default.
	 *
	 *   ?ms=N    how long each example runs (default 8000)
	 *   ?only=a,b  only these examples (folder names, `readme`)
	 */
	import { onDestroy, onMount, tick } from 'svelte';
	import ReadmeExample from './ReadmeExample.svelte';

	const search = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
	const MS = Math.max(1000, Number(search?.get('ms') ?? 8000) || 8000);
	const ONLY = search?.get('only')?.split(',').filter(Boolean) ?? null;

	const pages = import.meta.glob('../../examples/*/+page.svelte');
	/** Every example, by its folder name, then the README's. */
	const ALL = [
		...Object.entries(pages)
			.map(([path, load]) => ({ name: path.split('/').at(-2), load }))
			.sort((a, b) => a.name.localeCompare(b.name)),
		{ name: 'readme', load: async () => ({ default: ReadmeExample }) }
	];
	const EXAMPLES = ONLY ? ALL.filter((e) => ONLY.includes(e.name)) : ALL;

	/** The example mounted now, and what each has said. */
	let current = $state.raw(null);
	let status = $state('starting…');
	let results = $state.raw([]);
	/** What the example running now has said: written by the console wrappers. */
	let said = null;

	// Every warning and error while an example runs, as it is said.
	const original = { warn: console.warn, error: console.error };
	const text = (args) =>
		args
			.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : String(a)))
			.join(' ');
	console.warn = (...args) => {
		said?.warnings.push(text(args));
		original.warn.apply(console, args);
	};
	console.error = (...args) => {
		said?.errors.push(text(args));
		original.error.apply(console, args);
	};
	onDestroy(() => {
		console.warn = original.warn;
		console.error = original.error;
	});

	const uncaught = (message) => said?.uncaught.push(message);

	onMount(async () => {
		const out = [];
		for (const example of EXAMPLES) {
			status = `running ${example.name} (${out.length + 1} of ${EXAMPLES.length})…`;
			const module = await example.load();
			said = { warnings: [], errors: [], uncaught: [] };
			current = { name: example.name, component: module.default };
			await new Promise((r) => setTimeout(r, MS));
			const result = { example: example.name, ...said };
			said = null;
			current = null;
			// Unmounted, and its GPU device and DuckDB released, before the next.
			await tick();
			await new Promise((r) => setTimeout(r, 300));
			out.push(result);
			results = [...out];
		}
		const quiet = (r) => r.warnings.length + r.errors.length + r.uncaught.length === 0;
		const loud = out.filter((r) => !quiet(r)).map((r) => r.example);
		const blob = new Blob(
			[JSON.stringify({ page: 'examples-check', ms: MS, said: loud, results: out }, null, 1)],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = 'examples-check.json';
		a.click();
		URL.revokeObjectURL(a.href);
		status = loud.length
			? `Done: saved examples-check.json. Said something: ${loud.join(', ')}`
			: 'Done: saved examples-check.json. No example said anything.';
	});
</script>

<svelte:window
	onerror={(e) => uncaught(e.message)}
	onunhandledrejection={(e) => uncaught(String(e.reason?.message ?? e.reason))}
/>

<p class="status">{status}</p>
<ul class="results">
	{#each results as r (r.example)}
		<li>
			<b>{r.example}</b>:
			{r.warnings.length + r.errors.length + r.uncaught.length === 0
				? 'nothing said'
				: `${r.errors.length} errors, ${r.warnings.length} warnings, ${r.uncaught.length} uncaught`}
		</li>
	{/each}
</ul>
{#if current}
	{#key current.name}
		<div class="example">
			<current.component />
		</div>
	{/key}
{/if}

<style>
	.status {
		margin: 8px 20px;
		color: #666;
	}
	.results {
		margin: 0 20px 8px;
		font: 12px sans-serif;
	}
	.example {
		border-top: 1px solid #ddd;
	}
</style>
