import { describe, it, expect, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LifecycleMount, RETAIN_WAIT_MS } from './mount-lifecycle.svelte';
import { MarkContributions } from '$lib/components/charts/MarkContributions';
import { LinearScaleState } from '$lib/scales/LinearScaleState.svelte';
import type { MarkLifecycleV2 } from './MarkLifecycleV2.svelte';

function makeHarness(
	opts: { initialHidden?: boolean; retain?: boolean; shouldCreate?: () => boolean } = {}
) {
	const events: string[] = [];
	let hidden = opts.initialHidden ?? false;
	let nextInstance = 1;

	const gpuCoordinator = {
		markForRetain: vi.fn((id: string) => events.push(`markForRetain:${id}`)),
		releaseRetained: vi.fn((id: string) => events.push(`releaseRetained:${id}`))
	};
	const chartContext = {
		suspendMark: vi.fn((id: string) => events.push(`suspend:${id}`)),
		resumeMark: vi.fn((id: string) => events.push(`resume:${id}`))
	};

	const created: Array<{
		id: number;
		destroy: ReturnType<typeof vi.fn>;
		replacesPredecessor: ReturnType<typeof vi.fn>;
	}> = [];
	const create = vi.fn(() => {
		if (opts.shouldCreate && !opts.shouldCreate()) {
			events.push('create:null');
			return null;
		}
		const id = nextInstance++;
		events.push(`create:${id}`);
		const inst = {
			id,
			destroy: vi.fn(() => events.push(`destroy:${id}`)),
			replacesPredecessor: vi.fn()
		};
		created.push(inst);
		return inst as unknown as MarkLifecycleV2;
	});

	const mount = new LifecycleMount({
		markId: 'dot-1',
		chartContext: chartContext as never,
		gpuCoordinator: gpuCoordinator as never,
		track: () => {},
		hidden: () => hidden,
		create,
		retain: opts.retain
	});
	// Drive initial mount sync (in browser Svelte's $effect invokes this automatically).
	mount.sync(hidden);

	return {
		mount,
		events,
		created,
		create,
		gpuCoordinator,
		chartContext,
		setHidden(v: boolean) {
			hidden = v;
			mount.sync(v);
		}
	};
}

