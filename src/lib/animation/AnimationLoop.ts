import { DT } from './Spring';

const MAX_DELTA = 0.1;

interface AnimationLoopConfig {
	onPhysicsStep: () => void;
	onRender: (accumulator: number) => void;
	onIdleCheck?: (() => boolean) | null;
}

export class AnimationLoop {
	#accumulator = 0;
	#lastTime = 0;
	#rafId: number | null = null;
	#isRunning = false;

	#onPhysicsStep: () => void;
	#onRender: (accumulator: number) => void;
	#onIdleCheck: (() => boolean) | null;

	#lastDelta = 0;

	#boundFrame: (time: number) => void;

	constructor({ onPhysicsStep, onRender, onIdleCheck = null }: AnimationLoopConfig) {
		if (typeof onPhysicsStep !== 'function') {
			throw new Error('AnimationLoop requires onPhysicsStep callback');
		}
		if (typeof onRender !== 'function') {
			throw new Error('AnimationLoop requires onRender callback');
		}

		this.#onPhysicsStep = onPhysicsStep;
		this.#onRender = onRender;
		this.#onIdleCheck = onIdleCheck;

		this.#boundFrame = this.#frame.bind(this);
	}

	start(): void {
		if (this.#rafId !== null) return;

		this.#isRunning = true;
		this.#lastTime = performance.now();
		this.#accumulator = 0;
		this.#rafId = requestAnimationFrame(this.#boundFrame);
	}

	requestStart(): void {
		if (this.#rafId === null) {
			this.start();
		}
	}

	stop(): void {
		this.#isRunning = false;
		if (this.#rafId !== null) {
			cancelAnimationFrame(this.#rafId);
			this.#rafId = null;
		}
	}

	destroy(): void {
		this.stop();
	}

	get lastDelta(): number {
		return this.#lastDelta;
	}

	get accumulator(): number {
		return this.#accumulator;
	}

	#frame(time: number): void {
		const now = time;
		// Never negative: the first frame's timestamp is when the frame began,
		// which can be before start() read the clock.
		let delta = Math.max(0, (now - this.#lastTime) / 1000);
		this.#lastTime = now;

		if (delta > MAX_DELTA) {
			delta = MAX_DELTA;
		}

		this.#lastDelta = delta;
		this.#accumulator += delta;

		while (this.#accumulator >= DT) {
			this.#onPhysicsStep();
			this.#accumulator -= DT;
		}

		this.#onRender(this.#accumulator);

		const shouldContinue = this.#onIdleCheck ? !this.#onIdleCheck() : true;

		if (this.#isRunning && shouldContinue) {
			this.#rafId = requestAnimationFrame(this.#boundFrame);
		} else {
			this.#rafId = null;
		}
	}
}
