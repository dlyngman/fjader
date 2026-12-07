import { describe, it, expect, vi } from 'vitest';
import { MarkHandoff, CrossfadeHandoff } from './MarkHandoff.svelte';

function makeHandoff(initial = 0) {
	let target = initial;
	const events: string[] = [];
	const mount = vi.fn(() => events.push('mount'));
	const unmount = vi.fn(() => events.push('unmount'));

	const h = new MarkHandoff<number>({
		kind: 'enter-at-identity',
		wanted: () => target > 0,
		target: () => target,
		identity: 0,
		autoSync: false,
		mount,
		unmount
	});
	h.sync();

	return {
		h,
		events,
		mount,
		unmount,
		ask(next: number) {
			target = next;
			h.sync();
		}
	};
}

describe('MarkHandoff (enter-at-identity)', () => {
	it('starts off without mounting when initially unwanted', () => {
		const { h, events } = makeHandoff(0);
		expect([h.phase, h.mounted, h.shown, h.dimsBase]).toEqual(['off', false, 0, false]);
		expect(events).toEqual([]);
	});

	it('starts directly in on at target when initially wanted', () => {
		const { h, events } = makeHandoff(7);
		expect([h.phase, h.mounted, h.shown, h.dimsBase]).toEqual(['on', true, 7, true]);
		expect(events).toEqual(['mount']);
	});

	it('transitions off → entering (identity) → on (target) on rest, then on → leaving (identity) → off on rest', () => {
		const { h, events, ask } = makeHandoff(0);

		ask(4);
		expect([h.phase, h.mounted, h.shown, h.dimsBase]).toEqual(['entering', true, 0, false]);
		expect(events).toEqual(['mount']);

		h.onRest();
		expect([h.phase, h.mounted, h.shown, h.dimsBase]).toEqual(['on', true, 4, true]);
		expect(events).toEqual(['mount']);

		// Target updates while on stay in on without remounting.
		ask(9);
		expect([h.phase, h.shown]).toEqual(['on', 9]);
		expect(events).toEqual(['mount']);

		// Asked off: moves to identity while keeping base dimmed until rest.
		ask(0);
		expect([h.phase, h.mounted, h.shown, h.dimsBase]).toEqual(['leaving', true, 0, true]);
		expect(events).toEqual(['mount']);

		h.onRest();
		expect([h.phase, h.mounted, h.shown, h.dimsBase]).toEqual(['off', false, 0, false]);
		expect(events).toEqual(['mount', 'unmount']);
	});

	it('adopts latest target asked while entering', () => {
		const { h, ask } = makeHandoff(0);
		ask(3);
		ask(6);
		expect([h.phase, h.shown]).toEqual(['entering', 0]);
		h.onRest();
		expect([h.phase, h.shown]).toEqual(['on', 6]);
	});

	it('cancels immediately if asked off before entering finishes', () => {
		const { h, events, ask } = makeHandoff(0);
		ask(3);
		ask(0);
		expect([h.phase, h.mounted, h.dimsBase]).toEqual(['off', false, false]);
		expect(events).toEqual(['mount', 'unmount']);
	});

	it('resumes on if asked back while leaving', () => {
		const { h, events, ask } = makeHandoff(0);
		ask(3);
		h.onRest();
		ask(0);
		expect(h.phase).toBe('leaving');

		ask(5);
		expect([h.phase, h.shown, h.mounted]).toEqual(['on', 5, true]);
		h.onRest();
		expect([h.phase, h.shown, h.mounted]).toEqual(['on', 5, true]);
		expect(events).toEqual(['mount']);
	});

	it('destroy unmounts if mounted and ignores subsequent sync/onRest calls', () => {
		const { h, events, ask } = makeHandoff(5);
		expect(h.mounted).toBe(true);

		h.destroy();
		expect([h.destroyed, h.phase, h.mounted]).toEqual([true, 'off', false]);
		expect(events).toEqual(['mount', 'unmount']);

		// Idempotent destroy and inert sync/onRest after destroy.
		h.destroy();
		ask(8);
		h.onRest();
		expect([h.phase, h.mounted]).toEqual(['off', false]);
		expect(events).toEqual(['mount', 'unmount']);
	});
});

