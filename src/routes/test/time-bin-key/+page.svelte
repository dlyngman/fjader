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
	 */
	import { initFjader } from '$lib';
	import shapes from './shapes.json';

	const { queryEngine } = initFjader();
	const ROWS = 2_000_000;
	const RUNS = 8;

	let status = $state('');
	let results = $state([]);

	const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
	const fmt = (v) => Number(v).toFixed(1);

	async function run() {
		status = 'building the table…';
		results = [];
		try {
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE big AS
				SELECT TIMESTAMP '2015-01-01' + INTERVAL (CAST(hash(i) % 315360000 AS BIGINT)) SECOND AS t
				FROM range(${ROWS}) r(i)
			`);
			const out = [];
			let nonce = 0;
			for (const shape of Object.keys(shapes.main)) {
				status = `timing ${shape}…`;
				const ms = { main: [], branch: [] };
				const rows = { main: 0, branch: 0 };
				for (let i = 0; i < RUNS; i++) {
					for (const form of i % 2 ? ['branch', 'main'] : ['main', 'branch']) {
						const sql = `${shapes[form][shape]} /* ${nonce++} */`;
						const t = performance.now();
						const table = await queryEngine.query(sql);
						const took = performance.now() - t;
						rows[form] = table.numRows;
						if (i > 0) ms[form].push(took);
					}
				}
				if (rows.main !== rows.branch) {
					throw new Error(
						`${shape}: ${rows.main} rows on main's form, ${rows.branch} on the branch's`
					);
				}
				out.push({
					shape,
					rows: rows.main,
					mainMs: median(ms.main),
					branchMs: median(ms.branch),
					mainRuns: ms.main,
					branchRuns: ms.branch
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
						duckdb: version,
						userAgent: navigator.userAgent,
						sourceRows: ROWS,
						results: out
					})
				],
				{ type: 'application/json' }
			);
			const a = document.createElement('a');
			a.href = URL.createObjectURL(blob);
			a.download = 'time-bin-key.json';
			a.click();
			URL.revokeObjectURL(a.href);
		} catch (error) {
			status = `failed: ${String(error?.message ?? error)}`;
		}
	}
</script>

<main>
	<h1>Time bins by their bucket: the cost</h1>
	<p>
		<button onclick={run}>Run</button>
		<span>{status}</span>
	</p>
	{#if results.length}
		<table>
			<thead>
				<tr><th>shape</th><th>rows</th><th>main, ms</th><th>branch, ms</th></tr>
			</thead>
			<tbody>
				{#each results as r (r.shape)}
					<tr>
						<td>{r.shape}</td>
						<td>{r.rows}</td>
						<td>{fmt(r.mainMs)}</td>
						<td>{fmt(r.branchMs)}</td>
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
