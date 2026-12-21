/**
 * Compiled GPU work a device keeps: made once a key, then kept for the
 * device's life. WebGPU has no destroy for shader modules or pipelines, and
 * a key is a small fixed product (a mark or kernel type, the scale types,
 * the concepts, the sample count), so nothing is counted or evicted: a
 * pipeline whose last mark unmounted is there when one mounts again, as
 * M4Decimator's, RemapShader's and PathTransitionPipelines' are.
 */
export class AsyncCache<V> {
	#values = new Map<string, V>();
	/** A make in flight, by key: every acquire meanwhile shares it. */
	#pending = new Map<string, Promise<V>>();
	/** Moved on by `clear`: a make that started before does not fill the cache after. */
	#generation = 0;

	/** The value made for `key`, if one is. */
	get(key: string): V | undefined {
		return this.#values.get(key);
	}

	get size(): number {
		return this.#values.size;
	}

	/**
	 * The value for `key`: kept, in flight (one make a key, however many
	 * ask), or made now by `make`. A make that fails is not kept: the next
	 * acquire makes it again.
	 */
	acquire(key: string, make: () => V | Promise<V>): Promise<V> {
		const kept = this.#values.get(key);
		if (kept !== undefined) return Promise.resolve(kept);
		const pending = this.#pending.get(key);
		if (pending) return pending;
		const generation = this.#generation;
		// Made in a microtask, never synchronously: the promise is in #pending
		// before `make` runs, so a make that throws at once still settles it.
		const made: Promise<V> = Promise.resolve()
			.then(make)
			.then(
				(value) => {
					if (this.#pending.get(key) === made) this.#pending.delete(key);
					if (generation === this.#generation) this.#values.set(key, value);
					return value;
				},
				(error: unknown) => {
					if (this.#pending.get(key) === made) this.#pending.delete(key);
					throw error;
				}
			);
		this.#pending.set(key, made);
		return made;
	}

	/** Forget everything (the device goes): a make in flight still settles, and is not kept. */
	clear(): void {
		this.#generation++;
		this.#values.clear();
		this.#pending.clear();
	}
}