describe('CrossfadeHandoff', () => {
	it('starts waiting and advances to done once on onIncomingRest', () => {
		const onStartFade = vi.fn();
		const onCancel = vi.fn();
		const onFatalRevert = vi.fn();
		const cf = new CrossfadeHandoff({
			incomingId: 'dyn-dot-1',
			outgoingIds: ['rect-1'],
			onStartFade,
			onCancel,
			onFatalRevert
		});

		expect(cf.phase).toBe('waiting');
		cf.onIncomingRest();
		expect(cf.phase).toBe('done');
		expect(onStartFade).toHaveBeenCalledTimes(1);

		// Subsequent notifications are ignored once settled.
		cf.onIncomingRest();
		cf.onIncomingFatal('boom');
		cf.cancel();
		expect(onStartFade).toHaveBeenCalledTimes(1);
		expect(onCancel).not.toHaveBeenCalled();
		expect(onFatalRevert).not.toHaveBeenCalled();
	});

	it('cancels and invokes onFatalRevert when incoming fails fatally while waiting', () => {
		const onStartFade = vi.fn();
		const onFatalRevert = vi.fn();
		const cf = new CrossfadeHandoff({
			incomingId: 'dyn-dot-1',
			outgoingIds: ['rect-1'],
			onStartFade,
			onFatalRevert
		});

		cf.onIncomingFatal('column missing');
		expect(cf.phase).toBe('cancelled');
		expect(onFatalRevert).toHaveBeenCalledWith('column missing');

		cf.onIncomingRest();
		expect(onStartFade).not.toHaveBeenCalled();
	});

	it('cancel forwards deferSync and ignores later rest/fatal callbacks', () => {
		const onStartFade = vi.fn();
		const onCancel = vi.fn();
		const onFatalRevert = vi.fn();
		const cf = new CrossfadeHandoff({
			incomingId: 'dyn-dot-1',
			outgoingIds: ['rect-1'],
			onStartFade,
			onCancel,
			onFatalRevert
		});

		cf.cancel(true);
		expect(cf.phase).toBe('cancelled');
		expect(onCancel).toHaveBeenCalledWith(true);

		cf.onIncomingRest();
		cf.onIncomingFatal('ignored');
		expect(onStartFade).not.toHaveBeenCalled();
		expect(onFatalRevert).not.toHaveBeenCalled();
	});

	it('times out only when not reading, and not after rest', () => {
		vi.useFakeTimers();
		try {
			let reading = true;
			const onTimeout = vi.fn();
			const cf = new CrossfadeHandoff({
				incomingId: 'dyn-dot-1',
				outgoingIds: ['rect-1'],
				onStartFade: vi.fn(),
				onFatalRevert: vi.fn(),
				timeoutMs: 100,
				reading: () => reading,
				onTimeout
			});
			vi.advanceTimersByTime(100);
			expect([cf.phase, onTimeout.mock.calls.length]).toEqual(['waiting', 0]);
			reading = false;
			vi.advanceTimersByTime(100);
			expect([cf.phase, onTimeout.mock.calls.length]).toEqual(['cancelled', 1]);

			const rested = new CrossfadeHandoff({
				incomingId: 'dyn-dot-2',
				outgoingIds: ['rect-1'],
				onStartFade: vi.fn(),
				onFatalRevert: vi.fn(),
				timeoutMs: 100,
				onTimeout
			});
			rested.onIncomingRest();
			vi.advanceTimersByTime(1000);
			expect([rested.phase, onTimeout.mock.calls.length]).toEqual(['done', 1]);
		} finally {
			vi.useRealTimers();
		}
	});
});
