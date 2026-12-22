/**
 * Said on the page that a spec was not drawn, and why, in the element its
 * chart would have been in: a blank place and a console line is no way to
 * learn that a file is missing.
 */

import { mount, unmount } from 'svelte';
import RenderProblem from './RenderProblem.svelte';
import type { FjaderSpec } from './types';

const shown = new WeakMap<HTMLElement, { error: unknown; box: ReturnType<typeof mount> }>();

/** Show why nothing is drawn in `target`, in place of what it said before; nothing if it says so already. */
export function showRenderProblem(target: HTMLElement, error: unknown, spec?: FjaderSpec): void {
	if (shown.get(target)?.error === error) return;
	clearRenderProblem(target);
	const { width, height } = spec?.plot ?? {};
	const box = mount(RenderProblem, {
		target,
		props: {
			message: problemText(error),
			// The one way to be rid of it but another render(): a failed one has no handle.
			ondismiss: () => clearRenderProblem(target),
			width,
			height
		}
	});
	shown.set(target, { error, box });
}

/** Take away what showRenderProblem put in `target`, if anything. */
export function clearRenderProblem(target: HTMLElement): void {
	const problem = shown.get(target);
	if (!problem) return;
	shown.delete(target);
	void unmount(problem.box);
}

/** An error's first line: DuckDB lists candidates and quotes the SQL after it. */
export function problemText(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return `Nothing is drawn: ${text.trim().split('\n')[0] || 'an error with no message.'}`;
}
