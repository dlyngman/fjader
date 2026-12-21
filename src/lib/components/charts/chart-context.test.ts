import { describe, it, expect } from 'vitest';
import { createChartContext, type ChartContextOwn, type ChartContextParts } from './chart-context';

/** Parts with only what these tests read; the rest is never touched at creation. */
function parts(scales: () => unknown): ChartContextParts {
	return {
		layout: { width: 400 },
		scales,
		chartReadout: null,
		chartVisibility: {},
		chartHover: {},
		scaleGeneration: {},
		declarationRegistry: {},
		chartConfig: {},
		gpuCoordinator: null,
		registerScaleType: () => {},
		unregisterScaleType: () => {},
		placeExtent: () => {},
		placeColumnExtent: () => {},
		unregisterMark: () => {},
		suspendMark: undefined,
		resumeMark: undefined,
		setParallelColumns: () => {}
	} as unknown as ChartContextParts;
}

function own(read: { xScale: number; reads: number }): ChartContextOwn {
	return {
		get xScale() {
			read.reads++;
			return read.xScale;
		},
		yScale: null,
		xBandwidth: 0,
		yBandwidth: 0,
		currentXDataPoint: null,
		currentYDataPoint: null,
		currentXScreenPoint: null,
		currentYScreenPoint: null,
		pointerInCell: false,
		fx: null,
		fxDomain: null,
		isFaceted: false,
		facetChartIds: [],
		facetBandScale: null,
		tooltipManager: null,
		binStepMultiplier: 1,
		reroutePress: () => {}
	} as unknown as ChartContextOwn;
}

describe('createChartContext', () => {
	it("keeps a component's own getters as getters: not read at creation, live after", () => {
		const read = { xScale: 1, reads: 0 };
		const ctx = createChartContext(
			parts(() => null),
			own(read)
		);
		expect(read.reads).toBe(0);
		expect(ctx.xScale).toBe(1);
		read.xScale = 2;
		expect(ctx.xScale).toBe(2);
		expect(read.reads).toBe(2);
		expect(Object.getOwnPropertyDescriptor(ctx, 'xScale')?.get).toBeTypeOf('function');
	});

	it('reads the scales through their function at each access (made after the marks mount)', () => {
		let scales: { xLabel: string } | null = null;
		const ctx = createChartContext(
			parts(() => scales),
			own({ xScale: 0, reads: 0 })
		);
		expect(ctx.xLabel).toBeUndefined();
		scales = { xLabel: 'distance' };
		expect(ctx.xLabel).toBe('distance');
		expect(ctx.width).toBe(400);
	});
});
