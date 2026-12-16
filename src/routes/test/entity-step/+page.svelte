<script lang="ts">
	/**
	 * Do the entity step's kernels, and a morph past one dispatch's limit, give
	 * on this device what their JS twins give?
	 *
	 * A long table of 500 000 entities in 10 periods, about a tenth of them
	 * missing from each and some values NULL: some 4.5 million rows, more than
	 * the 4 194 240 one dispatch covers without striding. Periods are selected
	 * in turn through the library's own mask, and after each the set gathered
	 * (EntityColumns) is read back and compared word for word with the twins'
	 * (EntityShader), and its entities counted against the database. The turns
	 * hold what can go wrong: back to an earlier period, a change before the
	 * last one landed, and entities that leave, rest and come back.
	 *
	 * Then the two resolves over as many rows, which are to come out exact.
	 *
	 * Runs at load and saves entity-step.json. No chart is drawn. Its times are
	 * from submit to done on the page's clock, an upper bound: not GPU times.
	 */
	import { onMount } from 'svelte';
	import { initFjader } from '$lib';
	import { EntityColumns, type EntitySet } from '$lib/gpu/EntityColumns';
	import {
		EMPTY_VALUE,
		gatherEntitiesReference,
		presenceReference,
		scatterReference,
		sweepReference
	} from '$lib/gpu/EntityShader';
	import {
		resolvePipelineFor,
		scaledResolvePipelineFor,
		workgroupsFor
	} from '$lib/gpu/ResolveShader';
	import { tableColumnExpr, type TableColumnSpec } from '$lib/query-engine/table-columns';

	const { queryEngine, gpuCoordinator } = initFjader();
	const TABLE = 'entity_step';
	const ENTITIES = 500_000;
	const PERIODS = 10;
	const CHANNELS = ['x', 'r'] as const;
	/** The periods in turn, and whether each lands before the next. */
	const TURNS: [period: number, lands: boolean][] = [
		[0, true],
		[1, true],
		[2, true],
		[9, true],
		[3, false],
		[4, false],
		[5, true],
		[0, true]
	];

	type Line = { check: string; result: string; ok: boolean };
	let lines = $state<Line[]>([]);
	let status = $state('Loading…');
	const say = (check: string, ok: boolean, result = ok ? 'ok' : 'differs') =>
		(lines = [...lines, { check, result, ok }]);

	const spec = {
		slot: { encoding: 'slot', expr: '"e"' },
		p: { encoding: 'f32', expr: '"p"' },
		x: { encoding: 'f32', expr: '"x"' },
		r: { encoding: 'f32', expr: '"r"' }
	} satisfies Record<string, TableColumnSpec>;
	type Name = keyof typeof spec;

	async function readBack(device: GPUDevice, buffer: GPUBuffer, bytes: number) {
		const copy = device.createBuffer({
			size: bytes,
			usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
		});
		const encoder = device.createCommandEncoder();
		encoder.copyBufferToBuffer(buffer, 0, copy, 0, bytes);
		device.queue.submit([encoder.finish()]);
		await copy.mapAsync(GPUMapMode.READ);
		const words = new Uint32Array(copy.getMappedRange().slice(0));
		copy.destroy();
		return words;
	}

	/** How many words differ, and the first. */
	function compare(got: Uint32Array, want: Uint32Array): string {
		let differ = 0;
		let first = -1;
		for (let i = 0; i < want.length; i++) {
			if (got[i] === want[i]) continue;
			if (first < 0) first = i;
			differ++;
		}
		return differ ? `${differ} of ${want.length} differ, from ${first}` : 'ok';
	}

	const popcount = (words: Uint32Array) => {
		let n = 0;
		for (let word of words) for (; word !== 0; word &= word - 1) n++;
		return n;
	};

	/** `run`, and what the device said of it. */
	async function validated<T>(device: GPUDevice, run: () => Promise<T>): Promise<[T, string]> {
		device.pushErrorScope('validation');
		const result = await run();
		return [result, (await device.popErrorScope())?.message ?? 'ok'];
	}

	async function entitySteps(device: GPUDevice, rows: number) {
		const tableVersion = queryEngine.tableVersion(TABLE);
		const read = (name: Name) => (signal?: AbortSignal) =>
			queryEngine.readTableColumn(TABLE, spec[name], { signal });
		const acquire = (name: Name) =>
			gpuCoordinator.tableColumns.acquire(
				{ table: TABLE, tableVersion, expr: tableColumnExpr(spec[name]), order: 'rowid' },
				read(name)
			);
		const [slots, p, x, r] = (['slot', 'p', 'x', 'r'] as const).map(acquire);
		await Promise.all([slots, p, x, r].map((c) => c.ready));
		for (const c of [slots, p, x, r]) if (c.error) throw new Error(c.error);

		// The same columns for the twins.
		const js = {} as Record<Name, Float32Array>;
		for (const name of ['slot', 'p', 'x', 'r'] as const) {
			const values = new Float32Array(rows);
			let at = 0;
			for (const batch of await read(name)()) {
				values.set(batch, at);
				at += batch.length;
			}
			js[name] = values;
		}
		const words = (values: Float32Array) => new Uint32Array(values.buffer);

		const masks = gpuCoordinator.tableMasks;
		const mask = masks.acquire(
			{
				table: TABLE,
				tableVersion,
				order: 'rowid',
				clauses: [{ id: 'period', expr: tableColumnExpr(spec.p) }]
			},
			rows,
			() => read('p')
		);

		let gathered: { to: EntitySet; from: EntitySet | null } | null = null;
		const entities = new EntityColumns({
			// Encoded here, not by the coordinator: no chart draws.
			host: {
				device,
				registerEntityWork() {},
				removeEntityWork() {},
				retire: (buffer) => buffer.destroy()
			},
			label: 'entity-step',
			charts: () => [],
			key: { table: TABLE, tableVersion, order: 'by:e' },
			rows,
			entities: ENTITIES,
			channels: CHANNELS,
			onGathered: (to, from) => (gathered = { to, from })
		});
		entities.setSources({ slots, columns: { x, r }, test: { kind: 'bits', bits: mask } });

		const frame = async () => {
			const encoder = device.createCommandEncoder();
			masks.encode(encoder);
			if (entities.prepare(encoder)) {
				const pass = encoder.beginComputePass();
				entities.dispatch(pass);
				pass.end();
			}
			const started = performance.now();
			device.queue.submit([encoder.finish()]);
			await device.queue.onSubmittedWorkDone();
			return performance.now() - started;
		};

		// The twins' state, moved as EntityColumns moves the device's.
		const twinSet = () => ({
			x: new Uint32Array(ENTITIES),
			r: new Uint32Array(ENTITIES),
			alpha: new Uint32Array(ENTITIES),
			present: new Uint32Array(Math.ceil(ENTITIES / 32))
		});
		const rowOf = new Uint32Array(ENTITIES);
		let front = twinSet();
		let back = twinSet();
		let sweepDue = false;
		let back0 = 0;
		const times: number[] = [];

		for (const [period, lands] of TURNS) {
			const name = `period ${period}${lands ? '' : ' (the next comes before it lands)'}`;
			masks.setBounds(mask, 'period', period, period);
			const [ms, said] = await validated(device, frame);
			times.push(ms);
			if (said !== 'ok') say(`${name}: the device`, false, said);

			if (sweepDue) {
				for (const c of CHANNELS) sweepReference(front.present, ENTITIES, EMPTY_VALUE, front[c]);
				sweepReference(front.present, ENTITIES, 0, rowOf);
				sweepDue = false;
			}
			const bits = new Uint32Array(Math.ceil(rows / 32));
			for (let i = 0; i < rows; i++) if (js.p[i] === period) bits[i >> 5] |= 1 << (i & 31);
			back.present.fill(0);
			scatterReference(js.slot, bits, rows, ENTITIES, rowOf, back.present);
			for (const c of CHANNELS) gatherEntitiesReference(words(js[c]), rowOf, ENTITIES, back[c]);
			presenceReference(back.present, ENTITIES, back.alpha);

			if (!gathered) throw new Error(`${name}: nothing was gathered`);
			const { to, from }: { to: EntitySet; from: EntitySet | null } = gathered;
			gathered = null;
			const wrong: string[] = [];
			const check = async (what: string, buffer: GPUBuffer | null, want: Uint32Array) => {
				const said = compare(await readBack(device, buffer!, want.byteLength), want);
				if (said !== 'ok') wrong.push(`${what}: ${said}`);
			};
			for (const c of CHANNELS) await check(c, to.columns[c].buffer, back[c]);
			await check('alpha', to.alpha.buffer, back.alpha);
			await check('present', to.present.buffer, back.present);
			// What the next morph starts from: swept.
			if (from) {
				for (const c of CHANNELS) await check(`from ${c}`, from.columns[c].buffer, front[c]);
				await check('from alpha', from.alpha.buffer, front.alpha);
			}
			const here = popcount(back.present);
			const counted = await queryEngine.query(
				`SELECT count(DISTINCT e)::DOUBLE AS n FROM ${TABLE} WHERE p = ${period}`
			);
			const inSql = Number((counted.get(0) as { n: number }).n);
			if (inSql !== here) wrong.push(`${here} entities, ${inSql} in SQL`);
			const stats = `${here} entities, ${popcount(rowOf.map((v) => (v ? 1 : 0))) - here} leaving`;
			say(name, wrong.length === 0, wrong.join('; ') || `ok: ${stats}`);
			back0 += here;

			if (lands) {
				entities.landed(to);
				[front, back] = [back, front];
				sweepDue = true;
			}
		}
		if (back0 === 0) throw new Error('no entity was ever present');
		// Nothing changed: nothing to do but the last landing's sweep, then nothing at all.
		await frame();
		const idle = entities.prepare(device.createCommandEncoder());
		say('at rest', !idle, idle ? 'still has work' : 'ok: no work');
		entities.destroy();
		masks.release(mask);
		for (const c of [slots, p, x, r]) gpuCoordinator.tableColumns.release(c);
		return times;
	}

	/** A resolve of `count` rows half way from i % 1024 to 512 more: 256 more, exactly. */
	async function resolves(device: GPUDevice, count: number) {
		const storage = (data: Float32Array<ArrayBuffer> | null) => {
			const buffer = device.createBuffer({
				size: count * 4,
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
			});
			if (data) device.queue.writeBuffer(buffer, 0, data);
			return buffer;
		};
		const values = (add: number) => {
			const out = new Float32Array(count);
			for (let i = 0; i < count; i++) out[i] = (i % 1024) + add;
			return out;
		};
		const from = storage(values(0));
		const to = storage(values(512));
		const want = new Uint32Array(values(256).buffer);
		for (const scaled of [false, true]) {
			const { pipeline, layout } = scaled
				? scaledResolvePipelineFor(device, 'linear')
				: resolvePipelineFor(device);
			const resolved = storage(null);
			const data = new DataView(new ArrayBuffer(scaled ? 64 : 12));
			data.setUint32(0, count, true);
			data.setFloat32(4, 0.5, true);
			// The unit scale: from, to and now.
			if (scaled) for (const at of [16, 32, 48]) data.setFloat32(at + 8, 1, true);
			const [got, said] = await validated(device, async () => {
				const encoder = device.createCommandEncoder();
				const pass = encoder.beginComputePass();
				pass.setPipeline(pipeline);
				pass.setBindGroup(
					0,
					device.createBindGroup({
						layout,
						entries: [from, to, resolved].map((buffer, binding) => ({
							binding,
							resource: { buffer }
						}))
					})
				);
				(pass as unknown as { setImmediates(at: number, data: ArrayBuffer): void }).setImmediates(
					0,
					data.buffer as ArrayBuffer
				);
				pass.dispatchWorkgroups(workgroupsFor(count));
				pass.end();
				device.queue.submit([encoder.finish()]);
				return readBack(device, resolved, count * 4);
			});
			const result = said === 'ok' ? compare(got, want) : said;
			say(`${scaled ? 'pixel-space' : 'plain'} resolve, ${count} rows`, result === 'ok', result);
			resolved.destroy();
		}
		from.destroy();
		to.destroy();
	}

	onMount(async () => {
		let times: number[] = [];
		let rows = 0;
		try {
			await queryEngine.exec(`
				CREATE OR REPLACE TABLE ${TABLE} AS SELECT e, p,
					CASE WHEN hash(e, p, 1) % 97 = 0 THEN NULL ELSE (hash(e, p, 2) % 100000)::REAL END AS x,
					(hash(e, p, 3) % 1000)::REAL AS r
				FROM (
					SELECT 'entity_' || e AS e, p::INTEGER AS p
					FROM range(${PERIODS}) a(p), range(${ENTITIES}) b(e)
				) WHERE hash(e, p) % 10 <> 0 ORDER BY p, hash(e)
			`);
			const table = await queryEngine.tableRows(TABLE);
			if (table.ok === false) throw new Error(table.why);
			rows = table.rows;
			const facts = await queryEngine.tableEntities(TABLE, '"e"');
			const unique = await queryEngine.entitiesUniqueAt(TABLE, '"e"', '"p"');
			say(
				'the table',
				facts.count === ENTITIES && !facts.unique && unique,
				`${rows} rows, ${facts.count} entities, one row an entity and period: ${unique}`
			);
			if (!(await gpuCoordinator.ready)) throw new Error('no WebGPU device');
			const device = gpuCoordinator.device!;
			status = 'Comparing…';
			times = await entitySteps(device, rows);
			for (const count of [1000, 65535 * 64, 65535 * 64 + 1, rows]) await resolves(device, count);
		} catch (error) {
			say('the run', false, error instanceof Error ? error.message : String(error));
		}
		const failed = lines.filter((line) => !line.ok).length;
		const blob = new Blob(
			[
				JSON.stringify(
					{
						userAgent: navigator.userAgent,
						rows,
						entities: ENTITIES,
						failed,
						lines,
						submitToDoneMs: times.map((t) => Math.round(t * 100) / 100)
					},
					null,
					2
				)
			],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = 'entity-step.json';
		a.click();
		URL.revokeObjectURL(a.href);
		status = `Done: ${failed ? `${failed} FAILED` : 'all ok'}. entity-step.json saved.`;
	});
</script>

<div class="page">
	<h1>The entity step against its twins</h1>
	<p>{status}</p>
	<table>
		<tbody>
			{#each lines as line (line.check)}
				<tr class:differs={!line.ok}><td>{line.check}</td><td>{line.result}</td></tr>
			{/each}
		</tbody>
	</table>
</div>

<style>
	.page {
		padding: 16px;
		font-family: system-ui, sans-serif;
	}
	td {
		padding: 2px 12px 2px 0;
	}
	.differs {
		color: #b00020;
	}
</style>
