import { describe, it, expect, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LifecycleMount } from './mount-lifecycle.svelte';
import type { MarkLifecycleV2 } from './MarkLifecycleV2.svelte';

function makeHarness(opts: { initialHidden?: boolean; retain?: boolean } = {}) {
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

	const created: Array<{ id: number; destroy: ReturnType<typeof vi.fn> }> = [];
	const create = vi.fn(() => {
		const id = nextInstance++;
		events.push(`create:${id}`);
		const inst = {
			id,
			destroy: vi.fn(() => events.push(`destroy:${id}`))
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
		expect(h.events).toEqual(['create:1']);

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

	it('rebuilding while visible retains the previous renderer and never suspends', () => {
		const h = makeHarness();
		h.events.length = 0;

		h.mount.sync(false);

		expect(h.mount.current).toBe(h.created[1]);
		expect(h.chartContext.suspendMark).not.toHaveBeenCalled();
		expect(h.chartContext.resumeMark).not.toHaveBeenCalled();
		expect(h.events).toEqual(['markForRetain:dot-1', 'destroy:1', 'create:2']);

		h.mount.destroy();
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

describe('all mark components wire LifecycleMount, _markId, hidden, and hide-gated scale helpers', () => {
	const marksDir = fileURLToPath(new URL('..', import.meta.url));
	const marks = readdirSync(marksDir).filter(
		(f) => f.endsWith('Mark.svelte') || /Mark[XY]\.svelte$/.test(f)
	);

	it('covers all 13 mark components', () => {
		expect(marks.length).toBe(13);
	});

	it.each(marks)(
		'%s uses LifecycleMount, accepts _markId & hidden, and gates scale helpers',
		(file) => {
			const source = readFileSync(marksDir + file, 'utf8');
			expect(source).toContain('new LifecycleMount(');
			expect(source).toContain('_markId ?? generateMarkId(');
			expect(source).toContain('hidden = false');

			// Every MarkColor / MarkSeries / MarkSize instantiation must pass the isHidden getter.
			for (const [cls, expectedArgs] of [
				['MarkColor', 8],
				['MarkSeries', 7],
				['MarkSize', 6]
			] as const) {
				const match = new RegExp(`new ${cls}\\(([\\s\\S]*?)\\n\\t\\);`).exec(source);
				if (!match) continue;
				const args = match[1]
					.trim()
					.split(/,\n\t\t/)
					.filter(Boolean);
				expect(args.length, `${file} ${cls} should pass isHidden`).toBe(expectedArgs);
			}
		}
	);
});
