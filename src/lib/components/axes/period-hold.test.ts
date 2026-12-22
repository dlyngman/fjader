import { describe, it, expect } from 'vitest';
import { heldAt, PeriodHold, type PeriodLabel } from './period-hold';

/**
 * Months at 0, 1, 2, …, twelve a year, on a view four months wide. The ticks
 * are those in view, as an axis has them.
 */
const WIDTH = 4;
const yearOf = (month: number) => String(2020 + Math.floor(month / 12));

class Axis {
	hold = new PeriodHold();
	constructor(public from: number) {
		this.write();
	}
	place = (value: number) => (value - this.from) / WIDTH;
	labels(): PeriodLabel[] {
		const out: PeriodLabel[] = [];
		for (let m = Math.ceil(this.from); m <= this.from + WIDTH; m++) {
			if (out.at(-1)?.text === yearOf(m)) continue;
			out.push({ text: yearOf(m), first: m, begins: yearOf(m - 1) !== yearOf(m) });
		}
		return out;
	}
	write() {
		this.hold.update(this.labels(), this.place);
	}
	/** Pan to `from` in small steps; the label's place at each, null while it has none. */
	pan(from: number, text: string): (number | null)[] {
		const steps = 400;
		const start = this.from;
		const path: (number | null)[] = [];
		for (let i = 1; i <= steps; i++) {
			this.from = start + ((from - start) * i) / steps;
			this.write();
			path.push(this.at(text));
		}
		return path;
	}
	at(text: string): number | null {
		const held = this.hold.get(text);
		return held ? heldAt(held, this.place) : null;
	}
}

/** No step of a path further than the view moved in it. */
function smooth(path: (number | null)[], moved: number) {
	const most = Math.abs(moved) / WIDTH / 400 + 1e-9;
	for (let i = 1; i < path.length; i++) {
		if (path[i] === null || path[i - 1] === null) continue;
		expect(Math.abs(path[i]! - path[i - 1]!), `step ${i}`).toBeLessThanOrEqual(most);
	}
}

describe('a period label while its axis moves', () => {
	it('rides with its tick on a small pan, and has nothing to glide', () => {
		const axis = new Axis(2.5);
		axis.pan(2.9, '2020');
		expect(axis.at('2020')).toBeCloseTo(axis.place(3));
		expect(axis.hold.away(axis.place)).toBe(false);
	});

	it('stops at the left edge when its tick goes past, and glides from there', () => {
		const axis = new Axis(2.5);
		const path = axis.pan(6.3, '2020');
		smooth(path, 3.8);
		expect(path.at(-1)).toBe(0);
		expect(axis.hold.away(axis.place)).toBe(true);
	});

	it('stays at the edge panned back, while earlier ticks come in', () => {
		const axis = new Axis(2.5);
		axis.pan(6.3, '2020');
		const back = axis.pan(4.2, '2020');
		expect(back.every((x) => x === 0)).toBe(true);
	});

	it('stops when a tick comes in before its own', () => {
		const axis = new Axis(6.5);
		const path = axis.pan(3.5, '2020');
		smooth(path, 3);
		expect(path.at(-1)).toBeCloseTo(1 / WIDTH, 1);
	});

	it('is never before the period begins: it goes with the first tick of it', () => {
		const axis = new Axis(14.5);
		const path = axis.pan(9.5, '2021');
		smooth(path, 5);
		expect(path.at(-1)).toBeCloseTo(axis.place(12));
	});

	it('of a new period rides in with its first tick, and stops at the edge too', () => {
		const axis = new Axis(7.5);
		const path = axis.pan(14.5, '2021');
		smooth(path, 7);
		expect(path[0]).toBeNull();
		expect(path.at(-1)).toBe(0);
	});

	it('goes on from where a glide had it', () => {
		const axis = new Axis(2.5);
		axis.pan(6.3, '2020');
		const first = axis.place(7);
		axis.hold.interrupt(0.5, axis.place, (x) => axis.from + x * WIDTH);
		expect(axis.at('2020')).toBeCloseTo(first / 2);
		axis.pan(6.4, '2020');
		expect(axis.at('2020')).toBeCloseTo(first / 2 - 0.1 / WIDTH);
	});
});
