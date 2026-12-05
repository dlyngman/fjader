/**
 * The legend a plot spec asks for (`legend`), resolved.
 *
 * `legend: true` finds the field itself: the first mark's fill or stroke that
 * colours by a field. A field named as a string, or the `field` of a colour
 * with explicit colours (`{ field, domain, range }`); a constant colour
 * (`"#e63946"`, `"steelblue"`) colours by no field and is passed over.
 */
import { isColorConstant } from '$lib/scales/color-utils';
import { isColorFieldSpec } from './MarkRegistry';
import type { LegendSpec, PlotSpec } from './types';

/** The field a colour channel's spec colours by, or null: a constant, or none. */
function colorField(channel: unknown): string | null {
	if (typeof channel === 'string') return channel && !isColorConstant(channel) ? channel : null;
	return isColorFieldSpec(channel) ? channel.field : null;
}

export function resolveLegendSpec(spec: Pick<PlotSpec, 'legend' | 'marks'>): LegendSpec | null {
	if (!spec.legend) return null;
	if (spec.legend !== true) return spec.legend;
	for (const mark of spec.marks ?? []) {
		const channels = mark as { fill?: unknown; stroke?: unknown };
		const field = colorField(channels.fill) ?? colorField(channels.stroke);
		if (field) return { color: field };
	}
	return null;
}
