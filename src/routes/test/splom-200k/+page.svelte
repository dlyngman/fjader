<script>
	/**
	 * A scatter plot matrix over 231 083 rows (flights-200k): N columns, N × N
	 * dots marks on one table, no selection. What a table's resident columns
	 * are for: each column is read and uploaded once, whichever marks draw it.
	 *
	 *   ?resident=0  every mark draws from a query result, as before resident
	 *                columns (a `limit` above the row count refuses it): the
	 *                same page to compare with.
	 *   ?cull=0      every row drawn (no culling), to compare with it.
	 *   ?k=N         rows a cell keeps, in place of the rule's (from the
	 *                opacity); ?cell=N a cell's side in CSS px, in place of
	 *                the radius's; ?sat=N rows a cell counts (what its bottom
	 *                kept row may stand for): to measure the culling's rules.
	 *   ?capture=1   adds "Save captures": every chart read back once at rest,
	 *                saved as captures-splom-<variant>.json for
	 *                scripts/measure/captures.py (a culled run against
	 *                ?cull=0: how much of the picture culling changes).
	 *   ?fill=1      a colour by a measure (delay): one more column.
	 *   ?fit=1       ONE chart (delay by distance) that fits its y axis to the
	 *                rows in view (`fitDomain="y"`): zoom or pan x and y
	 *                follows, with no query result behind the mark. One
	 *                chart, since charts with the same axis label share a
	 *                scale and would follow each other anyway.
	 *
	 * "Save log" writes qlog-splom200k.json: every statement sent, the
	 * `writeBuffer` calls and bytes since the page loaded, and the column
	 * store's count and bytes. One run a variant: these are counts.
	 */
	import { loadParquet } from '@uwdata/mosaic-sql';
	import { initFjader } from '$lib';
	import { onDestroy, onMount } from 'svelte';
	import { page } from '$app/state';
	import { ChartContainer, Frame, AxisLeft, AxisBottom, DotsMark } from '$lib/components';
	import { attachQueryLog } from '$lib/query-engine/debug/query-log';
	import { captureCases, saveCaptures } from '../capture-net.js';

	const { queryEngine, gpuCoordinator } = initFjader();
	const params = page.url.searchParams;
	const CULL = params.get('cull') !== '0';
	const K = Number(params.get('k')) || null;
	const CELL = Number(params.get('cell')) || null;
	const SAT = Number(params.get('sat')) || null;
	const CAPTURE = params.get('capture') === '1';
	// Before any mark sets up, which reads them; readback before a canvas configures.
	if (!CULL) gpuCoordinator.cullFrom = Infinity;
	gpuCoordinator.cullK = K;
	gpuCoordinator.cullCell = CELL;
	gpuCoordinator.cullSaturate = SAT;
	if (CAPTURE) gpuCoordinator.readbackEnabled = true;
	const CAPTURE_VARIANT = `${CULL ? 'cull' : 'nocull'}${K ? `-k${K}` : ''}${CELL ? `-cell${CELL}` : ''}${SAT ? `-sat${SAT}` : ''}`;
	const RESIDENT = page.url.searchParams.get('resident') !== '0';
	const FILL = page.url.searchParams.get('fill') === '1';
	const FIT = page.url.searchParams.get('fit') === '1';
	const COLUMNS = ['delay', 'distance', 'time'];
	/** The charts drawn, as [x, y]: the whole matrix, or one to see a fit on. */
	const CELLS = FIT ? [['distance', 'delay']] : COLUMNS.flatMap((y) => COLUMNS.map((x) => [x, y]));
	const ROWS = 231083;

	const log = attachQueryLog(queryEngine);
	onDestroy(() => log.detach());

	// Every upload from here on, counted where it is made: no allocation.
	const writes = { calls: 0, bytes: 0 };
	if (typeof GPUQueue !== 'undefined' && !GPUQueue.prototype.__splomCounted) {
		const writeBuffer = GPUQueue.prototype.writeBuffer;
		GPUQueue.prototype.writeBuffer = function (buffer, offset, data, dataOffset, size) {
			const counts = globalThis.__splomWrites;
			if (counts) {
				counts.calls++;
				counts.bytes += size ?? data.byteLength - (dataOffset ?? 0);
			}
			return writeBuffer.call(this, buffer, offset, data, dataOffset, size);
		};
		GPUQueue.prototype.__splomCounted = true;
	}
	globalThis.__splomWrites = writes;
	onDestroy(() => (globalThis.__splomWrites = null));

	// Why a mark stays on a query result (MarkLifecycleV2 says so at debug
	// level): kept for the log, so a run that shares nothing says why.
	const refusals = [];
	const debug = console.debug;
	console.debug = (...args) => {
		if (typeof args[0] === 'string' && args[0].startsWith('fjader:')) refusals.push(args[0]);
		debug.apply(console, args);
	};
	onDestroy(() => (console.debug = debug));

	let isLoaded = $state(false);
	let loadError = $state(null);
	let saved = $state('');

	onMount(async () => {
		try {
			await queryEngine.exec([
				loadParquet('flights', `${window.location.origin}/data/flights-200k.parquet`).toString()
			]);
			isLoaded = true;
		} catch (error) {
			loadError = error.message;
		}
	});

	let capturing = $state(false);
	/** Every chart once at rest, as one state: the picture, not a session. */
	async function saveCaptureRun() {
		capturing = true;
		try {
			const out = [];
			await captureCases(gpuCoordinator, 'rest', [...document.querySelectorAll('.case')], out);
			saved = saveCaptures('splom-200k', `captures-splom-${CAPTURE_VARIANT}.json`, out, {
				variant: CAPTURE_VARIANT
			});
		} finally {
			capturing = false;
		}
	}

	function save() {
		const columns = gpuCoordinator.tableColumns.stats();
		const variant = `${RESIDENT ? 'resident' : 'result'}${FILL ? '-fill' : ''}`;
		log.download('qlog-splom200k.json', {
			variant,
			rows: ROWS,
			charts: CELLS.length,
			writes: { ...writes },
			tableColumns: columns,
			refusals
		});
		saved =
			`${variant}: ${writes.calls} writeBuffer calls, ${(writes.bytes / 1e6).toFixed(1)} MB; ` +
			`${columns.columns} resident columns, ${(columns.bytes / 1e6).toFixed(1)} MB`;
	}
