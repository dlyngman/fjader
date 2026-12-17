/**
 * A mark with a query in flight parks its next one as pending, and sends it
 * when the first returns: past query()'s cache check. Two marks asking the
 * same SQL that way (two charts over one table under a brush) must still share
 * one statement, and either one cancelling must not cost the other its result.
 */
import { describe, it, expect } from 'vitest';
import { QueryEngine } from './QueryEngine';
import type { DuckDBConnection } from './QueryEngine';

const OLD_1 = 'SELECT 1 AS a';
const OLD_2 = 'SELECT 2 AS a';
const NEW = 'SELECT 3 AS a';
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A main connection whose statements each finish when told to, by their SQL. */
function heldConnection() {
	const sent: string[] = [];
	const finish = new Map<string, () => void>();
	const conn: DuckDBConnection = {
		async query(sql: string) {
			sent.push(sql);
			await new Promise<void>((r) => finish.set(sql, r));
			return { numRows: 1, get: () => ({ a: 1 }) } as never;
		},
		async close() {}
	};
	return { conn, sent, finish: (sql: string) => finish.get(sql)!() };
}

/**
 * mark-1 and mark-2 each have a query in flight, then ask the same new SQL:
 * both park it. mark-1's first query returns, and it sends the new SQL;
 * then mark-2's returns, and its pending query finds that run.
 */
async function bothPending() {
	const { conn, sent, finish } = heldConnection();
	const engine = new QueryEngine(conn);
	const old1 = engine.query(OLD_1, { callerId: 'mark-1' });
	const old2 = engine.query(OLD_2, { callerId: 'mark-2' });
	await tick();
	const new1 = engine.query(NEW, { callerId: 'mark-1' });
	const new2 = engine.query(NEW, { callerId: 'mark-2' });
	new1.catch(() => {});
	new2.catch(() => {});
	finish(OLD_1);
	await old1;
	await tick();
	finish(OLD_2);
	await old2;
	await tick();
	return { engine, sent, finish, new1, new2 };
}

describe('a pending query joins an identical run in flight', () => {
	it('two marks, both pending: one statement, both get the result', async () => {
		const { sent, finish, new1, new2 } = await bothPending();
		expect(sent).toEqual([OLD_1, OLD_2, NEW]);
		finish(NEW);
		expect((await new1).numRows).toBe(1);
		expect((await new2).numRows).toBe(1);
		expect(sent).toEqual([OLD_1, OLD_2, NEW]);
	});

	it('the joiner cancelled: it rejects, the owner still gets the result', async () => {
		const { engine, sent, finish, new1, new2 } = await bothPending();
		engine.cancel('mark-2');
		finish(NEW);
		await expect(new2).rejects.toMatchObject({ name: 'AbortError' });
		expect((await new1).numRows).toBe(1);
		expect(sent).toEqual([OLD_1, OLD_2, NEW]);
	});

	it('the owner cancelled: it rejects, the joiner still gets the result', async () => {
		const { engine, sent, finish, new1, new2 } = await bothPending();
		engine.cancel('mark-1');
		finish(NEW);
		await expect(new1).rejects.toMatchObject({ name: 'AbortError' });
		expect((await new2).numRows).toBe(1);
		expect(sent).toEqual([OLD_1, OLD_2, NEW]);
	});

	it('a finished result in the cache: the pending query sends nothing', async () => {
		const { conn, sent, finish } = heldConnection();
		const engine = new QueryEngine(conn);
		const first = engine.query(NEW, { callerId: 'mark-1' });
		await tick();
		finish(NEW);
		await first;
		const old2 = engine.query(OLD_2, { callerId: 'mark-2' });
		await tick();
		const pending = engine.query(NEW, { callerId: 'mark-2' });
		finish(OLD_2);
		await old2;
		expect((await pending).numRows).toBe(1);
		expect(sent).toEqual([NEW, OLD_2]);
	});
});
