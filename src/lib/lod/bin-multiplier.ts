/**
 * The range of a chart's bin step multiplier (ChartScales.binStepMultiplier),
 * which Shift+scroll moves: larger is finer. At either end a step further
 * changes nothing, and the bins readout names the bound (AdaptiveBinRung).
 */
export const BIN_MULTIPLIER_MIN = 0.1;
export const BIN_MULTIPLIER_MAX = 20;

/** The bound a multiplier is at, as the readout names it; null between them. */
export function multiplierBound(multiplier: number): 'finest' | 'coarsest' | null {
	if (multiplier >= BIN_MULTIPLIER_MAX) return 'finest';
	if (multiplier <= BIN_MULTIPLIER_MIN) return 'coarsest';
	return null;
}
