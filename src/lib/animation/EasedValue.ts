import { TransitionClock, type ClockLoop } from './TransitionClock';

export interface EasedValueOptions {
	/** The frame loop the clock runs on (GPUCoordinator); null lands at once. */
	readonly loop: ClockLoop | null;
	readonly stiffness: number;
	/** The clock's precision: where its spring counts as settled. */
	readonly precision: number;
	/**
	 * How close to the target counts as there already: `easeTo` then sets the
	 * value without a clock. Default `precision`.
	 */
	readonly snap?: number;
	/** The charts the running clock redraws. */
	readonly charts: () => string[];
	/**
	 * Write the value where it is drawn. `settled`: a set, or an ease's last
	 * write (the owner invalidates its layer then; while the clock runs, the
	 * clock redraws).
	 */
	readonly write: (value: number, settled: boolean) => void;
}

/**
 * One number eased on a TransitionClock, from the value drawn to a target:
 * a layer's presence alpha, a scrubbed constant opacity. Asked for another
 * target while it eases, it goes on from where it is. Its owner writes it
 * (`write`), in place: nothing is allocated a frame. The clock is made on
 * the first ease.
 */
export class EasedValue {
	#opts: EasedValueOptions;
	#now: number;
	#from: number;
	#target: number;
	#clock: TransitionClock | null = null;
	#onRest: (() => void) | null = null;

	constructor(initial: number, opts: EasedValueOptions) {
		this.#opts = opts;
		this.#now = initial;
		this.#from = initial;
		this.#target = initial;
	}

	/** The value drawn now. */
	get now(): number {
		return this.#now;
	}

	/** Set `value` at once, ending any ease (its `onRest` is not called). */
	set(value: number): void {
		this.#onRest = null;
		if (this.#clock?.running) this.#clock.finish();
		this.#from = value;
		this.#target = value;
		this.#write(value, true);
	}

	/**
	 * Ease from the value drawn to `target`; `onRest` once there (at once when
	 * it is there already, within `snap`).
	 */
	easeTo(target: number, onRest?: () => void): void {
		if (Math.abs(this.#now - target) <= (this.#opts.snap ?? this.#opts.precision)) {
			this.set(target);
			onRest?.();
			return;
		}
		this.#from = this.#now;
		this.#target = target;
		this.#onRest = onRest ?? null;
		this.#clock ??= new TransitionClock({
			loop: this.#opts.loop,
			stiffness: this.#opts.stiffness,
			precision: this.#opts.precision,
			charts: this.#opts.charts,
			onFrame: this.#frame,
			onRest: this.#rest,
			// An opacity, wherever one is eased.
			appearance: true
		});
		this.#clock.restart();
	}

	/** Stop for good (the owner is destroyed): no further writes, no `onRest`. */
	stop(): void {
		this.#onRest = null;
		this.#clock?.stop();
		this.#clock = null;
	}

	#frame = (): void => {
		const t = this.#clock?.t ?? 1;
		this.#write(this.#from + (this.#target - this.#from) * t, false);
	};

	#rest = (): void => {
		this.#write(this.#target, true);
		const callback = this.#onRest;
		this.#onRest = null;
		callback?.();
	};

	#write(value: number, settled: boolean): void {
		this.#now = value;
		this.#opts.write(value, settled);
	}
}
