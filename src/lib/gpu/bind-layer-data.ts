/**
 * Set a layer's data bind group (group 1) in a run, unless it is the one set
 * already; null when the layer is not to draw. Its external buffers are
 * synced first (`syncExternal`), not in its draw: a group set in the pass is
 * used by the submit even when nothing draws with it, and one holding a
 * buffer given up since (a column dropped as a mark's lifecycle is replaced)
 * is rejected with the whole submit, every chart's frame in it. The draw
 * checking for itself, as it does, is too late. Returns the group now set.
 */
export function bindLayerData(
	pass: Pick<GPURenderPassEncoder, 'setBindGroup'>,
	renderer: { readonly perDataBindGroup?: GPUBindGroup | null; syncExternal?(): boolean },
	current: GPUBindGroup | null
): GPUBindGroup | null {
	if (renderer.syncExternal && !renderer.syncExternal()) return null;
	const group = renderer.perDataBindGroup;
	if (!group) return null;
	if (group !== current) pass.setBindGroup(1, group);
	return group;
}
