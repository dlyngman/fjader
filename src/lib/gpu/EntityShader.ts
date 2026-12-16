import { isNegativeOrNanExpr, NAN_BITS_HEX } from './NanShaderLib';
import { RESOLVE_WORKGROUP, STRIDED_INPUTS, stridedLoop } from './ResolveShader';

/**
 * The entity step's kernels: from a long table's rows (N, one an entity and a
 * period) to one value an entity (K, by slot), for the rows that pass a test.
 *
 * - `scatter`, over the rows: an entity's row is the one that passes the
 *   test. At most one does: whoever runs it has that guaranteed
 *   (QueryEngine.entitiesUniqueAt), so the store needs no order. NOT a
 *   maximum: `rowOf` is kept from one test to the next, and an earlier
 *   period's rows come before a later one's.
 * - `gather`, over the entities, once a channel: the value in its row.
 *   `gatherPresent` leaves an entity with none what it had: for columns
 *   overwritten since (a query's result), where its old row is another's.
 * - `presence`: 1 for an entity with a row now, 0 for one without. Never
 *   NaN: a mix takes its end at once at a NaN, which would pop a fade.
 * - `sweep`: an entity without a row emptied.
 *
 * Values are moved as their bits, never loaded as floats, so a NaN (a NULL)
 * arrives as it was. Each has its JS twin below, which the tests run and
 * /test/entity-step compares with the device.
 */

/** Rows and entities, padded: the uniform every kernel here reads. */
export const ENTITY_PARAMS_BYTES = 16;

/** A row's test, by kind: what the scatter asks of each row. */
export type RowTestKind = 'all' | 'bits';

const ROW_TESTS: Record<RowTestKind, { declares: string; passes: string }> = {
	all: { declares: '', passes: 'true' },
	// A bit a row, as a selection's mask holds it.
	bits: {
		declares: '@group(0) @binding(2) var<storage, read> bits: array<u32>;',
		passes: '((bits[row >> 5u] >> (row & 31u)) & 1u) == 1u'
	}
};

const PARAMS_WGSL = /* wgsl */ `
struct Params {
  rows: u32,
  entities: u32,
  _pad0: u32,
  _pad1: u32,
};
@group(0) @binding(0) var<uniform> params: Params;`;

/** `rowOf`: an entity's row + 1, 0 for none. */
export function scatterShader(test: RowTestKind): string {
	return /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(1) var<storage, read> slots: array<f32>;
${ROW_TESTS[test].declares}
@group(0) @binding(3) var<storage, read_write> rowOf: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> present: array<atomic<u32>>;

@compute @workgroup_size(${RESOLVE_WORKGROUP})
fn scatter(
  ${STRIDED_INPUTS}
) {
  ${stridedLoop('row', 'params.rows')} {
    if (!(${ROW_TESTS[test].passes})) { continue; }
    // No entity: -1 from a join that found none. u32() of it is 0, another's slot.
    let value = slots[row];
    if (${isNegativeOrNanExpr('value')}) { continue; }
    let slot = u32(value);
    if (slot >= params.entities) { continue; }
    atomicStore(&rowOf[slot], row + 1u);
    atomicOr(&present[slot >> 5u], 1u << (slot & 31u));
  }
}
`;
}

export const ENTITY_WGSL = /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(1) var<storage, read> source: array<u32>;
@group(0) @binding(2) var<storage, read> rowOf: array<u32>;
@group(0) @binding(3) var<storage, read> present: array<u32>;
@group(0) @binding(4) var<storage, read_write> values: array<u32>;

// What a swept entity holds: NaN for a value, 0 for a row.
override EMPTY: u32 = 0u;

fn isPresent(slot: u32) -> bool {
  return ((present[slot >> 5u] >> (slot & 31u)) & 1u) == 1u;
}

@compute @workgroup_size(${RESOLVE_WORKGROUP})
fn gather(
  ${STRIDED_INPUTS}
) {
  ${stridedLoop('slot', 'params.entities')} {
    let row = rowOf[slot];
    if (row == 0u) {
      values[slot] = ${NAN_BITS_HEX};
    } else {
      values[slot] = source[row - 1u];
    }
  }
}

// The same, but an entity with no row keeps the value it has here.
@compute @workgroup_size(${RESOLVE_WORKGROUP})
fn gatherPresent(
  ${STRIDED_INPUTS}
) {
  ${stridedLoop('slot', 'params.entities')} {
    let row = rowOf[slot];
    if (row != 0u) { values[slot] = source[row - 1u]; }
  }
}

@compute @workgroup_size(${RESOLVE_WORKGROUP})
fn presence(
  ${STRIDED_INPUTS}
) {
  ${stridedLoop('slot', 'params.entities')} {
    // The bits of 1.0 and of 0.0.
    values[slot] = select(0u, 0x3f800000u, isPresent(slot));
  }
}

@compute @workgroup_size(${RESOLVE_WORKGROUP})
fn sweep(
  ${STRIDED_INPUTS}
) {
  ${stridedLoop('slot', 'params.entities')} {
    if (!isPresent(slot)) { values[slot] = EMPTY; }
  }
}
`;

/** The bits a swept value holds. */
export const EMPTY_VALUE = Number(NAN_BITS_HEX.slice(0, -1));

const bitOf = (bits: Uint32Array, i: number) => ((bits[i >> 5] >>> (i & 31)) & 1) === 1;

/** `scatter` in JS. `bits` null: every row passes. `present` is zero before. */
export function scatterReference(
	slots: Float32Array,
	bits: Uint32Array | null,
	rows: number,
	entities: number,
	rowOf: Uint32Array,
	present: Uint32Array
): void {
	for (let row = 0; row < rows; row++) {
		if (bits && !bitOf(bits, row)) continue;
		const slot = slots[row];
		if (!(slot >= 0 && slot < entities)) continue;
		rowOf[slot] = row + 1;
		present[slot >> 5] |= 1 << (slot & 31);
	}
}

/** `gather` in JS, over bits as the kernel is. */
export function gatherEntitiesReference(
	source: Uint32Array,
	rowOf: Uint32Array,
	entities: number,
	values: Uint32Array
): void {
	for (let slot = 0; slot < entities; slot++) {
		values[slot] = rowOf[slot] === 0 ? EMPTY_VALUE : source[rowOf[slot] - 1];
	}
}

/** `gatherPresent` in JS. */
export function gatherPresentReference(
	source: Uint32Array,
	rowOf: Uint32Array,
	entities: number,
	values: Uint32Array
): void {
	for (let slot = 0; slot < entities; slot++) {
		if (rowOf[slot] !== 0) values[slot] = source[rowOf[slot] - 1];
	}
}

/** `presence` in JS. */
export function presenceReference(
	present: Uint32Array,
	entities: number,
	values: Uint32Array
): void {
	for (let slot = 0; slot < entities; slot++) values[slot] = bitOf(present, slot) ? 0x3f800000 : 0;
}

/** `sweep` in JS. */
export function sweepReference(
	present: Uint32Array,
	entities: number,
	empty: number,
	values: Uint32Array
): void {
	for (let slot = 0; slot < entities; slot++) if (!bitOf(present, slot)) values[slot] = empty;
}
