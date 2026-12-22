import { describe, it, expect } from 'vitest';
import { render } from 'svelte/server';
import ProblemBox from './ProblemBox.svelte';
import RenderProblem from '$lib/spec/RenderProblem.svelte';
import { problemText } from '$lib/spec/render-problem';

/** The markup without Svelte's anchors and scoping classes. */
const html = (body: string) =>
	body
		.replace(/<!--.*?-->/g, '')
		.replace(/ class="svelte-\w+"| svelte-\w+/g, '')
		.replace(/\s+/g, ' ');

describe('ProblemBox', () => {
	it('says each problem on a line, and how many more there are', () => {
		const { body } = render(ProblemBox, {
			props: { severity: 'warning', lines: ['One.', 'Two.'], more: 3, place: 'strip' }
		});
		expect(html(body)).toContain('<p>One.</p>');
		expect(html(body)).toContain('<p>Two.</p>');
		expect(html(body)).toContain('And 3 more: see the console.');
		expect(html(body)).toContain('role="status"');
		expect(html(body)).not.toContain('fatal');
	});

	it('is an alert when fatal, and has a button only when it can be put away', () => {
		const fatal = { severity: 'fatal', lines: ['No.'], place: 'over' } as const;
		const fixed = html(render(ProblemBox, { props: fatal }).body);
		expect(fixed).toContain('role="alert"');
		expect(fixed).toMatch(/class="chart-problem over fatal"/);
		expect(fixed).not.toContain('<button');
		const { body } = render(ProblemBox, { props: { ...fatal, ondismiss: () => {} } });
		expect(html(body)).toContain('aria-label="Dismiss"');
	});

	it('is what render() says a failure with, in the room its chart would have had', () => {
		const { body } = render(RenderProblem, {
			props: { message: 'Table <b> is taken.', ondismiss: () => {}, width: 360, height: 240 }
		});
		expect(html(body)).toContain('chart-problem fills fatal');
		expect(html(body)).toContain('aria-label="Dismiss"');
		expect(html(body)).toMatch(/width: ?360px/);
		expect(html(body)).toMatch(/height: ?240px/);
		// Text, whatever an error quotes.
		expect(html(body)).toContain('Table &lt;b> is taken.');
	});
});

describe('problemText', () => {
	it('is the first line of an error, DuckDB’s list of candidates left out', () => {
		expect(problemText(new Error('Binder Error: No function.\nCandidates:\n\t+(DATE)'))).toBe(
			'Nothing is drawn: Binder Error: No function.'
		);
		expect(problemText('gone')).toBe('Nothing is drawn: gone');
		expect(problemText(new Error(''))).toBe('Nothing is drawn: an error with no message.');
	});
});
