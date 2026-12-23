/**
 * What every chart and mark shares at bind group 2: colour configs, ramps and
 * palettes, size configs, and the identity slot table with its per-frame
 * resolve. Each buffer is made once and written on change, so one bind group
 * serves every pass. GPUCoordinator holds one, makes it on its device
 * (`init`), runs its frame steps (`updateIdentitySlots`, `encodeResolve`,
 * `afterSubmit`) and passes the scales' writes through.
 */
import {
	COLOR_CONFIG_BYTES,
	COLOR_CONFIG_SLOT_BASE_OFFSET,
	COLOR_RAMP_RESOLUTION,
	MAX_COLOR_SLOTS
} from './ColorScaleShaderLib';
import { MAX_SIZE_SLOTS } from './SizeScaleShaderLib';
import { RESOLVE_IMMEDIATE_SIZE, RESOLVE_WORKGROUP, resolvePipelineFor } from './ResolveShader';
import {
	IDENTITY_SLOT_CAPACITY,
	createIdentitySlotState,
	packIdentitySlots,
	type IdentitySlotScale,
	type SlotSource,
	type IdentitySlotState
} from './identity-slot-packing';
import type { FilterGroupRegistry } from '$lib/query-engine/FilterGroupRegistry.svelte';
import type { FieldActivity } from '$lib/query-engine/FieldActivity.svelte';

/**
 * A scale that carries its slot-table base in its own uploaded config, rather
 * than in the p4 the coordinator refills every frame.
 *
 * It is told its base and decides what to do with it — including whether the
 * base moved at all, which is why nothing here caches what was last handed out.
 */
interface SlotBaseConsumer {
	setSlotBase(base: number): void;
}

/**
 * A second block a scale packs, under an id of its own: the sub-band slots of
 * a colour scale marks are grouped by (ColorScaleState.groupBlock).
 */
export interface GroupBlock extends SlotBaseConsumer {
	readonly id: string;
	readonly slots: SlotSource;
}

/** No fields to pack, for a coordinator without filter groups. */
const NO_FIELDS: readonly FieldActivity[] = [];

/** What the identity-slot pack reads of a scale: its id, and the slots and field it offers, if any. */
interface SlotScale {
	id: string;
	slots?: SlotSource;
	identityKey?: string | null;
	/** Its second block, while it has one; null or absent: none, and no space taken. */
	groupBlock?: GroupBlock | null;
}

/** What a write made stale, counted for the pan images (PanImages.count). */
export type ScaleResourcesWrite = 'stale:config' | 'stale:slots' | 'stale:resolve';

export class ScaleResources {
	#device: GPUDevice | null = null;
	/** Every write of what all layers read: the coordinator's shared version and the images' count. */
	readonly #onWrite: (what: ScaleResourcesWrite) => void;

	#layout: GPUBindGroupLayout | null = null;
	#bindGroup: GPUBindGroup | null = null;

	/**
	 * Band identity id -> display slot, shared by every band scale at a
	 * per-scale base carried in that scale's p4. This is the `from` half.
	 *
	 * The block layout is owned by identity-slot-packing.ts, which writes it;
	 * see that file rather than a restatement here.
	 */
	#identitySlotBuffer: GPUBuffer | null = null;
	/**
	 * The `to` half. Same size, same per-scale bases, written from the same pack.
	 * The resolve pass mixes the two with each scale's t as an immediate, so a
	 * reorder in flight uploads nothing per frame.
	 */
	#identitySlotBufferTo: GPUBuffer | null = null;
	/**
	 * CPU mirror plus the per-scale bases and versions. Allocation lives in
	 * identity-slot-packing.ts; this class owns only the GPU buffer and the upload.
	 */
	#identitySlots: IdentitySlotState | null = null;
	/** Reused per frame so the hot path allocates nothing. */
	#identitySlotScales: IdentitySlotScale[] = [];
	#identitySlotEntryPool: IdentitySlotScale[] = [];
	/** Index-aligned with #identitySlotScales. Reused; null where not applicable. */
	#slotBaseConsumers: (SlotBaseConsumer | null)[] = [];
	/** Reused for the four-byte config patch. */
	#slotBasePatch = new Uint32Array(1);
	/** The same four bytes, for the written copy: one view, made once. */
	#slotBasePatchBytes = new Uint8Array(this.#slotBasePatch.buffer);

