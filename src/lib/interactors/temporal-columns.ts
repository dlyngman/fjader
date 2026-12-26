import { Type, type Table } from '@uwdata/flechette';

/**
 * A result's date and time columns, with a type of that kind (categoryFormatter):
 * flechette reads a DATE or a TIMESTAMP as epoch milliseconds and a TIME as
 * microseconds. The values stay numbers in the rows (a toggle and the sticky
 * focus compare them by value); the tooltip formats these columns.
 */
export function temporalColumns(result: Table): FieldTypes {
	let types: Record<string, string> | null = null;
	for (const field of result.schema.fields) {
		const type = TEMPORAL_TYPES.get(field.type.typeId);
		if (type) (types ??= {})[field.name] = type;
	}
	return types ?? NO_TYPES;
}
const TEMPORAL_TYPES = new Map<number, string>([
	[Type.Date, 'DATE'],
	[Type.Timestamp, 'TIMESTAMP'],
	[Type.Time, 'TIME']
]);
/** By name, the type of each field that is a date or a time. */
export type FieldTypes = Readonly<Record<string, string>>;
export const NO_TYPES: FieldTypes = {};
