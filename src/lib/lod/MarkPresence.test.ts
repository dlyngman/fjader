import { describe, it, expect, vi } from 'vitest';
import { MarkPresence, type FadeableRenderer } from './MarkPresence.svelte';

interface MockRenderer extends FadeableRenderer {
	alpha: number;
	target: number | null;
	fades: number[];
	sets: number[];
	pendingRest: (() => void) | null;
	finishFade(): void;
}

function makeRenderer(): MockRenderer {
	const r: MockRenderer = {
		alpha: 1,
		target: null,
		fades: [],
		sets: [],
		pendingRest: null,
		setLayerAlpha(value: number) {
			r.alpha = value;
			r.target = null;
			r.pendingRest = null;
			r.sets.push(value);
		},
		fadeLayerTo(target: number, onRest?: () => void) {
			r.target = target;
			r.fades.push(target);
			r.pendingRest = () => {
				r.alpha = target;
				r.target = null;
				onRest?.();
			};
		},
		finishFade() {
			const cb = r.pendingRest;
			r.pendingRest = null;
			cb?.();
		}
	};
	return r;
}

function makePresence(
	opts: {
		initialVisible?: boolean;
		startAtZero?: boolean;
		onSettledHidden?: () => void;
	} = {}
) {
	let visible = opts.initialVisible ?? true;
	const startAtZero = opts.startAtZero ?? false;
	const p = new MarkPresence({
		intent: () => visible,
		shouldStartAtZero: () => startAtZero,
		autoSync: false,
		onSettledHidden: opts.onSettledHidden
	});
	p.sync();
	return {
		p,
		setVisible(next: boolean) {
			visible = next;
			p.sync();
		}
	};
}

