import { drawsThisFrame } from './morph-gate';
import type { MorphWork } from './MorphedChannels';

type Charts = Parameters<typeof drawsThisFrame>[1];

/**
 * Compute work in two halves, by key, for one place in the frame: every
 * one's encoder-level copies first, then ONE compute pass with the dispatches
 * of those that have any. A pass a mark was a pass object a mark a frame, two
 * dozen on a dashboard under a brush. A list beside the keyed map, so a frame
 * walks it with no iterator.
 */
export class StagedWork {
	#byKey = new Map<string, MorphWork>();
	#list: MorphWork[] = [];
	/** Beside `#list`, index for index: the charts each work is drawn in. */
	#charts: (() => readonly string[])[] = [];
	/** This frame's, between the two halves. */
	#staged: MorphWork[] = [];
	#pass: GPUComputePassDescriptor;

	constructor(label: string) {
		this.#pass = { label };
	}

	/** `charts` is asked each frame and must return a held array. */
	register(key: string, work: MorphWork, charts: () => readonly string[]): void {
		this.remove(key);
		this.#byKey.set(key, work);
		this.#list.push(work);
		this.#charts.push(charts);
	}

	remove(key: string): void {
		const work = this.#byKey.get(key);
		if (!work) return;
		this.#byKey.delete(key);
		const at = this.#list.indexOf(work);
		if (at < 0) return;
		this.#list.splice(at, 1);
		this.#charts.splice(at, 1);
	}

	/** The works one of whose charts draws this frame. `onWork`: the charts of one that has dispatches. */
	encode(
		encoder: GPUCommandEncoder,
		registered: Charts,
		frameId: number,
		onWork?: (charts: readonly string[]) => void
	): void {
		const list = this.#list;
		if (list.length === 0) return;
		const staged = this.#staged;
		// Empty already, unless a frame threw between the halves.
		staged.length = 0;
		for (let i = 0; i < list.length; i++) {
			const ids = this.#charts[i]();
			if (!drawsThisFrame(ids, registered, frameId)) continue;
			if (!list[i].prepare(encoder)) continue;
			staged.push(list[i]);
			onWork?.(ids);
		}
		if (staged.length === 0) return;
		const pass = encoder.beginComputePass(this.#pass);
		for (let i = 0; i < staged.length; i++) staged[i].dispatch(pass);
		pass.end();
		staged.length = 0;
	}

	clear(): void {
		this.#byKey.clear();
		this.#list.length = 0;
		this.#charts.length = 0;
		this.#staged.length = 0;
	}
}
