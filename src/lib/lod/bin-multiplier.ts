/**
 * The range of a chart's bin step multiplier (ChartScales.binStepMultiplier),
 * which Shift+scroll moves: larger is finer. At either end a step further
 * changes nothing, and the bins readout names the bound (AdaptiveBinRung).
 */
export const BIN_MULTIPLIER_MIN = 0.1;
export const BIN_MULTIPLIER_MAX = 20;

/** Clamp a bin step multiplier into [BIN_MULTIPLIER_MIN, BIN_MULTIPLIER_MAX] (non-finite → 1.0). */
export function clampBinMultiplier(value: number): number {
	if (!Number.isFinite(value)) return 1.0;
	return Math.max(BIN_MULTIPLIER_MIN, Math.min(BIN_MULTIPLIER_MAX, value));
}

/** The bound a multiplier is at, as the readout names it; null between them. */
export function multiplierBound(multiplier: number): 'finest' | 'coarsest' | null {
	if (multiplier >= BIN_MULTIPLIER_MAX) return 'finest';
	if (multiplier <= BIN_MULTIPLIER_MIN) return 'coarsest';
	return null;
}

/**
 * Whether a Shift+scroll step (shiftWheelDelta) asks for coarser detail:
 * down, as bins coarsen (AdaptiveBinRung). Up asks for finer.
 */
export function isCoarserWheel(wheel: number): boolean {
	return wheel > 0;
}