	/** What the render stages read: `mix(from, to, t)`, written by compute. */
	#identitySlotResolved: GPUBuffer | null = null;
	#slotResolveBindGroup: GPUBindGroup | null = null;
	/** Built once; encoded on every frame a t or table moves. */
	#slotResolvePassDescriptor: GPUComputePassDescriptor = { label: 'slot-resolve' };
	/** `count`, `t`, `offset` for each block's dispatch, pushed as immediates. */
	#slotResolveImmediates = new ArrayBuffer(RESOLVE_IMMEDIATE_SIZE);
	#slotResolveImmediatesView = new DataView(this.#slotResolveImmediates);

	// Color scale buffers (bindings 1-3)
	#colorConfigBuffer: GPUBuffer | null = null; // 64 configs × 48 bytes = 3KB
	/**
	 * The colour configs as written, and as the last submitted frame drew them
	 * (copied at submit when one was written since): a renderer's crossfade
	 * freezes the config its outgoing rows were drawn with
	 * (GPUCoordinator.snapshotColorConfig), which a result's domain may already
	 * have replaced in the buffer by then.
	 */
	#colorWritten = new Uint8Array(MAX_COLOR_SLOTS * COLOR_CONFIG_BYTES);
	#colorDrawn = new Uint8Array(MAX_COLOR_SLOTS * COLOR_CONFIG_BYTES);
	#colorWrittenSinceSubmit = false;
	#colorRampBuffer: GPUBuffer | null = null; // 64 ramps × 256 colors × 16 bytes = 256KB
	#colorPaletteBuffer: GPUBuffer | null = null; // 64 palettes × 32 colors × 16 bytes = 32KB

	// Size scale buffer (binding 4). UNIFORM, not storage — see
	// SIZE_SCALE_BINDINGS for why, and for what it buys.
	#sizeConfigBuffer: GPUBuffer | null = null; // MAX_SIZE_SLOTS × 16 bytes = 1KB
	#maxSizeSlots = MAX_SIZE_SLOTS;

	// Constants
	#maxColorSlots = MAX_COLOR_SLOTS;
	#rampColorsPerSlot = COLOR_RAMP_RESOLUTION;
	#paletteColorsPerSlot = 32;

	constructor(onWrite: (what: ScaleResourcesWrite) => void) {
		this.#onWrite = onWrite;
	}

	/** Group 2's layout, for every render and compute pipeline. */
	get layout(): GPUBindGroupLayout | null {
		return this.#layout;
	}

	/** Group 2's bind group, set in every pass. */
	get bindGroup(): GPUBindGroup | null {
		return this.#bindGroup;
	}

	/** A band scale's base in the shared slot table (its p4), once packed. */
	slotBase(scaleId: string): number | undefined {
		return this.#identitySlots?.offsets.get(scaleId);
	}

