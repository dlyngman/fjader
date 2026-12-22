import { DT } from './Spring';

const MAX_DELTA = 0.1;
/** Frames in a row that may throw before the loop stops trying by itself. */
const MAX_FAILED_FRAMES = 3;

interface AnimationLoopConfig {
	/** Once a frame, before its physics steps, and in a frame too short to have any. */
	onFrameStart?: (() => void) | null;
	onPhysicsStep: () => void;
	onRender: (accumulator: number) => void;
	onIdleCheck?: (() => boolean) | null;
}

export class AnimationLoop {
	#accumulator = 0;
	#lastTime = 0;
	#rafId: number | null = null;
	#isRunning = false;

	#onFrameStart: (() => void) | null;
	#onPhysicsStep: () => void;
	#onRender: (accumulator: number) => void;
	#onIdleCheck: (() => boolean) | null;

	#lastDelta = 0;
	#failedFrames = 0;

	#boundFrame: (time: number) => void;

	constructor({
		onFrameStart = null,
		onPhysicsStep,
		onRender,
		onIdleCheck = null
	}: AnimationLoopConfig) {
		if (typeof onPhysicsStep !== 'function') {
			throw new Error('AnimationLoop requires onPhysicsStep callback');
		}
		if (typeof onRender !== 'function') {
			throw new Error('AnimationLoop requires onRender callback');
		}

		this.#onFrameStart = onFrameStart;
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

	/**
	 * One frame. A throw is left to surface as an uncaught error, once a failed
	 * frame, but must not leave `#rafId` naming a frame that has run: nothing
	 * could start the loop again. The next frame is asked for as usual, since
	 * what was animating asks for none itself; after MAX_FAILED_FRAMES in a row
	 * the loop stops, and runs again when something next asks for a frame.
	 *
	 * `#rafId` stays set while the frame runs, so a request for a frame made
	 * during it does not start a second loop.
	 */
	#frame(time: number): void {
		let completed = false;
		try {
			this.#advance(time);
			completed = true;
		} finally {
			if (completed) {
				this.#failedFrames = 0;
			} else if (this.#isRunning && ++this.#failedFrames < MAX_FAILED_FRAMES) {
				this.#rafId = requestAnimationFrame(this.#boundFrame);
			} else {
				this.#rafId = null;
			}
		}
	}

	#advance(time: number): void {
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

		this.#onFrameStart?.();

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