</script>

<div class="page">
	<h1>Scatter plot matrix, 231 083 rows</h1>
	<p>
		{RESIDENT ? 'Resident columns' : 'Query results (?resident=0)'}{FILL
			? ', coloured by delay'
			: ''}.
		<button onclick={save} disabled={!isLoaded}>Save log</button>
		{#if CAPTURE}
			<button onclick={saveCaptureRun} disabled={!isLoaded || capturing}>
				{capturing ? 'Capturing…' : `Save captures (${CAPTURE_VARIANT})`}
			</button>
		{/if}
		{saved}
	</p>
	{#if loadError}
		<p>Error loading data: {loadError}</p>
	{:else if isLoaded}
		<div class="matrix" style:grid-template-columns={`repeat(${FIT ? 1 : COLUMNS.length}, 1fr)`}>
			{#each CELLS as [x, y] (`${x}|${y}`)}
				<div class="cell case">
					<h3>{y} by {x}</h3>
					<div class="chart">
						<ChartContainer xLabel={x} yLabel={y}>
							<Frame />
							<AxisLeft />
							<AxisBottom />
							<DotsMark
								table="flights"
								{x}
								{y}
								fill={FILL ? 'delay' : null}
								r={1}
								opacity={0.2}
								tooltip={false}
								fitDomain={FIT ? 'y' : undefined}
								limit={RESIDENT ? undefined : ROWS * 10}
							/>
						</ChartContainer>
					</div>
				</div>
			{/each}
		</div>
	{:else}
		<p>Loading…</p>
	{/if}
</div>

<style>
	.page {
		padding: 16px;
	}
	.matrix {
		display: grid;
		gap: 8px;
	}
	.cell {
		height: 260px;
		display: flex;
		flex-direction: column;
	}
	/* The capture net's case title, small: the chart keeps the cell. */
	.cell h3 {
		margin: 0;
		font-size: 11px;
		font-weight: normal;
	}
	.chart {
		flex: 1;
		min-height: 0;
	}
</style>