describe('LifecycleMount', () => {
	it('hiding releases retained renderer (never marks for retain), destroys lifecycle, and suspends; showing resumes before create', () => {
		const h = makeHarness();
		expect(h.mount.current).toBe(h.created[0]);
		expect(h.events).toEqual(['resume:dot-1', 'create:1']);

		h.events.length = 0;
		h.setHidden(true);

		expect(h.mount.current).toBeNull();
		expect(h.gpuCoordinator.markForRetain).not.toHaveBeenCalled();
		expect(h.events).toEqual(['releaseRetained:dot-1', 'destroy:1', 'suspend:dot-1']);

		// Repeated sync(true) does not double-suspend.
		h.events.length = 0;
		h.mount.sync(true);
		expect(h.events).toEqual(['releaseRetained:dot-1']);

		// Showing resumes before creating the replacement lifecycle.
		h.events.length = 0;
		h.setHidden(false);

		expect(h.mount.current).toBe(h.created[1]);
		expect(h.events).toEqual(['resume:dot-1', 'create:2']);

		h.mount.destroy();
		expect(h.mount.current).toBeNull();
	});

	it('rebuilding while visible retains the previous renderer and never suspends or re-resumes', () => {
		const h = makeHarness();
		h.events.length = 0;
		h.chartContext.resumeMark.mockClear();

		h.mount.sync(false);

		expect(h.mount.current).toBe(h.created[1]);
		expect(h.chartContext.suspendMark).not.toHaveBeenCalled();
		expect(h.chartContext.resumeMark).not.toHaveBeenCalled();
		expect(h.events).toEqual(['markForRetain:dot-1', 'destroy:1', 'create:2']);

		h.mount.destroy();
	});

	it('tells a lifecycle built in place of another, and no first one or one shown after a hide', () => {
		const h = makeHarness();
		expect(h.created[0].replacesPredecessor).not.toHaveBeenCalled();

		h.mount.sync(false);
		expect(h.created[1].replacesPredecessor).toHaveBeenCalledTimes(1);

		// Hidden, then shown: the mark's lifecycle went with the hide, so the one
		// built on show replaces none.
		h.setHidden(true);
		h.setHidden(false);
		expect(h.created[2].replacesPredecessor).not.toHaveBeenCalled();

		h.mount.destroy();
	});

	describe('a replacement whose successor cannot be built yet (create() gives null)', () => {
		// A first switch to a new table: its schema is not known, so the new
		// lifecycle waits, and the old renderer must keep drawing meanwhile.
		it('keeps the predecessor retained, and tells the successor it replaces one', () => {
			let allowCreate = true;
			const h = makeHarness({ shouldCreate: () => allowCreate });
			h.events.length = 0;

			allowCreate = false;
			h.mount.sync(false);
			expect(h.mount.current).toBeNull();
			expect(h.events).toEqual(['markForRetain:dot-1', 'destroy:1', 'create:null']);

			// Asked again, still nothing: retained once, not twice.
			h.mount.sync(false);
			expect(h.events.filter((e) => e.startsWith('markForRetain'))).toHaveLength(1);
			expect(h.events).not.toContain('releaseRetained:dot-1');

			allowCreate = true;
			h.mount.sync(false);
			expect(h.mount.current).not.toBeNull();
			expect(h.created[1].replacesPredecessor).toHaveBeenCalledTimes(1);
			// Released by the successor's renderer once it draws, not here.
			expect(h.events).not.toContain('releaseRetained:dot-1');

			h.mount.destroy();
		});

		it('lets the predecessor go after the cap, if no successor comes', () => {
			vi.useFakeTimers();
			try {
				let allowCreate = true;
				const h = makeHarness({ shouldCreate: () => allowCreate });
				allowCreate = false;
				h.mount.sync(false);
				expect(h.events).not.toContain('releaseRetained:dot-1');
				vi.advanceTimersByTime(RETAIN_WAIT_MS);
				expect(h.events).toContain('releaseRetained:dot-1');
				// A successor after that is not told it replaces anything.
				allowCreate = true;
				h.mount.sync(false);
				expect(h.created[1].replacesPredecessor).not.toHaveBeenCalled();
				h.mount.destroy();
			} finally {
				vi.useRealTimers();
			}
		});

		it('lets the predecessor go when the mark hides or goes', () => {
			vi.useFakeTimers();
			try {
				let allowCreate = true;
				const hidden = makeHarness({ shouldCreate: () => allowCreate });
				allowCreate = false;
				hidden.mount.sync(false);
				hidden.setHidden(true);
				expect(hidden.events).toContain('releaseRetained:dot-1');

				allowCreate = true;
				const gone = makeHarness({ shouldCreate: () => allowCreate });
				allowCreate = false;
				gone.mount.sync(false);
				gone.mount.destroy();
				expect(gone.events).toContain('releaseRetained:dot-1');

				// Neither cap fires later on a released renderer.
				const before = [hidden.events.length, gone.events.length];
				vi.advanceTimersByTime(RETAIN_WAIT_MS * 2);
				expect([hidden.events.length, gone.events.length]).toEqual(before);
				hidden.mount.destroy();
			} finally {
				vi.useRealTimers();
			}
		});

		it('retains nothing on a first mount that cannot be built yet', () => {
			const h = makeHarness({ shouldCreate: () => false });
			expect(h.events).not.toContain('markForRetain:dot-1');
			expect(h.events).toContain('releaseRetained:dot-1');
			h.mount.destroy();
		});
	});

	it('a dynamic layer remounted under its old id resumes MarkContributions and places extents', () => {
		const contributions = new MarkContributions();
		const x = new LinearScaleState('x');
		const chartContext = {
			suspendMark: (id: string) => contributions.suspend(id),
			resumeMark: (id: string) => contributions.resume(id)
		};

		// First mount places an extent, then unmounts (release adds id to #departed).
		const first = new LifecycleMount({
			markId: 'dyn-line-1',
			chartContext: chartContext as never,
			gpuCoordinator: null,
			track: () => {},
			hidden: () => false,
			create: () => ({ destroy() {} }) as unknown as MarkLifecycleV2
		});
		first.sync(false);
		expect(contributions.place('dyn-line-1', 'x', x)).toBe(true);
		x.addMark([0, 10], 'dyn-line-1');

		first.destroy();
		contributions.release('dyn-line-1');
		expect(contributions.departed('dyn-line-1')).toBe(true);
		expect(contributions.place('dyn-line-1', 'x', x)).toBe(false);

		// Remount after undo/redo under the same id must resume before placing extents.
		const second = new LifecycleMount({
			markId: 'dyn-line-1',
			chartContext: chartContext as never,
			gpuCoordinator: null,
			track: () => {},
			hidden: () => false,
			create: () => {
				expect(contributions.departed('dyn-line-1')).toBe(false);
				return { destroy() {} } as unknown as MarkLifecycleV2;
			}
		});
		second.sync(false);
		expect(contributions.place('dyn-line-1', 'x', x)).toBe(true);
		second.destroy();
	});

	it('respects retain: false on visible rebuilds', () => {
		const h = makeHarness({ retain: false });
		h.events.length = 0;

		h.mount.sync(false);

		expect(h.gpuCoordinator.markForRetain).not.toHaveBeenCalled();
		expect(h.events).toEqual(['destroy:1', 'create:2']);

		h.mount.destroy();
	});

	it('mounting initially hidden suspends without creating, then resumes on first show', () => {
		const h = makeHarness({ initialHidden: true });
		expect(h.mount.current).toBeNull();
		expect(h.create).not.toHaveBeenCalled();
		expect(h.events).toEqual(['releaseRetained:dot-1', 'suspend:dot-1']);

		h.events.length = 0;
		h.setHidden(false);

		expect(h.mount.current).toBe(h.created[0]);
		expect(h.events).toEqual(['resume:dot-1', 'create:1']);

		h.mount.destroy();
	});
});