	/**
	 * Make the group's layout, buffers and bind group on `device`, kept until
	 * destroy. Binding 0 was the global scale table; a chart's scales now arrive as
	 * immediates, M4's and parallel coordinates' through their own. The rest
	 * keep their numbers, so no shader that reads them changed.
	 */
	init(device: GPUDevice): void {
		this.#device = device;
		this.#layout = device.createBindGroupLayout({
			label: 'scale-resources-layout',
			entries: [
				{
					// Binding 1: Color scale configs.
					//
					// Uniform, and visible to the VERTEX stage as well: selection
					// dimming reads a colour scale's slotBase per vertex. As storage
					// it would count against the default 8 storage buffers of every
					// stage that sees it, the placement kernels' included, which
					// sit at 7-8; as a uniform it counts against the separate
					// uniform limit. Same move as binding 4.
					// COMPUTE too: the appearance kernels dim by ordinal colour.
					binding: 1,
					visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
					buffer: { type: 'uniform' }
				},
				{
					// Binding 2: Color ramps (fragment only)
					binding: 2,
					visibility: GPUShaderStage.FRAGMENT, // ← Changed
					buffer: { type: 'read-only-storage' }
				},
				{
					// Binding 3: Ordinal palettes (fragment only)
					binding: 3,
					visibility: GPUShaderStage.FRAGMENT, // ← Changed
					buffer: { type: 'read-only-storage' }
				},
				{
					// Binding 4: Size scale configs (vertex only).
					//
					// Uniform rather than storage. 1 KB of 16-byte configs written on
					// a domain change, which is what uniform buffers are for — and it
					// returns a slot to the vertex stage's storage budget, which sits
					// at the default 8 and has to fit a `from` and a `to` per animated
					// value channel.
					//
					// COMPUTE too: a placement kernel sizes a dot by its size scale.
					binding: 4,
					visibility: GPUShaderStage.VERTEX | GPUShaderStage.COMPUTE,
					buffer: { type: 'uniform' }
				},
				{
					// Binding 5: the RESOLVED slot table — identity id -> where that
					// id is right now. A compute pass writes it once per frame from
					// `from`, `to` and each block's `t`; the render stages read this one
					// buffer and do no interpolation.
					//
					// Storage, where it used to be two uniforms. It costs each stage
					// that sees it one of the default 8 storage buffers (a Rects
					// draw's vertex stage holds 2, this and its record; its placement
					// kernels 7-8) — and in exchange
					// the vec4 packing, the 64 KB uniform binding cap and the
					// 16384-float global ceiling all go away with the address space.
					//
					// `from` and `to` are not here at all any more. They are bound to
					// the compute pipeline, which has its own budget.
					//
					// FRAGMENT as well as VERTEX: band axes resolve a slot in the
					// vertex stage, and ordinal colour resolves its palette rank in
					// the fragment stage. Both read their selection activity, the
					// second half of each block, in the vertex stage.
					// COMPUTE too: placement resolves band slots and reads activity.
					binding: 5,
					visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
					buffer: { type: 'read-only-storage' }
				}
			]
		});

		// Create color scale buffers (must happen before bind group creation)
		this.#createColorScaleBuffers();
		this.#createIdentitySlotBuffer();

		this.#bindGroup = device.createBindGroup({
			label: 'scale-resources',
			layout: this.#layout,
			entries: [
				{ binding: 1, resource: { buffer: this.#colorConfigBuffer! } },
				{ binding: 2, resource: { buffer: this.#colorRampBuffer! } },
				{ binding: 3, resource: { buffer: this.#colorPaletteBuffer! } },
				{ binding: 4, resource: { buffer: this.#sizeConfigBuffer! } },
				// The resolved slot table, written by the compute pass.
				{ binding: 5, resource: { buffer: this.#identitySlotResolved! } }
			]
		});
	}

	#createColorScaleBuffers(): void {
		const device = this.#device!;

		// ColorConfig buffer: 64 slots × 48 bytes each. A uniform, so the vertex
		// stage can read it without a storage binding — see COLOR_SCALE_BINDINGS.
		this.#colorConfigBuffer = device.createBuffer({
			label: 'ColorConfig uniform',
			size: this.#maxColorSlots * COLOR_CONFIG_BYTES,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		});

		// Color ramp buffer: 64 slots × 256 colors × 4 floats × 4 bytes
		this.#colorRampBuffer = device.createBuffer({
			label: 'ColorRamp SSBO',
			size: this.#maxColorSlots * this.#rampColorsPerSlot * 4 * 4,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
		});

		// Ordinal palette buffer: 64 slots × 32 colors × 4 floats × 4 bytes
		this.#colorPaletteBuffer = device.createBuffer({
			label: 'OrdinalPalette SSBO',
			size: this.#maxColorSlots * this.#paletteColorsPerSlot * 4 * 4,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
		});

		// Size config buffer: MAX_SIZE_SLOTS slots × 16 bytes each. The size is
		// not just an allocation any more — a uniform array is declared at a fixed
		// length, so the bound buffer must be at least that big or pipeline
		// creation fails. Both come from the same constant.
		this.#sizeConfigBuffer = device.createBuffer({
			label: 'SizeConfig uniform',
			size: this.#maxSizeSlots * 16,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		});
	}

	/**
	 * Buffers for the slot table and its per-frame resolve.
	 *
	 * `from` and `to` are compute-stage inputs; `resolved` is what the render
	 * stages bind. The pipeline is the shared resolve kernel's, the same one a
	 * mark's morphing channels use.
	 *
	 * Nothing ever dispatches over the permanent empty block, so `resolved`
	 * relies on WebGPU zero-initialising a new buffer for that block's count of
	 * 0 — which the spec guarantees, and which is exactly what a parked scale
	 * must read.
	 */
	#createIdentitySlotBuffer(): void {
		if (this.#identitySlotBuffer) return;
		const device = this.#device!;
		const bytes = IDENTITY_SLOT_CAPACITY * 4;
		this.#identitySlots = createIdentitySlotState(IDENTITY_SLOT_CAPACITY);

		const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
		this.#identitySlotBuffer = device.createBuffer({
			label: 'identity-slot-table-from',
			size: bytes,
			usage: storage
		});
		this.#identitySlotBufferTo = device.createBuffer({
			label: 'identity-slot-table-to',
			size: bytes,
			usage: storage
		});
		this.#identitySlotResolved = device.createBuffer({
			label: 'identity-slot-table-resolved',
			size: bytes,
			usage: GPUBufferUsage.STORAGE
		});
		this.#slotResolveBindGroup = device.createBindGroup({
			label: 'slot-resolve-bind-group',
			layout: resolvePipelineFor(device).layout,
			entries: [
				{ binding: 0, resource: { buffer: this.#identitySlotBuffer } },
				{ binding: 1, resource: { buffer: this.#identitySlotBufferTo } },
				{ binding: 2, resource: { buffer: this.#identitySlotResolved } }
			]
		});
	}

	/**
	 * Encode the resolve: one dispatch per block the pack listed, each with its
	 * own `count`, `t` and `offset`.
	 *
	 * A block is listed when its table was rewritten or its `t` moved. Settling
	 * is one of those — t lands on 1 and the table is repacked — so the final
	 * position is resolved without a special case, and a frame where nothing
	 * moved (a pan, a hover, another mark's own animation) dispatches nothing.
	 *
	 * Reads the pack from this same frame: updateIdentitySlots runs first in
	 * the coordinator's frame, and the list is overwritten by the next pack.
	 */
	encodeResolve(encoder: GPUCommandEncoder): void {
		const state = this.#identitySlots;
		if (!state) return;
		const { resolves, resolveCount } = state.result;
		if (resolveCount === 0) return;
		// Slots resolved on the GPU this frame (a selection's fade, a band's
		// travel) change what layers read with no upload: a pan image goes stale.
		this.#onWrite('stale:resolve');

		const immediates = this.#slotResolveImmediatesView;
		const pass = encoder.beginComputePass(this.#slotResolvePassDescriptor);
		pass.setPipeline(resolvePipelineFor(this.#device!).pipeline);
		pass.setBindGroup(0, this.#slotResolveBindGroup!);
		for (let i = 0; i < resolveCount; i++) {
			const block = resolves[i];
			immediates.setUint32(0, block.length, true);
			immediates.setFloat32(4, block.t, true);
			immediates.setUint32(8, block.base, true);
			pass.setImmediates(0, this.#slotResolveImmediates);
			pass.dispatchWorkgroups(Math.ceil(block.length / RESOLVE_WORKGROUP));
		}
		pass.end();
	}

	/**
	 * Pack every band scale's slot table into the shared buffer and assign
	 * each one an offset (slotBase), which the coordinator then writes into
	 * its p4. `all` is the coordinator's scales; `registry` its filter groups.
	 *
	 * Uploads only the range that moved: slot tables change on reorder, not per
	 * frame, so a static chart costs no writeBuffer here, and neither does an
	 * animating one — its `t` goes to the resolve as an immediate. Offsets are
	 * recomputed every call because a scale appearing or disappearing shifts
	 * the ones after it — cheap, since it is a running sum over a handful of
	 * scales.
	 */
	updateIdentitySlots(all: readonly SlotScale[], registry: FilterGroupRegistry | null): void {
		const state = this.#identitySlots;
		if (!state) return;

		// Collect this frame's band scales into the reused array. The
		// packing itself is pure — see identity-slot-packing.ts, which is where the
		// allocator, the capacity fallback and the eviction sweep are tested.
		// Entries are pooled and overwritten in place: this runs every frame, and
		// an object per scale per frame is garbage for nothing.
		const scales = this.#identitySlotScales;
		scales.length = 0;
		const consumers = this.#slotBaseConsumers;
		consumers.length = 0;
		for (let i = 0; i < all.length; i++) {
			const scale = all[i];
			// Any scale that offers slots wants them packed. It used to gate on
			// band|point, which was the same set at the time; ordinal colour offers
			// them now, and gating on the type would have meant listing every kind
			// here as each migrates.
			const slots = scale.slots;
			if (!slots) continue;
			// The field whose activity block this scale's header points at. Every
			// field a scale draws has one, so a selection moves nothing; the
			// registry creates its FieldActivity once (a Map lookup after that).
			const field = scale.identityKey ?? null;
			if (field) registry?.field(field);
			this.#offerSlots(
				scale.id,
				slots,
				field,
				(scale as unknown as SlotBaseConsumer).setSlotBase
					? (scale as unknown as SlotBaseConsumer)
					: null
			);
			// Its sub-band slots, while a mark groups by it. No field: nothing
			// dims through this block, the scale's own is read for that.
			const group = scale.groupBlock;
			if (group) this.#offerSlots(group.id, group.slots, null, group);
		}

		// Every field follows its live identity here, where nothing is reactive:
		// a reload snaps its fades, a grown dim extends them. Two comparisons a
		// field when nothing moved.
		const fields = registry?.fields ?? NO_FIELDS;
		for (let i = 0; i < fields.length; i++) fields[i].reconcile();

		const { uploadStart, uploadEnd } = packIdentitySlots(
			scales,
			state,
			fields,
			registry?.groupCount ?? 0
		);

		// Hand back the base to any scale that reads it from its own config rather
		// than from p4. A band scale's base is refilled into p4 every frame; an
		// ordinal colour scale's lives in a config uploaded only when the scale
		// changes, so it patches the four bytes itself. Without that a colour
		// scale keeps a base that belonged to it before a neighbour resized, and
		// reads another scale's ranks.
		//
		// Told unconditionally, because whether the base actually moved is the
		// scale's own state to compare — it holds the last one it was given, and
		// an instance that has never received one cannot match. Deduplicating
		// here instead meant a cache of another object's field, on an object
		// owned by neither.
		//
		// Walks the parallel array captured during collection rather than
		// searching `all` per entry: this runs every frame.
		for (let i = 0; i < consumers.length; i++) {
			const scale = consumers[i];
			if (!scale) continue;
			const base = state.offsets.get(scales[i].id);
			if (base === undefined) continue;
			scale.setSlotBase(base);
		}

		if (uploadEnd === 0) return;

		const queue = this.#device!.queue;
		const bytes = uploadStart * 4;
		const size = uploadEnd - uploadStart;
		this.#onWrite('stale:slots');
		queue.writeBuffer(
			this.#identitySlotBuffer!,
			bytes,
			state.buffer as Float32Array<ArrayBuffer>,
			uploadStart,
			size
		);
		queue.writeBuffer(
			this.#identitySlotBufferTo!,
			bytes,
			state.bufferTo as Float32Array<ArrayBuffer>,
			uploadStart,
			size
		);
	}

	/** One block for this frame's pack, in a pooled entry: this runs every frame. */
	#offerSlots(
		id: string,
		slots: SlotSource,
		field: string | null,
		consumer: SlotBaseConsumer | null
	): void {
		const scales = this.#identitySlotScales;
		const entry = (this.#identitySlotEntryPool[scales.length] ??= { id, slots, field });
		entry.id = id;
		entry.slots = slots;
		entry.field = field;
		scales.push(entry);
		// Index-aligned with the scales, so the base can be handed back after
		// packing without searching for the instance again.
		this.#slotBaseConsumers.push(consumer);
	}

	/** The frame was submitted: the colour configs as written are now as drawn (only when one was). */
	afterSubmit(): void {
		if (!this.#colorWrittenSinceSubmit) return;
		this.#colorDrawn.set(this.#colorWritten);
		this.#colorWrittenSinceSubmit = false;
	}

	/**
	 * Write a ColorConfig struct to the config buffer.
	 *
	 * @param {number} slot - Config slot index (0-63)
	 * @param {ArrayBuffer} configData - 48-byte config struct from ColorScaleState
	 */
	writeColorConfig(slot: number, configData: ArrayBufferLike): void {
		if (!this.#colorConfigBuffer) {
			console.warn('[ScaleResources] Color config buffer not initialized');
			return;
		}

		if (slot < 0 || slot >= this.#maxColorSlots) {
			console.warn(`[ScaleResources] Invalid color config slot: ${slot}`);
			return;
		}

		const byteOffset = slot * COLOR_CONFIG_BYTES;
		this.#onWrite('stale:config');
		this.#device!.queue.writeBuffer(this.#colorConfigBuffer, byteOffset, configData);
		this.#colorWritten.set(
			new Uint8Array(configData, 0, Math.min(configData.byteLength, COLOR_CONFIG_BYTES)),
			byteOffset
		);
		this.#colorWrittenSinceSubmit = true;
	}

	/**
	 * Patch one colour config's `slotBase` — the four bytes that move when the
	 * packer shifts this scale's block in the shared slot table.
	 *
	 * Separate from `writeColorConfig` because the rest of the struct is written
	 * when the SCALE changes, while the base moves whenever a NEIGHBOURING scale
	 * resizes. The scale calls this itself; this owns the buffer, not the
	 * decision. `field` is which base: its palette ranks', or its sub-band
	 * slots' (COLOR_CONFIG_GROUP_SLOT_BASE_OFFSET).
	 */
	writeColorConfigSlotBase(
		slot: number,
		base: number,
		field: number = COLOR_CONFIG_SLOT_BASE_OFFSET
	): void {
		if (!this.#colorConfigBuffer) return;
		if (slot < 0 || slot >= this.#maxColorSlots) {
			console.warn(`[ScaleResources] Invalid color config slot: ${slot}`);
			return;
		}
		this.#slotBasePatch[0] = base;
		this.#onWrite('stale:config');
		this.#device!.queue.writeBuffer(
			this.#colorConfigBuffer,
			slot * COLOR_CONFIG_BYTES + field,
			this.#slotBasePatch
		);
		this.#colorWritten.set(this.#slotBasePatchBytes, slot * COLOR_CONFIG_BYTES + field);
		this.#colorWrittenSinceSubmit = true;
	}

	/**
	 * Write a 256-color gradient ramp to the ramp buffer.
	 *
	 * @param {number} slot - Ramp slot index (0-63)
	 * @param {Float32Array} rampData - 1024 floats (256 colors × RGBA)
	 */
	writeColorRamp(slot: number, rampData: Float32Array<ArrayBuffer>): void {
		if (!this.#colorRampBuffer) {
			console.warn('[ScaleResources] Color ramp buffer not initialized');
			return;
		}

		if (slot < 0 || slot >= this.#maxColorSlots) {
			console.warn(`[ScaleResources] Invalid color ramp slot: ${slot}`);
			return;
		}

		// Each slot = 256 colors × 4 floats × 4 bytes = 4096 bytes
		const byteOffset = slot * this.#rampColorsPerSlot * 4 * 4;
		this.#onWrite('stale:config');
		this.#device!.queue.writeBuffer(this.#colorRampBuffer, byteOffset, rampData);
	}

	/**
	 * Write a 32-color ordinal palette to the palette buffer.
	 *
	 * @param {number} slot - Palette slot index (0-63)
	 * @param {Float32Array} paletteData - 128 floats (32 colors × RGBA)
	 */
	writeColorPalette(slot: number, paletteData: Float32Array<ArrayBuffer>): void {
		if (!this.#colorPaletteBuffer) {
			console.warn('[ScaleResources] Color palette buffer not initialized');
			return;
		}

		if (slot < 0 || slot >= this.#maxColorSlots) {
			console.warn(`[ScaleResources] Invalid color palette slot: ${slot}`);
			return;
		}

		// Each slot = 32 colors × 4 floats × 4 bytes = 512 bytes
		const byteOffset = slot * this.#paletteColorsPerSlot * 4 * 4;
		this.#onWrite('stale:config');
		this.#device!.queue.writeBuffer(this.#colorPaletteBuffer, byteOffset, paletteData);
	}

	/**
	 * Write a SizeConfig struct to the size config buffer.
	 *
	 * @param {number} slot - Config slot index (0-63)
	 * @param {ArrayBuffer} configData - 16-byte config struct from SizeScaleState
	 */
	writeSizeConfig(slot: number, configData: ArrayBufferLike): void {
		if (!this.#sizeConfigBuffer) {
			console.warn('[ScaleResources] Size config buffer not initialized');
			return;
		}

		if (slot < 0 || slot >= this.#maxSizeSlots) {
			console.warn(`[ScaleResources] Invalid size config slot: ${slot}`);
			return;
		}

		const byteOffset = slot * 16;
		this.#onWrite('stale:config');
		this.#device!.queue.writeBuffer(this.#sizeConfigBuffer, byteOffset, configData);
	}

	/** Whether colour config `slot` can be copied (the buffers exist, the slot is one). */
	canCopyColorConfig(slot: number): boolean {
		return !!this.#colorConfigBuffer && slot >= 0 && slot < this.#maxColorSlots;
	}

	/**
	 * Copy colour config `from` as the last submitted frame drew it into slot
	 * `to` (a crossfade's snapshot, GPUCoordinator.snapshotColorConfig).
	 */
	copyDrawnColorConfig(from: number, to: number): void {
		const at = from * COLOR_CONFIG_BYTES;
		const bytes = this.#colorDrawn.slice(at, at + COLOR_CONFIG_BYTES);
		this.writeColorConfig(to, bytes.buffer);
	}

	/** Every buffer goes, with the layout and bind group: init makes them again on a new device. */
	destroy(): void {
		this.#colorConfigBuffer?.destroy();
		this.#colorRampBuffer?.destroy();
		this.#colorPaletteBuffer?.destroy();
		this.#sizeConfigBuffer?.destroy();
		// The slot tables and their resolve inputs and output.
		this.#identitySlotBuffer?.destroy();
		this.#identitySlotBufferTo?.destroy();
		this.#identitySlotResolved?.destroy();

		this.#colorConfigBuffer = null;
		this.#colorRampBuffer = null;
		this.#colorPaletteBuffer = null;
		this.#sizeConfigBuffer = null;
		this.#identitySlotBuffer = null;
		this.#identitySlotBufferTo = null;
		this.#identitySlotResolved = null;
		this.#slotResolveBindGroup = null;
		this.#identitySlots = null;
		this.#colorWrittenSinceSubmit = false;
		this.#layout = null;
		this.#bindGroup = null;
		this.#device = null;
	}
}
