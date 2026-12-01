<script>
	/**
	 * Does a mask computed on the GPU select the rows the database selects?
	 *
	 * For each case (an interval on a column, or two for a 2D brush) the mask
	 * is computed by the library's own kernel (TableMasks), read back, and its
	 * set bits counted against `SELECT count(*) ... WHERE col BETWEEN lo AND
	 * hi`. Exact for REAL and for integers below 2^24; a DOUBLE row within one
	 * f32 step of a bound may differ, and the page says by how many.
	 *
	 * 1 000 003 rows: not a multiple of 32, so the last word has rows past the
	 * table whose bits must stay 0; every 13th value NULL, which no interval
	 * may pass. Runs at load and saves mask-count.json. No chart is drawn.
	 */
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import { maskIntervals } from '$lib/query-engine/mask-clauses';
	import { tableColumnExpr } from '$lib/query-engine/table-columns';

	const { queryEngine, gpuCoordinator } = initFjader();
	const TABLE = 'mc';
	const ROWS = 1000003;

	/** A 1D brush's clause, or a 2D brush's, as the interactors write them. */
	const brush1 = (column, lo, hi) => ({
		name: `${column} in [${lo}, ${hi}]`,
		schema: { kind: 'range', column, values: [lo, hi] },
		where: `${column} BETWEEN ${lo} AND ${hi}`
	});
	const brush2 = (x, xs, y, ys) => ({
		name: `${x} in [${xs}] and ${y} in [${ys}]`,
		schema: { kind: 'range', xColumn: x, xValues: xs, yColumn: y, yValues: ys },
		where: `${x} BETWEEN ${xs[0]} AND ${xs[1]} AND ${y} BETWEEN ${ys[0]} AND ${ys[1]}`
	});
	const CASES = [
		brush1('small', -250.37, 617.0000001),
		brush1('small', 100, 200),
		brush1('medium', 1234567.5, 7654321.25),
		brush1('r', -0.1, 0.7),
		brush1('r', 12.37, 12.38),
		brush1('d', -250.37, 617.0000001),
		brush1('d', 0.1, 0.7),
		brush1('d', -1e30, 1e30),
		brush2('small', [-500, 500], 'r', [-100.5, 300.25]),
		brush2('d', [0.1, 900], 'medium', [100, 5000000])
	];

	let rows = $state([]);
	let status = $state('Loading…');

	function popcount(words, limit) {
		let n = 0;
		for (let i = 0; i < limit; i++) {
			let v = words[i];
			v = v - ((v >>> 1) & 0x55555555);
			v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
			n += (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
		}
		return n;
	}

	async function countOnGpu(device, clause, at) {
		const intervals = maskIntervals(`case${at}`, clause, () => true);
		const specs = new Map(intervals.map((i) => [i.id, { encoding: 'f32', expr: `"${i.column}"` }]));
		const version = queryEngine.tableVersion(TABLE);
		const readOf = (spec) => (signal) => queryEngine.readTableColumn(TABLE, spec, { signal });
		const bySpecExpr = new Map([...specs.values()].map((s) => [tableColumnExpr(s), s]));
		// The columns too, to wait for their rows: the mask holds them as well.
		const columns = [...bySpecExpr.entries()].map(([expr, spec]) =>
			gpuCoordinator.tableColumns.acquire(
				{ table: TABLE, tableVersion: version, expr, order: 'rowid' },
				readOf(spec)
			)
		);
		const masks = gpuCoordinator.tableMasks;
		const mask = masks.acquire(
			{
				table: TABLE,
				tableVersion: version,
				order: 'rowid',
				clauses: intervals.map((i) => ({ id: i.id, expr: tableColumnExpr(specs.get(i.id)) }))
			},
			ROWS,
			(expr) => readOf(bySpecExpr.get(expr))
		);
		for (const i of intervals) masks.setBounds(mask, i.id, i.lo, i.hi);
		await Promise.all(columns.map((c) => c.ready));
		const failed = columns.find((c) => c.error)?.error ?? mask.error;
		if (failed) throw new Error(failed);

		const words = Math.ceil(ROWS / 32);
		const readback = device.createBuffer({
			size: words * 4,
			usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
		});
		const encoder = device.createCommandEncoder();
		masks.encode(encoder);
		encoder.copyBufferToBuffer(mask.buffer, 0, readback, 0, words * 4);
		device.queue.submit([encoder.finish()]);
		await readback.mapAsync(GPUMapMode.READ);
		const bits = new Uint32Array(readback.getMappedRange());
		const selected = popcount(bits, words);
		// The last word's bits past the table: must be 0.
		const tail = ROWS % 32 === 0 ? 0 : bits[words - 1] >>> ROWS % 32;
		readback.unmap();
		readback.destroy();
		masks.release(mask);
		for (const c of columns) gpuCoordinator.tableColumns.release(c);
		return { selected, tail, ready: mask.version > 0, intervals };
	}

	onMount(async () => {
		try {
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE ${TABLE} AS SELECT
					CASE WHEN i % 13 = 0 THEN NULL ELSE (i % 3000 - 1500)::SMALLINT END AS small,
					CASE WHEN i % 13 = 0 THEN NULL ELSE (hash(i) % 10000000)::INTEGER END AS medium,
					CASE WHEN i % 13 = 0 THEN NULL ELSE (random() * 2000 - 1000)::REAL END AS r,
					CASE WHEN i % 13 = 0 THEN NULL ELSE random() * 2000 - 1000 END AS d
				FROM range(${ROWS}) r(i)
			`);
			if (!(await gpuCoordinator.ready)) throw new Error('no WebGPU device');
			const device = gpuCoordinator.device;
			status = 'Counting…';
			const out = [];
			for (let at = 0; at < CASES.length; at++) {
				const c = CASES[at];
				const clause = { predicate: c.where, value: null, schema: c.schema };
				const gpu = await countOnGpu(device, clause, at);
				const table = await queryEngine.query(
					`SELECT count(*)::DOUBLE AS n FROM ${TABLE} WHERE ${c.where}`
				);
				const sql = Number(table.get(0).n);
				out.push({
					case: c.name,
					gpu: gpu.selected,
					sql,
					difference: gpu.selected - sql,
					tailBits: gpu.tail,
					bounds: gpu.intervals.map((i) => [i.column, i.lo, i.hi])
				});
				rows = [...out];
			}
			const blob = new Blob(
				[JSON.stringify({ rows: ROWS, userAgent: navigator.userAgent, cases: out }, null, 2)],
				{ type: 'application/json' }
			);
			const a = document.createElement('a');
			a.href = URL.createObjectURL(blob);
			a.download = 'mask-count.json';
			a.click();
			URL.revokeObjectURL(a.href);
			status = 'Done: mask-count.json saved.';
		} catch (error) {
			status = `Failed: ${error.message}`;
		}
	});
</script>

<div class="page">
	<h1>Mask count against the database</h1>
	<p>{status}</p>
	<table>
		<thead>
			<tr><th>case</th><th>GPU</th><th>SQL</th><th>difference</th><th>tail bits</th></tr>
		</thead>
		<tbody>
			{#each rows as row (row.case)}
				<tr class:differs={row.difference !== 0 || row.tailBits !== 0}>
					<td>{row.case}</td>
					<td>{row.gpu}</td>
					<td>{row.sql}</td>
					<td>{row.difference}</td>
					<td>{row.tailBits}</td>
				</tr>
			{/each}
		</tbody>
	</table>
</div>

<style>
	.page {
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
	.differs {
		color: #b00020;
	}
</style>
