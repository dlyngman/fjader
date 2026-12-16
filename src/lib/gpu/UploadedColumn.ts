import type { GpuColumn } from './gpu-column';

/**
 * A column whose values come from the CPU, a query result's, uploaded into
 * one buffer again for each: the same object from result to result, its
 * `contentVersion` moving. Made for the most rows it will hold.
 */
export class UploadedColumn implements GpuColumn {
	buffer: GPUBuffer | null;
	/** The rows last uploaded. */
	length = 0;
	readonly version = 1;
	contentVersion = 0;
	readonly resident = false;
	#device: GPUDevice;
	#data: Float32Array | null = null;

	constructor(device: GPUDevice, label: string, capacity: number) {
		this.#device = device;
		this.buffer = device.createBuffer({
			label,
			size: Math.max(4, capacity * 4),
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
		});
	}

	/** Hold `data`; the array already held is not uploaded again. */
	write(data: Float32Array): void {
		if (!this.buffer || data === this.#data) return;
		this.#data = data;
		this.length = data.length;
		this.#device.queue.writeBuffer(this.buffer, 0, data as Float32Array<ArrayBuffer>);
		this.contentVersion++;
	}

	hold(): boolean {
		return this.buffer !== null;
	}
	release(): void {}

	/** Give up the buffer, by `retire`: a frame may still read it. */
	destroy(retire: (buffer: GPUBuffer) => void): void {
		if (this.buffer) retire(this.buffer);
		this.buffer = null;
		this.#data = null;
	}
}
