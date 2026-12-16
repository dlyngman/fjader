<script>
	/**
	 * Does a mask computed on the GPU select the rows the database selects?
	 *
	 * For each case (intervals on columns, as a brush writes; sets of a field's
	 * categories, as a toggle writes; predicates only the database evaluates,
	 * read as the mask's words; or several together) the mask
	 * is computed by the library's own kernel (TableMasks), read back, and its
	 * set bits counted against `SELECT count(*) ... WHERE col BETWEEN lo AND
	 * hi` and `col IN (...)`. Exact for sets, for REAL and for integers below 2^24; a DOUBLE row within one
	 * f32 step of a bound may differ, and the page says by how many.
	 *
	 * 1 000 003 rows: not a multiple of 32, so the last word has rows past the
	 * table whose bits must stay 0; every 13th value NULL, which no interval
	 * may pass. Each mask is then compacted (BitsetCompactor) into the list of
	 * its set rows, and the list checked against its bits: the `compacted`
	 * column. Then a hover's lookup over the table (tableLookupSql, no box)
	 * with the case's clauses as a masked mark's lookup writes them
	 * (maskedClauseSql: intervals in f32): every row it finds must have its
	 * bit set, and it must find as many: the `lookup` column. Runs at load and
	 * saves mask-count.json. No chart is drawn.
	 */
	import { initFjader } from '$lib';
	import { onMount } from 'svelte';
	import { f32AtLeast, f32AtMost, f32IntervalSql } from '$lib/query-engine/mask-clauses';
	import { tableLookupSql } from '$lib/components/marks/lifecycle/tooltip-source';
	import { tableColumnExpr } from '$lib/query-engine/table-columns';

	const { queryEngine, gpuCoordinator } = initFjader();
	const TABLE = 'mc';
	const ROWS = 1000003;
	/** The rows a capped list keeps: fewer than most cases select. */
	const CAP = 1000;

	/** A case is clauses a row must all pass: intervals and sets of a field's categories. */
	const range = (column, lo, hi) => ({ kind: 'range', column, lo, hi });
	const set = (field, values) => ({ kind: 'set', field, values });
	/** A predicate only the database evaluates: read as the mask's words. */
	const sql = (predicate) => ({ kind: 'sql', predicate });
	const sqlOf = (part) => {
		if (part.kind === 'range') return `${part.column} BETWEEN ${part.lo} AND ${part.hi}`;
		if (part.kind === 'sql') return `(${part.predicate})`;
		const listed = part.values.filter((v) => v !== null).map((v) => `'${v}'`);
		const terms = [];
		if (listed.length) terms.push(`${part.field} IN (${listed.join(', ')})`);
		if (part.values.includes(null)) terms.push(`${part.field} IS NULL`);
		return terms.length ? `(${terms.join(' OR ')})` : 'false';
	};
	const nameOf = (part) =>
		part.kind === 'range'
			? `${part.column} in [${part.lo}, ${part.hi}]`
			: part.kind === 'sql'
				? `sql: ${part.predicate}`
				: `${part.field} in {${part.values.map((v) => (v === null ? 'NULL' : v)).join(', ')}}`;
	const CASES = [
		[range('small', -250.37, 617.0000001)],
		[range('small', 100, 200)],
		// One value of an integer column: a toggle on a field with no identity.
		[range('small', 100, 100)],
		[range('medium', 1234567.5, 7654321.25)],
		[range('r', -0.1, 0.7)],
		[range('r', 12.37, 12.38)],
		[range('d', -250.37, 617.0000001)],
		[range('d', 0.1, 0.7)],
		[range('d', -1e30, 1e30)],
		// A 2D brush is two intervals.
		[range('small', -500, 500), range('r', -100.5, 300.25)],
		[range('d', 0.1, 900), range('medium', 100, 5000000)],
		// Sets: one category, several, the NULL category, none, and with an interval.
		[set('cat', ['a'])],
		[set('cat', ['b', 'd', 'e'])],
		[set('cat', [null])],
		[set('cat', ['c', null])],
		[set('cat', [])],
		[set('cat', ['a', 'c']), range('d', -250.37, 617.0000001)],
		// A field of 300 categories: ids past the first words of the bitset.
		[set('many', ['m7', 'm150', 'm299'])],
		// Bits from the database: a string test, a compound predicate, an
		// equality over NULLs, everything, nothing, and with an interval and a set.
		[sql("many LIKE '%7'")],
		[sql('small > 0 AND (r < 0 OR d IS NULL)')],
		[sql("cat = 'a'")],
		[sql('true')],
		[sql('false')],
		[sql("many LIKE 'm1%'"), range('small', -500, 500), set('cat', ['b', 'c'])]
	].map((parts) => ({
		name: parts.map(nameOf).join(' and '),
		parts,
		where: parts.map(sqlOf).join(' AND ')
	}));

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

	async function countOnGpu(device, parts, at) {
		const version = queryEngine.tableVersion(TABLE);
		// Each clause's column as the engine reads it: a value, or a field's identity id.
		const clauses = parts.map((part, i) => {
			if (part.kind === 'sql') {
				return { id: `case${at}/${i}`, part, spec: null, expr: `sql:case${at}/${i}` };
			}
			const spec =
				part.kind === 'range'
					? { encoding: 'f32', expr: `"${part.column}"` }
					: {
							encoding: 'id',
							field: part.field,
							keySql: queryEngine.identitySqlFor(part.field),
							dim: queryEngine.dimTableFor(part.field)
						};
			return { id: `case${at}/${i}`, part, spec, expr: tableColumnExpr(spec) };
		});
		const specOf = new Map(clauses.filter((c) => c.spec).map((c) => [c.expr, c.spec]));
		const readOf = (spec) => (signal) => queryEngine.readTableColumn(TABLE, spec, { signal });
		// The columns too, to wait for their rows: the mask holds them as well.
		const columns = [...specOf.entries()].map(([expr, spec]) =>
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
				clauses: clauses.map((c) => ({
					id: c.id,
					expr: c.expr,
					kind: c.part.kind === 'set' ? 'set' : c.part.kind === 'sql' ? 'bits' : 'interval'
				}))
			},
			ROWS,
			(expr) => readOf(specOf.get(expr))
		);
		const reads = [];
		for (const { id, part } of clauses) {
			if (part.kind === 'sql') {
				// The engine's read, through the store: it resolves when the words are read.
				reads.push(
					new Promise((resolve, reject) =>
						masks.setSql(mask, id, part.predicate, (signal) =>
							queryEngine.readTableMask(TABLE, part.predicate, { signal }).then((batches) => {
								resolve();
								return batches;
							}, reject)
						)
					)
				);
			} else if (part.kind === 'range') {
				// Rounded inwards, as the library rounds a brush's bounds.
				masks.setBounds(mask, id, f32AtLeast(part.lo), f32AtMost(part.hi));
			} else {
				const ids = queryEngine.identityFor(part.field).ids;
				masks.setMembers(
					mask,
					id,
					part.values.map((v) => ids.get(v))
				);
			}
		}
		await Promise.all([...columns.map((c) => c.ready), ...reads]);
		// The store writes a read's words in the microtask after it resolves.
		await new Promise((r) => setTimeout(r, 0));
		const failed = columns.find((c) => c.error)?.error ?? mask.error;
		if (failed) throw new Error(failed);

		const words = Math.ceil(ROWS / 32);
		// The mask compacted three ways in one pass, as the marks of a frame
		// share the compactor: read in place, read in place into a list of
		// CAP, and copied into the scratch (which must be cleared after).
		const compactor = gpuCoordinator.bitsetCompactor;
		const full = compactor.target(ROWS);
		const capped = compactor.target(ROWS, CAP);
		const cleared = compactor.target(ROWS);
		const scratch = compactor.bits(ROWS);
		// Where each part lands in one readback, in bytes.
		const place = { mask: 0, full: words * 4 };
		place.capped = place.full + ROWS * 4;
		place.cleared = place.capped + CAP * 4;
		place.args = place.cleared + ROWS * 4;
		place.scratch = place.args + 48;
		const size = place.scratch + words * 4;
		const readback = device.createBuffer({
			size,
			usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
		});
		const encoder = device.createCommandEncoder();
		masks.encode(encoder);
		encoder.copyBufferToBuffer(mask.buffer, 0, scratch, 0, words * 4);
		const pass = encoder.beginComputePass();
		compactor.encode(pass, full, mask.buffer);
		compactor.encode(pass, capped, mask.buffer);
		compactor.encode(pass, cleared);
		pass.end();
		encoder.copyBufferToBuffer(mask.buffer, 0, readback, place.mask, words * 4);
		encoder.copyBufferToBuffer(full.kept, 0, readback, place.full, ROWS * 4);
		encoder.copyBufferToBuffer(capped.kept, 0, readback, place.capped, CAP * 4);
		encoder.copyBufferToBuffer(cleared.kept, 0, readback, place.cleared, ROWS * 4);
		encoder.copyBufferToBuffer(full.args, 0, readback, place.args, 16);
		encoder.copyBufferToBuffer(capped.args, 0, readback, place.args + 16, 16);
		encoder.copyBufferToBuffer(cleared.args, 0, readback, place.args + 32, 16);
		encoder.copyBufferToBuffer(scratch, 0, readback, place.scratch, words * 4);
		device.queue.submit([encoder.finish()]);
		await readback.mapAsync(GPUMapMode.READ);
		const mapped = readback.getMappedRange();
		const u32 = (offset, length) => new Uint32Array(mapped, offset, length);
		const bits = u32(place.mask, words);
		// Kept past the unmap, for the lookup check.
		const maskWords = bits.slice();
		const selected = popcount(bits, words);
		// The last word's bits past the table: must be 0.
		const tail = ROWS % 32 === 0 ? 0 : bits[words - 1] >>> ROWS % 32;
		const args = u32(place.args, 12);
		const compacted = checkCompacted(bits, selected, {
			full: u32(place.full, ROWS),
			capped: u32(place.capped, CAP),
			cleared: u32(place.cleared, ROWS),
			args,
			scratch: u32(place.scratch, words)
		});
		readback.unmap();
		readback.destroy();
		for (const target of [full, capped, cleared]) compactor.release(target);
		masks.release(mask);
		for (const c of columns) gpuCoordinator.tableColumns.release(c);
		const lookup = await checkLookup(parts, maskWords, selected);
		return { selected, tail, compacted, lookup };
	}

	/**
	 * A hover's lookup over the table, no box, under the case's clauses as a
	 * masked mark writes them: 'ok' when it finds exactly the mask's rows (each
	 * found row's bit set, as many found as set), or what differs.
	 */
	async function checkLookup(parts, bits, selected) {
		const where = parts.map((part) =>
			part.kind === 'range'
				? f32IntervalSql({
						id: '',
						column: part.column,
						lo: f32AtLeast(part.lo),
						hi: f32AtMost(part.hi)
					})
				: sqlOf(part)
		);
		const lookup = tableLookupSql({
			table: TABLE,
			select: { x: 'small', y: 'r' },
			where,
			box: { x: null, y: null }
		});
		const result = await queryEngine.query(
			`SELECT CAST(__dplot_rowid AS INTEGER) AS id FROM (${lookup})`,
			{ cache: false }
		);
		const ids = result.getChild('id').toArray();
		let unset = 0;
		for (const id of ids) if (((bits[id >>> 5] >>> (id & 31)) & 1) === 0) unset++;
		const wrong = [];
		if (unset) wrong.push(`${unset} found with the bit clear`);
		if (ids.length !== selected) wrong.push(`found ${ids.length}, the mask ${selected}`);
		return wrong.length ? wrong.join('; ') : 'ok';
	}

	/**
	 * The compacted lists against the bits: each the set rows in ascending
	 * order (the capped one their first CAP), each draw's arguments 6 vertices
	 * and that many instances, and the scratch zero after. 'ok', or what differs.
	 */
	function checkCompacted(bits, selected, out) {
		const wrong = [];
		const lists = [
			['full', out.full, selected, out.args.subarray(0, 4)],
			['capped', out.capped, Math.min(selected, CAP), out.args.subarray(4, 8)],
			['cleared', out.cleared, selected, out.args.subarray(8, 12)]
		];
		for (const [name, list, count, args] of lists) {
			if (args[0] !== 6 || args[1] !== count || args[2] !== 0 || args[3] !== 0) {
				wrong.push(`${name} args [${Array.from(args)}], ${count} expected`);
			}
			let i = 0;
			let first = -1;
			for (let w = 0; w < bits.length && i < count; w++) {
				for (let word = bits[w]; word !== 0 && i < count; word &= word - 1) {
					const row = w * 32 + (31 - Math.clz32(word & -word));
					if (list[i] !== row && first < 0) first = i;
					i++;
				}
			}
			if (first >= 0) wrong.push(`${name} differs from index ${first}`);
		}
		let left = 0;
		for (const word of out.scratch) if (word !== 0) left++;
		if (left) wrong.push(`scratch: ${left} words left set`);
		return wrong.length ? wrong.join('; ') : 'ok';
	}

	onMount(async () => {
		try {
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE ${TABLE} AS SELECT
					CASE WHEN i % 13 = 0 THEN NULL ELSE (i % 3000 - 1500)::SMALLINT END AS small,
					CASE WHEN i % 13 = 0 THEN NULL ELSE (hash(i) % 10000000)::INTEGER END AS medium,
					CASE WHEN i % 13 = 0 THEN NULL ELSE (random() * 2000 - 1000)::REAL END AS r,
					CASE WHEN i % 13 = 0 THEN NULL ELSE random() * 2000 - 1000 END AS d,
					CASE WHEN i % 13 = 0 THEN NULL ELSE ['a', 'b', 'c', 'd', 'e'][1 + i % 5] END AS cat,
					'm' || (hash(i) % 300)::VARCHAR AS many
				FROM range(${ROWS}) r(i)
			`);
			// The categories' identity ids, as a mark coloured by them would ask for.
			await queryEngine.ensureColumns(TABLE, { categorical: ['cat', 'many'] });
			if (!(await gpuCoordinator.ready)) throw new Error('no WebGPU device');
			const device = gpuCoordinator.device;
			status = 'Counting…';
			const out = [];
			for (let at = 0; at < CASES.length; at++) {
				const c = CASES[at];
				const gpu = await countOnGpu(device, c.parts, at);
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
					compacted: gpu.compacted,
					lookup: gpu.lookup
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
			<tr
				><th>case</th><th>GPU</th><th>SQL</th><th>difference</th><th>tail bits</th><th>compacted</th
				><th>lookup</th></tr
			>
		</thead>
		<tbody>
			{#each rows as row (row.case)}
				<tr
					class:differs={row.difference !== 0 ||
						row.tailBits !== 0 ||
						row.compacted !== 'ok' ||
						row.lookup !== 'ok'}
				>
					<td>{row.case}</td>
					<td>{row.gpu}</td>
					<td>{row.sql}</td>
					<td>{row.difference}</td>
					<td>{row.tailBits}</td>
					<td>{row.compacted}</td>
					<td>{row.lookup}</td>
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
