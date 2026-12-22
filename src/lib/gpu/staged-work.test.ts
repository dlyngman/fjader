import { describe, expect, it } from 'vitest';
import { StagedWork } from './staged-work';
import type { MorphWork } from './MorphedChannels';

/** One pass a frame for every work that has any, after everyone's copies; only for charts that draw. */

function setup() {
	const log: string[] = [];
	const work = (name: string, busy = true): MorphWork => ({
		prepare: () => (log.push(`copy ${name}`), busy),
		dispatch: () => log.push(`dispatch ${name}`)
	});
	const encoder = {
		beginComputePass: (d: { label: string }) => (
			log.push(`pass ${d.label}`),
			{ end: () => log.push('end') }
		)
	} as unknown as GPUCommandEncoder;
	const registered = new Map([
		['drawn', { _lastRenderFrame: 7 }],
		['still', { _lastRenderFrame: 6 }]
	]);
	const staged = new StagedWork('w');
	const frame = (onWork?: (charts: readonly string[]) => void) => {
		log.length = 0;
		staged.encode(encoder, registered as never, 7, () => {}, onWork);
		return [...log];
	};
	return { staged, work, frame };
}

const drawn = ['drawn'];
const still = ['still'];

describe('StagedWork', () => {
	it("encodes everyone's copies, then one pass", () => {
		const { staged, work, frame } = setup();
		staged.register('a', work('a'), () => drawn);
		staged.register('b', work('b'), () => drawn);
		expect(frame()).toEqual(['copy a', 'copy b', 'pass w', 'dispatch a', 'dispatch b', 'end']);
	});

	it('opens no pass where nobody has work, and runs nothing of a chart that does not draw', () => {
		const { staged, work, frame } = setup();
		staged.register('idle', work('idle', false), () => drawn);
		staged.register('still', work('still'), () => still);
		const told: string[][] = [];
		expect(frame((ids) => told.push([...ids]))).toEqual(['copy idle']);
		expect(told).toEqual([]);
		staged.register('a', work('a'), () => drawn);
		frame((ids) => told.push([...ids]));
		expect(told).toEqual([['drawn']]);
	});

	it('a key registered again is the new work only; removed, none', () => {
		const { staged, work, frame } = setup();
		staged.register('a', work('old'), () => drawn);
		staged.register('a', work('new'), () => drawn);
		expect(frame()).toEqual(['copy new', 'pass w', 'dispatch new', 'end']);
		staged.remove('a');
		staged.remove('a');
		expect(frame()).toEqual([]);
	});
});
