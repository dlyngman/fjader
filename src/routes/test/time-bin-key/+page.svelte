<script>
	/**
	 * What grouping and padding a time bin by its bucket costs, on THIS DuckDB
	 * (the browser's is older than the tests').
	 *
	 * A time-binned mark's query in two forms, each as `assembleQuery` wrote it
	 * (shapes.json: `main` from main, `branch` from the change that groups a
	 * time bin by its bucket and joins its padding on the bucket; printed by a
	 * test with the same inputs on each, not typed by hand). A SNAPSHOT taken
	 * with that change: it is the two queries that were timed, and does not
	 * follow `assembleQuery` as it changes later:
	 *
	 *   oneDay, oneHour        a bin drawn with ONE edge and a count: grouped by
	 *                          the edge's f32 (main) or by the bucket (branch)
	 *   paddedDay, paddedHour  a histogram padded over a year's window: rows
	 *                          joined to their slots by the edge (main) or by
	 *                          the bucket's instant (branch)
	 *
	 * 2M rows over ten years, each form seven times in turn (the first of each
	 * a warm-up), from submit to the Arrow result in JS. Each statement differs
	 * by a comment, so none is answered from the engine's cache. Both forms of
	 * a shape must return as many rows (bins a day or an hour wide do not share
	 * an f32 at this range, so the two forms agree here).
	 *
	 * Press Run; it saves time-bin-key.json.
	 *
	 * Run join: the padded shapes joined to their slots on the bucket
	 * (`bucket`: the grouped query carried `__dplot_bucket0` for the join, as
	 * the library wrote it until 2026-12-11) against on the bin's exact edge
	 * (`edge`, which the query selects anyway, with no bucket column: what it
	 * writes now). join-shapes.json, a snapshot of both; its test checks that
	 * today's query returns the bucket form's rows. Saves time-bin-join.json. A
	 * form that returns other rows than the first (count or total) fails the
	 * run.
	 *
	 * Run edges: the four shapes as main writes them (`main`) against with the
	 * exact time values (`edges`: each edge also selected exactly, ordered by
	 * and padded by it), which every time-binned query pays at any zoom.
	 * edge-shapes.json, each form printed on its own build by
	 * edge-shapes.integration.test.ts. Saves time-bin-edges.json.
	 */
	import { initFjader } from '$lib';
	import shapes from './shapes.json';
	import joinShapes from './join-shapes.json';
	import edgeShapes from './edge-shapes.json';

	const { queryEngine } = initFjader();
	const ROWS = 2_000_000;
	const RUNS = 8;

	let status = $state('');
	let results = $state([]);
	/** The two forms the table shows, as the last run named them. */
	let forms = $state(['main', 'branch']);

	const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
	const fmt = (v) => Number(v).toFixed(1);

	/** Time `a` against `b` (keys of `set`) on each shape, and save `file`. */
	async function run(set, a, b, file) {
		status = 'building the table…';
		results = [];
		forms = [a, b];
		try {
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE big AS
				SELECT TIMESTAMP '2015-01-01' + INTERVAL (CAST(hash(i) % 315360000 AS BIGINT)) SECOND AS t
				FROM range(${ROWS}) r(i)
			`);
			const out = [];
			let nonce = 0;
			for (const shape of Object.keys(set[a])) {
				status = `timing ${shape}…`;
				const ms = { [a]: [], [b]: [] };
				const rows = { [a]: 0, [b]: 0 };
				for (let i = 0; i < RUNS; i++) {
					for (const form of i % 2 ? [b, a] : [a, b]) {
						const sql = `${set[form][shape]} /* ${nonce++} */`;
						const t = performance.now();
						const table = await queryEngine.query(sql);
						const took = performance.now() - t;
						rows[form] = table.numRows;
						if (i > 0) ms[form].push(took);
					}
				}
				if (rows[a] !== rows[b]) {
					throw new Error(`${shape}: ${rows[a]} rows on ${a}'s form, ${rows[b]} on ${b}'s`);
				}
				// The same rows, not only as many: the total count on each, once.
				const total = async (form) =>
					Number(
						(
							await queryEngine.query(
								`SELECT sum("y") AS n FROM (${set[form][shape]}) /* ${nonce++} */`
							)
						).toArray()[0].n
					);
				const [ta, tb] = [await total(a), await total(b)];
				if (ta !== tb)
					throw new Error(`${shape}: a total of ${ta} on ${a}'s form, ${tb} on ${b}'s`);
				out.push({
					shape,
					rows: rows[a],
					forms: [a, b],
					aMs: median(ms[a]),
					bMs: median(ms[b]),
					aRuns: ms[a],
					bRuns: ms[b]
				});
			}
			await queryEngine.exec(`DROP TABLE IF EXISTS big`);
			const version = String((await queryEngine.query(`SELECT version() AS v`)).toArray()[0].v);
			results = out;
			status = `done on DuckDB ${version}`;
			const blob = new Blob(
				[
					JSON.stringify({
						page: 'time-bin-key',
						forms: [a, b],
						duckdb: version,
						userAgent: navigator.userAgent,
						sourceRows: ROWS,
						results: out
					})
				],
				{ type: 'application/json' }
			);
			const link = document.createElement('a');
			link.href = URL.createObjectURL(blob);
			link.download = file;
			link.click();
			URL.revokeObjectURL(link.href);
		} catch (error) {
			status = `failed: ${String(error?.message ?? error)}`;
		}
	}
</script>

<main>
	<h1>Time bins by their bucket: the cost</h1>
	<p>
		<button onclick={() => run(shapes, 'main', 'branch', 'time-bin-key.json')}>Run</button>
		<button onclick={() => run(edgeShapes, 'main', 'edges', 'time-bin-edges.json')}
			>Run edges</button
		>
		<button onclick={() => run(joinShapes, 'bucket', 'edge', 'time-bin-join.json')}>Run join</button
		>
		<span>{status}</span>
	</p>
	{#if results.length}
		<table>
			<thead>
				<tr><th>shape</th><th>rows</th><th>{forms[0]}, ms</th><th>{forms[1]}, ms</th></tr>
			</thead>
			<tbody>
				{#each results as r (r.shape)}
					<tr>
						<td>{r.shape}</td>
						<td>{r.rows}</td>
						<td>{fmt(r.aMs)}</td>
						<td>{fmt(r.bMs)}</td>
					</tr>
				{/each}
			</tbody>
		</table>
	{/if}
</main>

<style>
	main {
		padding: 16px;
		font-family: system-ui, sans-serif;
	}
	td,
	th {
		padding: 2px 12px;
		text-align: right;
	}
	td:first-child,
	th:first-child {
		text-align: left;
	}
</style>