describe('MarkPresence', () => {
	it('starts at alpha 1 on initial page load when shouldStartAtZero is false', () => {
		const { p } = makePresence({ initialVisible: true, startAtZero: false });
		expect([p.mounted, p.targetAlpha, p.interactive, p.shouldStartAtZero]).toEqual([
			true,
			1,
			true,
			false
		]);

		const r = makeRenderer();
		p.attachRenderer(r);
		expect(r.sets).toEqual([1]);
		expect(r.fades).toEqual([]);
		expect(r.alpha).toBe(1);
	});

	it('starts at alpha 0 and fades in for late layers (shouldStartAtZero: true)', () => {
		const { p } = makePresence({ initialVisible: true, startAtZero: true });
		expect([p.mounted, p.targetAlpha, p.interactive, p.shouldStartAtZero]).toEqual([
			true,
			1,
			true,
			true
		]);

		const r = makeRenderer();
		const detach = p.attachRenderer(r);
		expect(r.sets).toEqual([0]);
		expect(r.fades).toEqual([1]);
		expect(r.alpha).toBe(0);

		r.finishFade();
		expect(r.alpha).toBe(1);
		expect(p.shouldStartAtZero).toBe(false);

		// A subsequent renderer rebuild (e.g. curve change) starts at 1, not 0.
		detach();
		const r2 = makeRenderer();
		p.attachRenderer(r2);
		expect(r2.sets).toEqual([1]);
		expect(r2.fades).toEqual([]);
	});

	it('keeps shouldStartAtZero true until all fading-in renderers have rested', () => {
		const { p } = makePresence({ initialVisible: true, startAtZero: true });
		const fill = makeRenderer();
		const outline = makeRenderer();
		p.attachRenderer(fill);
		p.attachRenderer(outline);

		// First renderer settles — second is still fading in, so startAtZero stays true.
		fill.finishFade();
		expect(p.shouldStartAtZero).toBe(true);

		// Second renderer settles — now all attached renderers have settled.
		outline.finishFade();
		expect(p.shouldStartAtZero).toBe(false);
	});

	it('starts unmounted when initially hidden, then fades in from 0 when shown', () => {
		const { p, setVisible } = makePresence({ initialVisible: false, startAtZero: false });
		expect([p.mounted, p.targetAlpha, p.interactive]).toEqual([false, 0, false]);

		setVisible(true);
		expect([p.mounted, p.targetAlpha, p.interactive, p.shouldStartAtZero]).toEqual([
			true,
			1,
			true,
			true
		]);

		const r = makeRenderer();
		p.attachRenderer(r);
		expect(r.sets).toEqual([0]);
		expect(r.fades).toEqual([1]);
	});

	it('keeps mark mounted during fade-out while dropping interactive immediately, then unmounts on rest', () => {
		const onSettledHidden = vi.fn();
		const { p, setVisible } = makePresence({ initialVisible: true, onSettledHidden });
		const r = makeRenderer();
		p.attachRenderer(r);

		setVisible(false);
		expect([p.mounted, p.targetAlpha, p.interactive]).toEqual([true, 0, false]);
		expect(r.fades).toEqual([0]);
		expect(onSettledHidden).not.toHaveBeenCalled();

		r.finishFade();
		expect([p.mounted, p.targetAlpha, p.interactive]).toEqual([false, 0, false]);
		expect(onSettledHidden).toHaveBeenCalledTimes(1);
	});

	it('settles immediately to unmounted when hiding with zero attached renderers', () => {
		const onSettledHidden = vi.fn();
		const { p, setVisible } = makePresence({ initialVisible: true, onSettledHidden });
		expect(p.rendererCount).toBe(0);

		setVisible(false);
		expect([p.mounted, p.targetAlpha, p.interactive]).toEqual([false, 0, false]);
		expect(onSettledHidden).toHaveBeenCalledTimes(1);
	});

	it('waits for ALL attached renderers to rest before unmounting (e.g. area fill + outline)', () => {
		const onSettledHidden = vi.fn();
		const { p, setVisible } = makePresence({ initialVisible: true, onSettledHidden });
		const fill = makeRenderer();
		const outline = makeRenderer();
		p.attachRenderer(fill);
		p.attachRenderer(outline);
		expect(p.rendererCount).toBe(2);

		setVisible(false);
		expect([p.mounted, p.interactive]).toEqual([true, false]);
		expect(fill.fades).toEqual([0]);
		expect(outline.fades).toEqual([0]);

		// First renderer settles — mark must stay mounted while sibling is still drawing.
		fill.finishFade();
		expect(p.mounted).toBe(true);
		expect(onSettledHidden).not.toHaveBeenCalled();

		// Second renderer settles — now the mark as a whole is done.
		outline.finishFade();
		expect(p.mounted).toBe(false);
		expect(onSettledHidden).toHaveBeenCalledTimes(1);
	});

	it('unmounts if the last fading renderer detaches mid-fade', () => {
		const onSettledHidden = vi.fn();
		const { p, setVisible } = makePresence({ initialVisible: true, onSettledHidden });
		const fill = makeRenderer();
		const outline = makeRenderer();
		const detachFill = p.attachRenderer(fill);
		const detachOutline = p.attachRenderer(outline);

		setVisible(false);
		detachFill();
		expect(p.mounted).toBe(true);

		detachOutline();
		expect(p.mounted).toBe(false);
		expect(onSettledHidden).toHaveBeenCalledTimes(1);
	});

	it('reversing mid-fade (e.g. Cmd+Z) restores interactive and fades back to 1 without unmounting', () => {
		const onSettledHidden = vi.fn();
		const { p, setVisible } = makePresence({ initialVisible: true, onSettledHidden });
		const r = makeRenderer();
		p.attachRenderer(r);

		setVisible(false);
		expect([p.mounted, p.targetAlpha, p.interactive]).toEqual([true, 0, false]);
		const staleFadeOutRest = r.pendingRest!;

		// Reverse intent mid-fade.
		setVisible(true);
		expect([p.mounted, p.targetAlpha, p.interactive]).toEqual([true, 1, true]);
		expect(r.fades).toEqual([0, 1]);

		// A stale rest callback from the cancelled fade-out must not unmount the mark.
		staleFadeOutRest();
		expect([p.mounted, p.targetAlpha, p.interactive]).toEqual([true, 1, true]);
		expect(onSettledHidden).not.toHaveBeenCalled();

		// Completing the fade-in keeps the mark mounted and clears startAtZero.
		r.finishFade();
		expect([p.mounted, p.targetAlpha, p.interactive, p.shouldStartAtZero]).toEqual([
			true,
			1,
			true,
			false
		]);
	});

	it('fades a sibling renderer that attaches while a hide fade is already in progress', () => {
		const { p, setVisible } = makePresence({ initialVisible: true });
		const first = makeRenderer();
		p.attachRenderer(first);

		setVisible(false);
		const late = makeRenderer();
		p.attachRenderer(late);
		expect(late.fades).toEqual([0]);

		first.finishFade();
		expect(p.mounted).toBe(true);

		late.finishFade();
		expect(p.mounted).toBe(false);
	});

	it('destroy clears renderers and ignores subsequent sync or rest callbacks', () => {
		const onSettledHidden = vi.fn();
		const { p, setVisible } = makePresence({ initialVisible: true, onSettledHidden });
		const r = makeRenderer();
		p.attachRenderer(r);

		setVisible(false);
		const pending = r.pendingRest!;

		p.destroy();
		expect([p.destroyed, p.mounted, p.targetAlpha, p.interactive, p.rendererCount]).toEqual([
			true,
			false,
			0,
			false,
			0
		]);

		pending();
		setVisible(true);
		expect([p.mounted, p.interactive]).toEqual([false, false]);
		expect(onSettledHidden).not.toHaveBeenCalled();
	});

	it('holds incoming crossfade mark at alpha 0 (non-interactive) until releaseCrossfadeIn', () => {
		const visible = true;
		const p = new MarkPresence({
			intent: () => visible,
			holdAtZero: () => true,
			autoSync: false
		});
		p.sync();

		expect([p.mounted, p.targetAlpha, p.interactive, p.heldAtZero, p.shouldStartAtZero]).toEqual([
			true,
			0,
			false,
			true,
			true
		]);

		// Renderer attaches while held at 0: seeded at 0, does not start fade yet.
		const r = makeRenderer();
		p.attachRenderer(r);
		expect(r.sets).toEqual([0]);
		expect(r.fades).toEqual([]);

		// Incoming commit rests → releaseCrossfadeIn flips interactive & starts 0 → 1 fade.
		p.releaseCrossfadeIn();
		expect([p.mounted, p.targetAlpha, p.interactive, p.heldAtZero]).toEqual([true, 1, true, false]);
		expect(r.fades).toEqual([1]);

		r.finishFade();
		expect(p.shouldStartAtZero).toBe(false);
	});

	it('unmounts immediately without fading if intent cancels while held at alpha 0', () => {
		let visible = true;
		const onSettledHidden = vi.fn();
		const p = new MarkPresence({
			intent: () => visible,
			holdAtZero: () => true,
			autoSync: false,
			onSettledHidden
		});
		p.sync();
		const r = makeRenderer();
		p.attachRenderer(r);

		visible = false;
		p.sync();
		expect([p.mounted, p.targetAlpha, p.interactive, p.heldAtZero]).toEqual([
			false,
			0,
			false,
			false
		]);
		expect(r.fades).toEqual([]);
		expect(onSettledHidden).toHaveBeenCalledTimes(1);
	});

	it('holds outgoing crossfade mark at alpha 1 (interactive) until releaseCrossfadeOut', () => {
		const onSettledHidden = vi.fn();
		const { p, setVisible } = makePresence({ initialVisible: true, onSettledHidden });
		const r = makeRenderer();
		p.attachRenderer(r);

		p.holdCrossfadeOut();
		setVisible(false);
		// Still mounted, interactive, and at alpha 1 while waiting for incoming rest.
		expect([p.mounted, p.targetAlpha, p.interactive, p.heldAtOne]).toEqual([true, 1, true, true]);
		expect(r.fades).toEqual([]);

		// Incoming rests → releaseCrossfadeOut starts 1 → 0 fade and drops interactive.
		p.releaseCrossfadeOut();
		expect([p.mounted, p.targetAlpha, p.interactive, p.heldAtOne]).toEqual([true, 0, false, false]);
		expect(r.fades).toEqual([0]);

		r.finishFade();
		expect(p.mounted).toBe(false);
		expect(onSettledHidden).toHaveBeenCalledTimes(1);
	});

	it('keeps outgoing mark at alpha 1 if intent reverts before releaseCrossfadeOut', () => {
		const { p, setVisible } = makePresence({ initialVisible: true });
		const r = makeRenderer();
		p.attachRenderer(r);

		p.holdCrossfadeOut();
		setVisible(false);
		expect(p.heldAtOne).toBe(true);

		// Intent reverts (e.g. fatal failure on incoming or Cmd+Z mid-wait).
		setVisible(true);
		p.releaseCrossfadeOut();
		expect([p.mounted, p.targetAlpha, p.interactive, p.heldAtOne]).toEqual([true, 1, true, false]);
		expect(r.fades).toEqual([]);
	});
});
