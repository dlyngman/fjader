/**
 * What a brush's pixel bins cost in each engine, by how their SQL is written,
 * and the engine facts that form rests on (buildBinExpr). The numbers and the
 * decision: docs/duckdb-upgrade.md, "A brush's pixel bins". Run both after
 * upgrading either engine, from the repo's root:
 *
 *   node scripts/measure/bin_expr.mjs native
 *   node scripts/measure/bin_expr.mjs wasm
 *
 * `native` is the node package the tests run on, `wasm` the browser's engine,
 * here in node: one thread, no page. About half a minute each.
 */
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const WASM = process.argv[2] === 'wasm';
if (!WASM && process.argv[2] !== 'native') {
	console.error('Usage: node scripts/measure/bin_expr.mjs native|wasm');
	process.exit(1);
}

/** Rows as arrays, in the select's order. */
async function open() {
	if (!WASM) {
		const duckdb = require('duckdb');
		const db = new duckdb.Database(':memory:');
		return (sql) =>
			new Promise((res, rej) =>
				db.all(sql, (e, rows) => (e ? rej(e) : res(rows.map((r) => Object.values(r)))))
			);
	}
	const dist = path.dirname(require.resolve('@duckdb/duckdb-wasm'));
	const duckdb = require('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
	const bundle = (name) => ({ mainModule: path.join(dist, `duckdb-${name}.wasm`), mainWorker: '' });
	const db = await duckdb.createDuckDB(
		{ mvp: bundle('mvp'), eh: bundle('eh') },
		new duckdb.VoidLogger(),
		duckdb.NODE_RUNTIME
	);
	await db.instantiate(() => {});
	db.open({});
	const conn = db.connect();
	return async (sql) => {
		const table = conn.query(sql);
		const cols = table.schema.fields.map((_, i) => table.getChildAt(i));
		return Array.from({ length: table.numRows }, (_, r) => cols.map((c) => c.get(r)));
	};
}

const query = await open();
const one = async (sql) => (await query(sql))[0][0];
const dbl = (x) => `CAST('${x}' AS DOUBLE)`;
console.log(`${process.argv[2]}: DuckDB ${await one('SELECT version()')}`);

// --- The forms' cost -------------------------------------------------------

const ROWS = WASM ? 1e6 : 5e6;
const PX = 600;
const BINS = 3 * PX;
const LN = Math.log(1e6);
await query(`CREATE TABLE t AS
	SELECT CASE WHEN i % 100 = 0 THEN NULL WHEN i % 101 = 0 THEN 0 WHEN i % 103 = 0 THEN -5
		ELSE exp(random() * ${LN}) END::DOUBLE AS v, random() AS w
	FROM range(${ROWS}) r(i)`);

const symlog = (v) => `SIGN(${v}) * LN(1 + ABS(${v} / ${dbl(1)}))`;
const spaces = {
	// [the row's place, the window's start in the space, its two ends in data values]
	linear: ['v', -999998, 999999, -999998, 1999999],
	log: ['LN(v)', -LN, LN, Math.exp(-LN), Math.exp(2 * LN)],
	symlog: [symlog('v'), -Math.log1p(1e6), Math.log1p(1e6), -1e6, Math.expm1(2 * Math.log1p(1e6))]
};
const forms = {
	/** The bin compared, in the space: as it was before the axis had one. */
	'bin compared': ([at, d0, span], guard) => {
		const fine = `FLOOR((${at} - ${dbl(d0)}) * ${dbl(PX / span)})`;
		return `CASE ${guard} WHEN ${fine} < 0 THEN -1 WHEN ${fine} >= ${BINS} THEN ${BINS} ELSE CAST(${fine} AS INTEGER) END`;
	},
	/** The logarithm written once. LEAST and GREATEST skip a NULL, so it is caught first. */
	'GREATEST/LEAST': ([at, d0, span], guard) => {
		const fine = `FLOOR((${at} - ${dbl(d0)}) * ${dbl(PX / span)})`;
		return `CASE WHEN v IS NULL THEN NULL ${guard} ELSE CAST(GREATEST(${dbl(-1)}, LEAST(${dbl(BINS)}, ${fine})) AS INTEGER) END`;
	},
	/** The value compared, in data values: buildBinExpr's. */
	'value compared': ([at, d0, span, lo, hi]) =>
		`CASE WHEN v < ${dbl(lo)} THEN -1 WHEN v >= ${dbl(hi)} THEN ${BINS} ELSE CAST(FLOOR((${at} - ${dbl(d0)}) * ${dbl(PX / span)}) AS INTEGER) END`
};

const cases = [];
for (const [space, args] of Object.entries(spaces)) {
	const guard = space === 'log' ? 'WHEN v <= 0 THEN -1' : 'WHEN false THEN 0';
	for (const [form, write] of Object.entries(forms)) {
		cases.push({ space, form, expr: write(args, guard), ms: [] });
	}
}
if (!WASM) await query('SET threads = 1');
// In turns, so a slow stretch of the machine falls on every form.
for (let round = 0; round < 7; round++) {
	for (const c of cases) {
		const t0 = performance.now();
		await query(`SELECT b, count(*), sum(w) FROM (SELECT ${c.expr} AS b, w FROM t) GROUP BY b`);
		c.ms.push(performance.now() - t0);
	}
}
console.log(`\nA table grouped by the bin, ${ROWS / 1e6}M rows, one thread, median of 7:`);
for (const c of cases) {
	const ms = c.ms.sort((a, b) => a - b)[3].toFixed(0);
	const same = cases.find((o) => o.space === c.space);
	const differ = await one(
		`SELECT count(*)::INTEGER FROM t WHERE (${c.expr}) IS DISTINCT FROM (${same.expr})`
	);
	console.log(
		`  ${c.space.padEnd(7)} ${c.form.padEnd(15)} ${ms.padStart(5)} ms`,
		`${differ} rows in another bin`
	);
}

// --- The facts it rests on -------------------------------------------------

const attempt = async (sql) => {
	try {
		return String(await one(sql));
	} catch (e) {
		return `error: ${e.message.split('\n')[0]}`;
	}
};
console.log('\nLN(0):', await attempt(`SELECT LN(${dbl(0)})`));
console.log('LN(-1):', await attempt(`SELECT LN(${dbl(-1)})`));
console.log(
	'NaN >= the largest DOUBLE:',
	await attempt(`SELECT ${dbl('nan')} >= ${dbl(Number.MAX_VALUE)}`)
);

// A number written bare is a DECIMAL; a quoted one is parsed as a DOUBLE.
let bare = 0;
let quoted = 0;
const LITERALS = 20000;
for (let i = 0; i < LITERALS; i += 500) {
	const xs = Array.from(
		{ length: 500 },
		() => (Math.random() - 0.5) * 10 ** (Math.random() * 12 - 4)
	);
	const [row] = await query(
		`SELECT ${xs.map((x) => `CAST(${x} AS DOUBLE), ${dbl(x)}`).join(', ')}`
	);
	xs.forEach((x, k) => {
		if (row[2 * k] !== x) bare++;
		if (row[2 * k + 1] !== x) quoted++;
	});
}
console.log(`Literals not read back exactly, of ${LITERALS}: ${bare} bare, ${quoted} quoted`);

// The rows' bin from LN against the brush's from Math.log, for values on bin
// edges and powers of ten, over many domains.
let values = 0;
let logs = 0;
let bins = 0;
let most = 0;
for (let n = 0; n < 40; n++) {
	const lo = n < 8 ? 10 ** (n - 4) : Math.exp(Math.random() * 20 - 10);
	const hi = n < 8 ? lo * 10 ** (1 + (n % 6)) : lo * Math.exp(0.5 + Math.random() * 14);
	const px = n < 8 ? PX : 200 + Math.floor(Math.random() * 1000);
	const span = Math.log(hi) - Math.log(lo);
	const d0 = Math.log(lo) - span;
	const k = px / span;
	const xs = Array.from({ length: px + 1 }, (_, b) => Math.exp(d0 + (px + b) / k));
	for (let d = -8; d <= 12; d++) if (10 ** d >= lo && 10 ** d <= hi) xs.push(10 ** d);
	const list = xs.map((x, i) => `(${i}, '${x}')`).join(', ');
	const rows = await query(`SELECT i, LN(x::DOUBLE) FROM (VALUES ${list}) r(i, x)`);
	for (const [i, ln] of rows) {
		values++;
		const log = Math.log(xs[i]);
		if (ln !== log) logs++;
		const off = Math.abs(Math.floor((ln - d0) * k) - Math.floor((log - d0) * k));
		if (off > 0) bins++;
		most = Math.max(most, off);
	}
}
console.log(
	`LN against Math.log on ${values} bin edges: ${logs} differ in the last bits, ${bins} in the bin (by ${most} at most)`
);
