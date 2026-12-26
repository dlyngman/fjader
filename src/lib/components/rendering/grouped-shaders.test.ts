import { beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scaleTemplateSystem } from '$lib/gpu/ScaleTemplateSystem';
import { GROUPED_BAND_WGSL } from '$lib/gpu/sub-band';
import { isNegativeOrNanExpr } from '$lib/gpu/NanShaderLib';

/**
 * The shaders of every driver that splits a band into sub-bands, as the driver
 * hands them to its renderer: within WebGPU's default storage buffers a stage,
 * and valid WGSL (naga, where it is installed; not Chrome's compiler).
 */

interface Kernel {
	name: string;
	code: string;
	bindings: { binding: number; type?: string; source?: string }[];
}
interface Init {
	markShaderCode: string;
	rendererDefinition: unknown;
	dataBindingConfig: { type: string; visibility: number }[];
	kernels?: Kernel[];
	placement?: { kernels: Kernel[] };
}

const mounted: Init[] = [];
vi.mock('./RendererHost.svelte', () => ({
	RendererHost: class {
		renderer = null;
		error = null;
		mount({ init }: { init: Init }) {
			mounted.push(init);
		}
	}
}));

beforeAll(() => {
	(globalThis as Record<string, unknown>).GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
});

/** What each driver mounts, by name, for the scale types it can meet on a band axis. */
async function shaders() {
	const { dotsDriver } = await import('./DotsDriver.svelte');
	const { rectsDriver } = await import('./RectsDriver.svelte');
	const { rulesDriver } = await import('./RulesDriver.svelte');
	const { areasDriver } = await import('./AreasDriver.svelte');
	const { linesDriver } = await import('./LinesDriver.svelte');
	const out: [string, Init, (readonly [string, string])[]][] = [];
	const xBand = ['band', 'linear'] as const;
	const yBand = ['linear', 'band'] as const;
	for (const fx of [null, 'species']) {
		const context = { chartContext: { fx }, webGPUContext: {}, gpuCoordinator: {} } as never;
		const faceted = fx ? ' faceted' : '';
		const add = (name: string, make: () => unknown, pairs: (readonly [string, string])[]) => {
			mounted.length = 0;
			make();
			out.push([`${name}${faceted}`, mounted[0], pairs]);
		};
		add('dots', () => dotsDriver(context, {} as never), [
			xBand,
			yBand,
			['band', 'band'],
			['linear', 'time']
		]);
		add('rects', () => rectsDriver(context, {} as never), [xBand, yBand]);
		// A histogram's: its geometry kernel binds the seams of a rebin too.
		for (const binnedAxis of ['x', 'y'] as const) {
			const make = () => rectsDriver(context, { binnedAxis } as never);
			add(`rects binned on ${binnedAxis}`, make, [xBand, yBand, ['linear', 'linear']]);
		}
		// A violin's bars: bins along one axis, across the bands of the other.
		for (const spreadBand of ['x', 'y'] as const) {
			const bars = { spreadBand, binnedAxis: spreadBand === 'x' ? 'y' : 'x' } as never;
			const pairs: (readonly [string, string])[] =
				spreadBand === 'x' ? [xBand, ['band', 'time']] : [yBand, ['log', 'band']];
			add(`histogram-violin on ${spreadBand}`, () => rectsDriver(context, bars), pairs);
		}
		for (const curve of ['linear', 'monotone-x', 'monotone-y'] as const) {
			for (const band of ['x', 'y'] as const) {
				// Its path runs along the other axis: an area on x is horizontal.
				const orientation = band === 'x' ? 'horizontal' : 'vertical';
				const dimAxis = band === 'x' ? 'y' : 'x';
				const pairs: (readonly [string, string])[] =
					band === 'x' ? [xBand, ['band', 'time']] : [yBand, ['log', 'band']];
				const area = { curve, orientation, spreads: true } as never;
				add(`violin on ${band}, ${curve}`, () => areasDriver(context, area), pairs);
				for (const spreadEdge of ['top', 'bottom'] as const) {
					const line = { curve, dimAxis, spreadEdge } as never;
					const name = `violin outline on ${band}, ${spreadEdge}, ${curve}`;
					add(name, () => linesDriver(context, line), pairs);
				}
			}
			const plain = { curve } as never;
			add(`area, ${curve}`, () => areasDriver(context, plain), [['linear', 'linear']]);
			add(`line, ${curve}`, () => linesDriver(context, plain), [['linear', 'linear']]);
		}
		for (const grouped of [true, false]) {
			const kind = grouped ? 'grouped ' : '';
			const rule = { grouped, hasExtent: true } as never;
			const tick = { grouped, hasExtent: true, extentIsBand: true } as never;
			add(`${kind}rules on x`, () => rulesDriver(context, rule, 'x'), [xBand]);
			add(`${kind}rules on y`, () => rulesDriver(context, rule, 'y'), [yBand]);
			add(`${kind}ticks on y`, () => rulesDriver(context, tick, 'y'), [xBand]);
			add(`${kind}ticks on x`, () => rulesDriver(context, tick, 'x'), [yBand]);
		}
	}
	return out;
}