describe('all mark components wire their lifecycle, _markId, hidden, and hide-gated scale helpers', () => {
	const marksDir = fileURLToPath(new URL('..', import.meta.url));
	const marks = readdirSync(marksDir).filter(
		(f) => f.endsWith('Mark.svelte') || /Mark[XY]\.svelte$/.test(f)
	);

	/**
	 * A mark's source, with the shared module a pair calls (barMark in
	 * bar-mark.svelte.ts, areaMark in area-mark.svelte.ts, axisRectMark in
	 * axis-rect-mark.svelte.ts): its lifecycle,
	 * colour and drivers are written there.
	 */
	const markSource = (file: string): string => {
		const source = readFileSync(marksDir + file, 'utf8');
		if (source.includes('barMark(host'))
			return source + readFileSync(marksDir + 'bar-mark.svelte.ts', 'utf8');
		if (source.includes('areaMark(host'))
			return source + readFileSync(marksDir + 'area-mark.svelte.ts', 'utf8');
		if (source.includes('axisRectMark(host'))
			return source + readFileSync(marksDir + 'axis-rect-mark.svelte.ts', 'utf8');
		// A rule's module makes its MarkHost too (with no entry for a rule of constants).
		if (source.includes('ruleMark('))
			return source + readFileSync(marksDir + 'rule-mark.svelte.ts', 'utf8');
		if (source.includes('tickMark(host'))
			return source + readFileSync(marksDir + 'tick-mark.svelte.ts', 'utf8');
		return source;
	};

	it('covers all 15 mark components', () => {
		expect(marks.length).toBe(15);
	});

	it.each(marks)(
		'%s is hosted (MarkHost), accepts _markId & hidden, and gates scale helpers',
		(file) => {
			const source = markSource(file);
			// Every mark is hosted (MarkHost).
			expect(source).toMatch(/new MarkHost[<(]/);
			// The host makes the presence and the LifecycleMount, and owns the
			// teardown, the tooltip and the drivers: none of them by hand. A mark
			// may keep effects that push its own state out (a line's M4 and LOD
			// rungs), but no teardown, tooltip registration or driver of its own.
			expect(source).toContain('host.mountLifecycle(');
			expect(source).not.toContain('onDestroy(');
			expect(source).not.toContain('new LifecycleMount(');
			expect(source).not.toContain('tm.registerMark(');
			expect(source).not.toMatch(/Driver\(\{ chartContext, webGPUContext/);
			expect(source).toContain('_markId ?? generateMarkId(');
			expect(source).toContain('hidden = false');

			// Every MarkColor / MarkSeries / MarkSize instantiation must pass presence gates
			// (MarkColor receives both isHidden and isInteractive).
			for (const [cls, expectedArgs] of [
				['MarkColor', 9],
				['MarkSeries', 7],
				['MarkSize', 6]
			] as const) {
				const match = new RegExp(`new ${cls}\\(([\\s\\S]*?)\\n\\t\\);`).exec(source);
				if (!match) continue;
				const args = match[1]
					.trim()
					.split(/,\n\t\t/)
					.filter(Boolean);
				expect(args.length, `${file} ${cls} should pass presence gates`).toBe(expectedArgs);
			}
		}
	);

	// A prop the mark draws with reaches ChartConfig, so Copy spec, the palette
	// and a layer dimming the mark under it read and write what it draws.
	it.each(marks)('%s registers its opacity on ChartConfig when it has one', (file) => {
		const source = markSource(file);
		if (!/\n\t\topacity\?:/.test(source)) return;
		expect(source).toMatch(/opacity: (\(\) => opacity|props\.opacity)/);
	});

	// The lifecycle is built from `config`, so any change to it needs a rebuild.
	// A hand-written list of fields missed `table` on lines: the mark kept the
	// old table's rows where the new one had the same columns.
	it.each(marks)('%s rebuilds its lifecycle when its config changes', (file) => {
		const source = markSource(file);
		const track = /\n\t\ttrack: \(\) => \{([\s\S]*?)\n\t\t\}/.exec(source)?.[1];
		expect(track).toContain('void config;');
	});
});