/** The slot table in group 2, which every stage that places a row reads. */
const SLOT_TABLE = 1;

describe('a grouped mark’s shaders', () => {
	// The first to import the drivers, which takes seconds beside the other files.
	it('bind at most the 8 storage buffers a stage has by default', { timeout: 30_000 }, async () => {
		for (const [name, init] of await shaders()) {
			const vertex = init.dataBindingConfig.filter(
				(b) => b.type !== 'uniform' && b.visibility & GPUShaderStage.VERTEX
			).length;
			expect(vertex + SLOT_TABLE, `${name}, draw`).toBeLessThanOrEqual(8);
			for (const kernel of [...(init.kernels ?? []), ...(init.placement?.kernels ?? [])]) {
				const storage = kernel.bindings.filter((b) => (b.type ?? b.source) !== 'uniform').length;
				expect(storage + SLOT_TABLE, `${name}, ${kernel.name}`).toBeLessThanOrEqual(8);
			}
		}
	});

	it('the dots’ pick, with a radius, a group and a mask a row, one less', async () => {
		const [, init] = (await shaders()).find(([name]) => name === 'dots')!;
		const pick = init.kernels!.find((k) => k.name === 'pick')!;
		// Its answer is another pass's (gpu/Picks): x, y, r, mask, group, found and the slots.
		expect(pick.bindings.filter((b) => b.type !== 'uniform').length + SLOT_TABLE).toBe(7);
	});

	it('a violin’s curves and grouped lines have a pick too, no other path or rule, nor a facet', async () => {
		const storage = new Map<string, number>();
		for (const [name, init] of await shaders()) {
			const pick = init.kernels?.find((k) => k.name === 'pick');
			const picked = !name.endsWith(' faceted') && /^(dots|violin on|grouped)/.test(name);
			expect(!!pick, name).toBe(picked);
			if (!pick) continue;
			const kind = name.split(' on ')[0];
			storage.set(kind, pick.bindings.filter((b) => b.type !== 'uniform').length + SLOT_TABLE);
		}
		expect(Object.fromEntries(storage)).toEqual({
			dots: 7,
			violin: 5,
			'grouped rules': 6,
			'grouped ticks': 6
		});
	});

	it('all find the sub-band by the one lookup', async () => {
		for (const [name, init] of await shaders()) {
			const placing = init.placement?.kernels[0].code ?? init.markShaderCode;
			const grouped = !/^(rules|ticks|area|line)/.test(name);
			expect(placing.includes('fn groupedBand('), name).toBe(grouped);
		}
	});

	it('dim by the group’s activity, whatever the colour, and an ungrouped rule by none', async () => {
		const read = 'markColorActivity(select(0u, 1u, ';
		for (const [name, init] of await shaders()) {
			const kernels = init.placement?.kernels;
			const code = kernels?.[0].code ?? init.markShaderCode;
			if (/^(violin|area|line)/.test(name)) continue;
			expect(code.includes(read), name).toBe(!/^(rules|ticks)/.test(name));
			expect(kernels?.[1].code ?? code, name).toContain('min(groupActivity, markActivity(');
			if (!kernels) continue;
			// The geometry kernel leaves it in the record, and the appearance kernel,
			// dispatched after it, reads it there before it writes the opacity.
			expect(kernels.map((k) => k.name)).toEqual(['geometry', 'appearance']);
			expect(code).toContain(`records[i].alpha = ${read}`);
			const appearance = kernels[1].code;
			const at = appearance.indexOf('let groupActivity = records[i].alpha;');
			expect(at).toBeGreaterThan(-1);
			expect(at).toBeLessThan(appearance.indexOf('records[i].alpha = a;'));
		}
	});

	it('a violin’s are measured by one spread, and dim by the band each curve is on', async () => {
		for (const [name, init] of await shaders()) {
			if (!/^(violin|area|line)/.test(name)) continue;
			const violin = name.startsWith('violin');
			const code = init.markShaderCode;
			expect(code.includes('fn spreadPx('), name).toBe(violin);
			expect(code.includes('laneBand(seriesValues['), name).toBe(violin);
			expect(code.includes('laneGroup(seriesValues['), name).toBe(violin);
			if (!violin) continue;
			// No point is left where a value axis would put it, and no id is read raw.
			expect(code, name).not.toMatch(/[^n] enterPx\(/);
			expect(code, name).not.toMatch(/ScaleIndex, seriesValues\[/);
			expect(code, name).toContain(name.includes(' on x') ? 'bandActivityX(' : 'bandActivityY(');
		}
	});

	it('a violin’s bars are placed as its curves are, and dim by band and group from the lane', async () => {
		for (const [name, init] of await shaders()) {
			const kernels = init.placement?.kernels;
			if (!kernels) continue;
			const [geometry, appearance] = kernels.map((k) => k.code);
			const violin = name.startsWith('histogram-violin');
			expect(geometry.includes('fn spreadPx('), name).toBe(violin);
			expect(kernels[0].bindings.some((b) => b.source === 'uniform' && b.binding === 11)).toBe(
				violin
			);
			if (!violin) continue;
			const [axis, lane] = name.includes(' on x') ? ['x', 'x0'] : ['y', 'y0'];
			// Both corners by the curve's own formula, and no category read raw.
			expect(geometry.match(new RegExp(`spreadPx\\(\\w+, ${axis}1, ${lane}, `, 'g'))).toHaveLength(
				2
			);
			expect(geometry).toContain(`let groupId = laneGroup(${lane});`);
			expect(geometry).toContain('bandSpread.groupScale, groupId');
			expect(appearance).toContain(`bandActivity${axis.toUpperCase()}(laneBand(${lane})`);
			// No gap across the band, where two halves meet and a tail has no width to give.
			expect(geometry).toContain(`let i${axis} = 0.0;`);
			expect(geometry).toContain(`let i${axis === 'x' ? 'y' : 'x'} = markConstants.inset`);
		}
	});

	it('test an id for negative and NaN, by its bits, before the cast', () => {
		const test = GROUPED_BAND_WGSL.indexOf(isNegativeOrNanExpr('id'));
		expect(test).toBeGreaterThan(-1);
		expect(test).toBeLessThan(GROUPED_BAND_WGSL.indexOf('u32(id)'));
	});
});

const naga = spawnSync('naga', ['--version']).status === 0;

/** naga over one file, without waiting for it here: the shaders are checked side by side. */
const check = (file: string) =>
	new Promise<string>((resolve) => {
		let said = '';
		const run = spawn('naga', [file]);
		run.stderr.on('data', (chunk) => (said += chunk));
		run.on('close', (code) => resolve(code === 0 ? '' : said || `exit ${code}`));
	});

describe.skipIf(!naga)('a grouped mark’s WGSL (naga)', () => {
	it('compiles, the draw and every kernel', { timeout: 60_000 }, async () => {
		const dir = mkdtempSync(join(tmpdir(), 'fjader-grouped-'));
		const files: [string, string][] = [];
		for (const [name, init, pairs] of await shaders()) {
			const parts: [string, string][] = [
				['draw', init.markShaderCode],
				...[...(init.kernels ?? []), ...(init.placement?.kernels ?? [])].map(
					(k): [string, string] => [k.name, k.code]
				)
			];
			for (const [part, code] of parts) {
				for (const [x, y] of pairs) {
					const what = `${name}, ${part}, ${x}-${y}`;
					const { shaderCode } = scaleTemplateSystem.generateShader(
						{ x, y },
						code,
						init.rendererDefinition as never,
						`test ${what}`
					);
					const file = join(dir, `${what.replace(/\W+/g, '-')}.wgsl`);
					// The chart's scales as a uniform, as in dots-cull.test.ts.
					writeFileSync(
						file,
						shaderCode
							.replace(/^requires immediate_address_space;/m, '')
							.replace(
								'var<immediate> chartScales: ChartScales;',
								'@group(3) @binding(0) var<uniform> chartScales: ChartScales;'
							)
					);
					files.push([what, file]);
				}
			}
		}
		// A few at a time: a process a shader.
		for (let i = 0; i < files.length; i += 8) {
			const batch = files.slice(i, i + 8);
			const said = await Promise.all(batch.map(([, file]) => check(file)));
			said.forEach((error, j) => expect(error, batch[j][0]).toBe(''));
		}
		expect(files.length).toBeGreaterThan(40);
	});
});
