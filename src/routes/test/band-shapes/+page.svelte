<script>
	/**
	 * Shapes on a band axis, and what a mark does with rows at one place.
	 *
	 * 1. Penguins by island and species: stacked, or `stack={false}`, each
	 *    species' bar from 0 over the ones before it.
	 * 2. A table with one row a bar and no value near 0, `stack={false}`: the
	 *    bars still start at 0, though the axis shows a column, not an aggregate.
	 *
	 * 3. Flipper length by species, density curves: overlaid, each of area 1 (or
	 *    one total for the three), or stacked.
	 * 4. Diamond prices by cut, a box plot of three marks (whiskers, box,
	 *    median), brushed by carat: all three move together, and a cut the brush
	 *    empties leaves nothing behind.
	 * 5. The same box plot from a spec, as Python writes it.
	 * 6. Penguins' mass by species, lying down: the axis does not start at 0.
	 *
	 * 7. Penguins by island, a bar a species side by side, under a brush: an
	 *    emptied species leaves its place open, and the others stay put. And sums
	 *    past what an f32 holds, for the tooltip's digits.
	 * 8. The same by sex, the species stacked within each.
	 * 9. A box plot a sex for each species: box, whiskers and median in one
	 *    place, the median in one colour (group="sex").
	 * 10. Chart 9 from a spec.
	 * 11. Chart 8 sorted, at any width: the axis's row of group labels.
	 * 12. Lying down: the names in a column beside the left axis.
	 * 13. Dots spread over their band (jitter), over a box plot; categories on
	 *    both axes; and 200 000 of them, culled.
	 * 14. Jitter with no category axis: a warning, and dots as without it.
	 * 15. Every penguin over chart 9's boxes, each dot in its sex's part of the
	 *    band; the same lying down, coloured by another field than it is grouped
	 *    by; categories on both axes; and 200 000 flights, culled.
	 * 16. A group on no category axis (a warning), and by a number of too many
	 *    values (nothing drawn, and the chart says why).
	 * 17. Violins: a density for each species, mirrored, one side of its band
	 *    under jittered dots, lying down, a curve a sex in each band, and in
	 *    facets.
	 * 18. Violins from a spec, as Python writes them: whole, one half, of a sum
	 *    of weights, and split.
	 * 19. Violins in groups: side by side in their band, or two back to back;
	 *    under medians, lying down and in facets.
	 * 20. Histogram-violins: whole, grouped, split, under a curve of the same
	 *    density, lying down, in facets and from a spec.
	 * 21. An area whose fill and by are one field, as one coloured by it alone.
	 * 22. Violins that cannot be drawn as asked.
	 * 23. The violin and box marks, the README's recipes, and the marks they stand for.
	 *
	 * Record, brush chart 4 by hand, Stop, Save log: box-morph.json, with every
	 * frame, statement and transition between, to tell a dropped frame from
	 * marks that land apart.
	 */
	import { count, max, median, min, sql, sum } from '@uwdata/mosaic-sql';
	import { onDestroy, onMount } from 'svelte';
	import { bin, initFjader, kde, quantile, stackY } from '$lib';
	import PlotFromSpec from '$lib/spec/PlotFromSpec.svelte';
	import {
		AreaMarkX,
		AreaMarkY,
		AxisBottom,
		AxisLeft,
		BarMarkY,
		ChartContainer,
		DotsMark,
		Frame,
		Legend,
		BarMarkX,
		BoxMarkX,
		BoxMarkY,
		IntervalX,
		RectXMark,
		RectYMark,
		RuleMarkX,
		RuleMarkY,
		TickMarkX,
		TickMarkY,
		Toggle,
		ViolinMarkX,
		ViolinMarkY
	} from '$lib/components';

	import { attachQueryLog } from '$lib/query-engine/debug/query-log';
	import { FrameProbe } from '../dashboard-30/frame-probe';

	const { queryEngine, gpuCoordinator } = initFjader();

	/** What a recording holds; nothing listens until Record. */
	let recording = $state(false);
	let recorded = $state(false);
	let probe = null;
	let log = null;
	let transitions = [];
	let stopTransitions = null;
	async function record() {
		await gpuCoordinator.ready;
		release();
		transitions = [];
		log = attachQueryLog(queryEngine);
		stopTransitions = gpuCoordinator.observeTransitions((t) => transitions.push(t));
		probe = new FrameProbe({ mutationRoot: null, device: gpuCoordinator.device });
		probe.setPhase('brush');
		probe.start();
		recording = true;
		recorded = false;
	}
	function stop() {
		probe.stop();
		stopTransitions();
		log.detach();
		recording = false;
		recorded = true;
	}
	const save = () =>
		log.download('box-morph.json', {
			userAgent: navigator.userAgent,
			transitions,
			summary: probe.summarize('brush'),
			probe: probe.toJSON()
		});
	/** Take down the last recording's probe: it patches the GPU device while it lives. */
	function release() {
		stopTransitions?.();
		log?.detach();
		probe?.destroy();
		probe = null;
	}
	onDestroy(release);

	let isLoaded = $state(false);
	let loadError = $state(null);
	let stacked = $state(true);

	/** Chart 3's transforms, made once: another array rebuilds the mark. */
	const CURVES = {
		overlaid: [kde()],
		'overlaid, one total': [kde({ common: true })],
		stacked: [kde(), stackY()]
	};
	let curves = $state('overlaid');

	/** Chart 11: its width, its axis's rows, and what colours it. */
	let rowsWidth = $state(860);
	let rows = $state(undefined);
	let bySex = $state(false);

	/** Chart 12: its height, its axis's rows and title, and whether it is faceted. */
	let columnHeight = $state(260);
	let columnRows = $state(undefined);
	let columnTitle = $state('default');
	let columnFacets = $state(false);

	/** Chart 13: the part of its band a dot is spread over. */
	let jitter = $state(true);

	/** Chart 15: what its dots are grouped by, and how far they are spread. */
	const GROUPS = { 'sex, the fill’s (true)': true, 'sex, by name': 'sex', none: false };
	let dotGroup = $state('sex, the fill’s (true)');
	let dotJitter = $state(true);

	/** Chart 17: how its curves are made, and whether they are outlined. */
	const VIOLINS = {
		'area 1 each': [kde()],
		'by count': [kde({ common: true })],
		'not smoothed': []
	};
	let violins = $state('area 1 each');
	let outlined = $state(true);
	let densityTip = $state(false);
	const COLUMN_TITLES = {
		default: {},
		'at 32': { titleOffset: 32 },
		auto: { titleOffset: 'auto' },
		top: { titlePlacement: 'top' }
	};

	const CUTS = { x: ['Fair', 'Good', 'Very Good', 'Premium', 'Ideal'] };
	/** The part of the band the median spans, in chart 4. */
	let tickWidth = $state(1);
	const MEDIAN = 'light-dark(#111, #fff)';
	/** Chart 7: side by side, or stacked again. */
	let grouped = $state(true);
	const groupedBoxSpec = {
		xLabel: 'species',
		yLabel: 'body mass (g)',
		height: 260,
		marks: [
			{ mark: 'ruleX', x: 'species', y1: 'min(body_mass)', y2: 'max(body_mass)', stroke: 'sex' },
			{
				mark: 'barY',
				x: 'species',
				y1: 'quantile(body_mass, 0.25)',
				y2: 'quantile(body_mass, 0.75)',
				fill: 'sex'
			},
			{ mark: 'tickY', x: 'species', y: 'median(body_mass)', stroke: MEDIAN, group: 'sex' }
		].map((m) => ({ group: true, ...m, table: 'shapes_penguins', selection: 'flipper' }))
	};
	/** Chart 19: how the two sexes share a band. */
	const SHARED = {
		'side by side': { fill: 'sex', group: true },
		split: { fill: 'sex', side: 'split' },
		'side by side, coloured by species': { fill: 'species', group: 'sex' },
		'split, coloured by species': { fill: 'species', group: 'sex', side: 'split' },
		'a half each, side by side': { fill: 'sex', group: true, side: 'right' },
		overlaid: { fill: 'sex' }
	};
	let shared = $state('side by side');
	/** Chart 20: how its bars share a band, and what they show. */
	const BARS = {
		whole: { fill: 'species' },
		'side by side': { fill: 'sex', group: true },
		split: { fill: 'sex', side: 'split' },
		'split, coloured by species': { fill: 'species', group: 'sex', side: 'split' },
		'one half': { fill: 'species', side: 'right' },
		'overlapping (0.5)': { fill: 'sex' }
	};
	let bars = $state('whole');
	let barStat = $state('count');
	let underCurve = $state(true);
	const HISTOGRAM_VIOLIN_SPEC = {
		xLabel: 'species',
		yLabel: 'body mass (g)',
		height: 300,
		marks: [
			{
				mark: 'rectX',
				table: 'shapes_penguins',
				x: 'species',
				y: { bin: 'body_mass' },
				fill: 'sex',
				side: 'split',
				nulls: 'drop',
				stat: 'density',
				selection: 'flipper20'
			}
		]
	};
	/** Chart 18: a whole violin, one half of it, one of weighted rows, and two sexes back to back. */
	const VIOLIN_SPECS = [
		{},
		{ side: 'left' },
		{ spread: 'sum(flipper_length)' },
		{ fill: 'sex', side: 'split', nulls: 'drop' }
	].map((props) => ({
		xLabel: 'species',
		yLabel: 'body mass (g)',
		height: 300,
		marks: [
			{
				mark: 'areaX',
				table: 'shapes_penguins',
				x: 'species',
				y: { bin: 'body_mass', steps: 60 },
				fill: 'species',
				transforms: [{ transform: 'kde' }],
				selection: 'flipper',
				...props
			}
		]
	}));
	const boxSpec = {
		xLabel: 'cut',
		yLabel: 'price ($)',
		height: 300,
		marks: [
			{ mark: 'ruleX', table: 'shapes_diamonds', x: 'cut', y1: 'min(price)', y2: 'max(price)' },
			{
				mark: 'barY',
				table: 'shapes_diamonds',
				x: 'cut',
				y1: 'quantile(price, 0.25)',
				y2: 'quantile(price, 0.75)',
				domain: CUTS
			},
			{
				mark: 'tickY',
				table: 'shapes_diamonds',
				x: 'cut',
				y: 'median(price)',
				stroke: MEDIAN
			},
			{ mark: 'ruleY', y: 10000, stroke: '#d62728' }
		].map((m) => (m.table ? { ...m, selection: 'carat' } : m))
	};

	/** What a click on chart 7 selects by. */
	let clickField = $state('island');
	/** An odd weight, so a sum of them ends in digits an f32 loses. */
	const BIG = sql`CAST("body_mass" AS DOUBLE) * 1003 + 1`;
	let bigSums = $state([]);

	onMount(async () => {
		try {
			const url = `${location.origin}/data/penguins.parquet`;
			const diamonds = `${location.origin}/data/diamonds.csv`;
			await queryEngine.exec(`
				CREATE TABLE shapes_flights AS
				SELECT delay, CASE WHEN distance < 500 THEN 'short' WHEN distance < 1000 THEN 'medium'
					ELSE 'long' END AS haul, CASE WHEN "time" < 6 THEN 'night' WHEN "time" < 12 THEN 'morning'
					WHEN "time" < 18 THEN 'afternoon' ELSE 'evening' END AS block
				FROM read_parquet('${location.origin}/data/flights-200k.parquet')
			`);
			await queryEngine.exec(`
				CREATE TABLE shapes_penguins AS SELECT * FROM read_parquet('${url}');
				CREATE TABLE shapes_values AS
				SELECT * FROM (VALUES ('a', 80), ('b', 90), ('c', 100)) AS t(name, value)
			`);
			await queryEngine.exec(`
				CREATE TABLE shapes_diamonds AS SELECT cut, carat, price FROM read_csv('${diamonds}')
			`);
			bigSums = Array.from(
				await queryEngine.query(
					`SELECT island, species, CAST(${sum(BIG)} AS DOUBLE) AS total FROM shapes_penguins GROUP BY ALL ORDER BY ALL`
				)
			);
			isLoaded = true;
		} catch (error) {
			loadError = error.message;
		}
	});
</script>

{#if loadError}
	<div>Error: {loadError}</div>
{:else if !isLoaded}
	<div>Loading penguins...</div>
{:else}
	<div class="container">
		<h1>Band shapes</h1>

		<h3>1. Penguins by island and species</h3>
		<p>
			Stacked: Biscoe reaches 167. Not stacked: every bar starts at 0 and the axis fits the tallest
			species (123).
		</p>
		<label><input type="checkbox" bind:checked={stacked} /> stacked</label>
		<div class="panel">
			<ChartContainer xLabel="island" yLabel="penguins">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<BarMarkY
					table="shapes_penguins"
					x="island"
					y={count()}
					fill="species"
					stack={stacked ? undefined : false}
					opacity={stacked ? 1 : 0.5}
				/>
				<Legend color="species" />
			</ChartContainer>
		</div>

		<h3>2. One row a bar, not stacked</h3>
		<p>Three bars of 80, 90 and 100, starting at 0: a is four fifths the height of c.</p>
		<div class="panel">
			<ChartContainer xLabel="name" yLabel="value">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<BarMarkY table="shapes_values" x="name" y="value" stack={false} />
			</ChartContainer>
		</div>

		<h3>3. Flipper length by species</h3>
		<p>
			Overlaid: three curves of area 1, Gentoo apart at the right, Chinstrap (the fewest penguins)
			about as tall as the others. One total: Chinstrap is much lower. Stacked: the three add up to
			area 1.
		</p>
		{#each Object.keys(CURVES) as name (name)}
			<label><input type="radio" value={name} bind:group={curves} /> {name}</label>
		{/each}
		<div class="panel">
			<ChartContainer xLabel="flipper length (mm)" yLabel="density">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<AreaMarkY
					table="shapes_penguins"
					x={bin('flipper_length', { steps: 100 })}
					y={count()}
					fill="species"
					transforms={CURVES[curves]}
				/>
				<Legend color="species" />
			</ChartContainer>
		</div>

		<h3>4. Diamond prices by cut</h3>
		<p>
			Brush a narrow range of carat at the bottom and slide it to the right: boxes, whiskers and
			medians climb together, from hundreds of dollars to over ten thousand. Past 3 carats cuts run
			out: a cut with no diamonds left shows nothing, no line at 0. The median spans the whole box;
			the slider narrows it.
		</p>
		<label
			>median width <input type="range" min="0.1" max="1" step="0.1" bind:value={tickWidth} />
			{tickWidth}</label
		>
		<p>
			<button onclick={recording ? stop : record}>{recording ? 'Stop' : 'Record'}</button>
			<button disabled={!recorded} onclick={save}>Save log</button>
			{#if recording}recording: brush below, then Stop{/if}
		</p>
		<div class="panel tall">
			<ChartContainer xLabel="cut" yLabel="price ($)">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<RuleMarkX
					table="shapes_diamonds"
					x="cut"
					y1={min('price')}
					y2={max('price')}
					selection="carat"
				/>
				<BarMarkY
					table="shapes_diamonds"
					x="cut"
					y1={quantile('price', 0.25)}
					y2={quantile('price', 0.75)}
					domain={CUTS}
					selection="carat"
				/>
				<TickMarkY
					table="shapes_diamonds"
					x="cut"
					y={median('price')}
					width={tickWidth}
					stroke={MEDIAN}
					selection="carat"
				/>
			</ChartContainer>
		</div>
		<div class="panel short">
			<ChartContainer xLabel="carat" yLabel="diamonds">
				<Frame />
				<AxisLeft ticksNumber={3} />
				<AxisBottom />
				<RectYMark
					table="shapes_diamonds"
					x={bin('carat', { steps: 100 })}
					y={count()}
					selection="carat"
				/>
				<IntervalX selection="carat" />
			</ChartContainer>
		</div>

		<h3>5. The same from a spec</h3>
		<p>As chart 4, following the same brush, with a red reference line at $10,000.</p>
		<PlotFromSpec spec={boxSpec} />

		<h3>6. Penguins' mass by species</h3>
		<p>Lying down. The axis starts near 2,700 g, the lightest penguin, not at 0.</p>
		<div class="panel">
			<ChartContainer xLabel="body mass (g)" yLabel="species">
				<Frame />
				<AxisLeft />
				<AxisBottom />
				<RuleMarkY
					table="shapes_penguins"
					y="species"
					x1={min('body_mass')}
					x2={max('body_mass')}
				/>
				<BarMarkX
					table="shapes_penguins"
					y="species"
					x1={quantile('body_mass', 0.25)}
					x2={quantile('body_mass', 0.75)}
				/>
				<TickMarkX table="shapes_penguins" y="species" x={median('body_mass')} stroke={MEDIAN} />
			</ChartContainer>
		</div>

		<h3>7. Penguins by island, side by side by species</h3>
		<p>
			Every island has three places, in the legend's order: Dream has no Gentoo and leaves that
			place empty. Brush flipper lengths below: bars grow and shrink where they stand, and none
			moves sideways. Hovering a bar names its species too, hides while the bars move and comes back
			by itself. Clicking a bar selects what is chosen here, a legend entry its species. Untick:
			stacked.
		</p>
		<label><input type="checkbox" bind:checked={grouped} /> grouped</label>
		{#each ['island', 'species'] as field (field)}
			<label><input type="radio" value={field} bind:group={clickField} /> a click: {field}</label>
		{/each}
		<div class="panel">
			<ChartContainer xLabel="island" yLabel="penguins">
				<Frame /><AxisLeft /><AxisBottom />
				<BarMarkY
					table="shapes_penguins"
					x="island"
					y={count()}
					fill="species"
					group={grouped}
					selection="flipper"
				/>
				{#key clickField}<Toggle selection="flipper" field={clickField} />{/key}
				<Legend color="species" selection="flipper" />
			</ChartContainer>
		</div>
		<div class="panel short">
			<ChartContainer xLabel="flipper length (mm)" yLabel="penguins">
				<Frame /><AxisLeft ticksNumber={3} /><AxisBottom />
				<RectYMark
					table="shapes_penguins"
					x={bin('flipper_length', { steps: 60 })}
					y={count()}
					selection="flipper"
				/>
				<IntervalX selection="flipper" />
			</ChartContainer>
		</div>

		<p>
			Sums past 16.7 million, where the drawn number skips some. The tooltip of each bar, unbrushed,
			shows the digits of the list:
			{#each bigSums as { island, species, total } (island + species)}
				<br />{island}, {species}: {total.toLocaleString('en-US')}
			{/each}
		</p>
		<div class="panel">
			<ChartContainer xLabel="island" yLabel="sum">
				<Frame /><AxisLeft /><AxisBottom />
				<BarMarkY
					table="shapes_penguins"
					x="island"
					y={sum(BIG)}
					fill="species"
					group
					selection="flipper"
				/>
			</ChartContainer>
		</div>

		<h3>8. By sex, the species stacked within</h3>
		<p>
			Three bars an island, female, male and not known, each a stack of species from 0. The same
			brush. The legend names the species, so the axis names the sexes, in a row of their own, and
			its title says both.
		</p>
		<div class="panel">
			<ChartContainer yLabel="penguins">
				<Frame /><AxisLeft /><AxisBottom />
				<BarMarkY
					table="shapes_penguins"
					x="island"
					y={count()}
					fill="species"
					group="sex"
					selection="flipper"
				/>
				<Legend color="species" selection="flipper" />
			</ChartContainer>
		</div>

		<h3>9. Mass by species and sex</h3>
		<p>
			A box for each sex, its whiskers at its middle and its median across it, edge to edge. Under
			the brush they move as one. Hovering names the part under the pointer: the median within 4 px
			of it, the whisker above and below the box, and the box elsewhere.
		</p>
		<div class="panel">
			<ChartContainer xLabel="species" yLabel="body mass (g)">
				<Frame /><AxisLeft /><AxisBottom />
				<RuleMarkX
					table="shapes_penguins"
					x="species"
					y1={min('body_mass')}
					y2={max('body_mass')}
					stroke="sex"
					group
					selection="flipper"
				/>
				<BarMarkY
					table="shapes_penguins"
					x="species"
					y1={quantile('body_mass', 0.25)}
					y2={quantile('body_mass', 0.75)}
					fill="sex"
					group
					selection="flipper"
				/>
				<TickMarkY
					table="shapes_penguins"
					x="species"
					y={median('body_mass')}
					stroke={MEDIAN}
					group="sex"
					selection="flipper"
				/>
				<Toggle selection="flipper" field="sex" />
				<Legend color="sex" selection="flipper" />
			</ChartContainer>
		</div>

		<h3>10. The same from a spec</h3>
		<PlotFromSpec spec={groupedBoxSpec} />

		<h3>11. The groups' row, sorted and narrow</h3>
		<p>
			Chart 8 with its islands by count: brush flipper lengths below and they change places, and the
			labels of both rows move with their bars. Narrow the panel: the sexes are shortened, then
			their row goes as a whole, the islands' labels move up, and the title stays. With 1 row the
			title and the margin are as on any axis; with 2 the row is there though the bars are coloured
			by it.
		</p>
		<label>
			width <input type="range" min="160" max="860" bind:value={rowsWidth} />
			{rowsWidth} px
		</label>
		{#each [['auto', undefined], ['1', 1], ['2', 2]] as [name, value] (name)}
			<label><input type="radio" {value} bind:group={rows} /> rows {name}</label>
		{/each}
		<label><input type="checkbox" bind:checked={bySex} /> coloured by sex</label>
		<div class="panel" style:width="{rowsWidth}px">
			<ChartContainer yLabel="penguins">
				<Frame /><AxisLeft /><AxisBottom {rows} />
				<BarMarkY
					table="shapes_penguins"
					x="island"
					y={count()}
					fill={bySex ? 'sex' : 'species'}
					group="sex"
					sort={{ x: 'y', order: 'desc' }}
					selection="flipper"
				/>
				<Toggle selection="flipper" field="island" />
			</ChartContainer>
		</div>
		<div class="panel short">
			<ChartContainer xLabel="flipper length (mm)" yLabel="penguins">
				<Frame /><AxisLeft ticksNumber={3} /><AxisBottom />
				<RectYMark
					table="shapes_penguins"
					x={bin('flipper_length', { steps: 60 })}
					y={count()}
					selection="flipper"
				/>
				<IntervalX selection="flipper" />
			</ChartContainer>
		</div>

		<h3>12. The groups' names beside a left axis</h3>
		<p>
			Chart 11 lying down. Reload: the plot's border stands where it will stay before any bar is
			drawn. Brush below: names and islands move with their bars. Lower the panel: the names go as a
			whole, the islands move up to the axis, and neither the plot nor the title moves. Faceted, the
			names are there with 2 rows only.
		</p>
		<label>
			height <input type="range" min="110" max="400" bind:value={columnHeight} />
			{columnHeight} px
		</label>
		{#each [['auto', undefined], ['1', 1], ['2', 2]] as [name, value] (name)}
			<label><input type="radio" {value} bind:group={columnRows} /> rows {name}</label>
		{/each}
		{#each Object.keys(COLUMN_TITLES) as name (name)}
			<label><input type="radio" value={name} bind:group={columnTitle} /> title {name}</label>
		{/each}
		<label><input type="checkbox" bind:checked={columnFacets} /> faceted by species</label>
		{#key columnFacets}
			<div class="panel" style:height="{columnHeight}px">
				<ChartContainer
					xLabel="penguins"
					fx={columnFacets ? 'species' : null}
					columns={columnFacets ? 3 : null}
				>
					<Frame /><AxisLeft rows={columnRows} {...COLUMN_TITLES[columnTitle]} /><AxisBottom />
					<BarMarkX
						table="shapes_penguins"
						y="island"
						x={count()}
						fill="species"
						group="sex"
						sort={{ y: 'x', order: 'desc' }}
						selection="flipper"
					/>
					<Legend color="species" selection="flipper" />
				</ChartContainer>
			</div>
		{/key}
		<div class="panel short">
			<ChartContainer xLabel="flipper length (mm)" yLabel="penguins">
				<Frame /><AxisLeft ticksNumber={3} /><AxisBottom />
				<RectYMark
					table="shapes_penguins"
					x={bin('flipper_length', { steps: 60 })}
					y={count()}
					selection="flipper"
				/>
				<IntervalX selection="flipper" />
			</ChartContainer>
		</div>

		<h3>13. Dots spread over their band</h3>
		<p>
			Brush flipper lengths below, pan and zoom the mass axis: a dot that stays stands where it was.
			Hovering rings the dot under the pointer where it is drawn, and names it; a click on a dot
			selects its species. The second chart has categories on both axes: the dots fill each cell, on
			no diagonal. The third is 200 000 flights: zoom in on the delay and the dots keep their places
			as more of them show.
		</p>
		{#each [['off', false], ['0.2', 0.2], ['on (0.6)', true], ['1', 1]] as [name, value] (name)}
			<label><input type="radio" {value} bind:group={jitter} /> jitter {name}</label>
		{/each}
		<div class="panel tall">
			<ChartContainer xLabel="species" yLabel="body mass (g)">
				<Frame /><AxisLeft /><AxisBottom />
				<DotsMark
					table="shapes_penguins"
					x="species"
					y="body_mass"
					fill="species"
					{jitter}
					selection="flipper"
				/>
				<TickMarkY
					table="shapes_penguins"
					x="species"
					y={median('body_mass')}
					stroke={MEDIAN}
					selection="flipper"
				/>
				<Toggle selection="flipper" field="species" />
			</ChartContainer>
		</div>
		<div class="panel short">
			<ChartContainer xLabel="flipper length (mm)" yLabel="penguins">
				<Frame /><AxisLeft ticksNumber={3} /><AxisBottom />
				<RectYMark
					table="shapes_penguins"
					x={bin('flipper_length', { steps: 60 })}
					y={count()}
					selection="flipper"
				/>
				<IntervalX selection="flipper" />
			</ChartContainer>
		</div>
		<div class="panel tall">
			<ChartContainer xLabel="species" yLabel="island">
				<Frame /><AxisLeft titleOffset="auto" /><AxisBottom />
				<DotsMark
					table="shapes_penguins"
					x="species"
					y="island"
					fill="sex"
					{jitter}
					selection="flipper"
				/>
			</ChartContainer>
		</div>
		<div class="panel tall">
			<ChartContainer xLabel="time of day" yLabel="delay (min)">
				<Frame /><AxisLeft /><AxisBottom />
				<DotsMark table="shapes_flights" x="block" y="delay" r={1} opacity={0.3} {jitter} />
			</ChartContainer>
		</div>

		<h3>14. Jitter with no category axis</h3>
		<p>A warning over the chart, once, and the dots as they are without it.</p>
		<div class="panel">
			<ChartContainer xLabel="flipper length (mm)" yLabel="body mass (g)">
				<Frame /><AxisLeft /><AxisBottom />
				<DotsMark table="shapes_penguins" x="flipper_length" y="body_mass" jitter />
			</ChartContainer>
		</div>

		<h3>15. Dots in their group's part of the band</h3>
		<p>
			Each penguin over the box of its species and sex, those of unknown sex in the third place, and
			spread no wider than the box. Jitter off: a line down the middle of each box, on the whisker.
			Grouped by name, black dots stand where the coloured ones did; a click on a sex in the legend
			dims them and the medians with the boxes of the other. Brush flipper lengths below, pan and
			zoom the mass: a dot that stays stands where it was. Hovering a dot names it, and its sex, and
			beside one the median, the box or the whisker; a click selects the species.
		</p>
		{#each Object.keys(GROUPS) as name (name)}
			<label><input type="radio" value={name} bind:group={dotGroup} /> group {name}</label>
		{/each}
		<br />
		{#each [['off', false], ['0.2', 0.2], ['on (0.6)', true], ['1', 1]] as [name, value] (name)}
			<label><input type="radio" {value} bind:group={dotJitter} /> jitter {name}</label>
		{/each}
		<div class="panel tall">
			<ChartContainer xLabel="species" yLabel="body mass (g)">
				<Frame /><AxisLeft /><AxisBottom />
				<RuleMarkX
					table="shapes_penguins"
					x="species"
					y1={min('body_mass')}
					y2={max('body_mass')}
					stroke="sex"
					group
					selection="flipper"
				/>
				<BarMarkY
					table="shapes_penguins"
					x="species"
					y1={quantile('body_mass', 0.25)}
					y2={quantile('body_mass', 0.75)}
					fill="sex"
					group
					opacity={0.35}
					selection="flipper"
				/>
				<TickMarkY
					table="shapes_penguins"
					x="species"
					y={median('body_mass')}
					stroke={MEDIAN}
					group="sex"
					selection="flipper"
				/>
				<DotsMark
					table="shapes_penguins"
					x="species"
					y="body_mass"
					fill={GROUPS[dotGroup] === 'sex' ? MEDIAN : 'sex'}
					group={GROUPS[dotGroup]}
					jitter={dotJitter}
					selection="flipper"
				/>
				<Toggle selection="flipper" field="species" />
				<Legend color="sex" selection="flipper" />
			</ChartContainer>
		</div>
		<div class="panel short">
			<ChartContainer xLabel="flipper length (mm)" yLabel="penguins">
				<Frame /><AxisLeft ticksNumber={3} /><AxisBottom />
				<RectYMark
					table="shapes_penguins"
					x={bin('flipper_length', { steps: 60 })}
					y={count()}
					selection="flipper"
				/>
				<IntervalX selection="flipper" />
			</ChartContainer>
		</div>
		<p>
			Lying down, coloured by species and grouped by sex: the axis names the sexes in a column of
			their own.
		</p>
		<div class="panel tall">
			<ChartContainer xLabel="body mass (g)" yLabel="island">
				<Frame /><AxisLeft /><AxisBottom />
				<DotsMark
					table="shapes_penguins"
					x="body_mass"
					y="island"
					fill="species"
					group="sex"
					jitter={dotJitter}
					selection="flipper"
				/>
				<Legend color="species" selection="flipper" />
			</ChartContainer>
		</div>
		<p>
			Categories on both axes: the sexes side by side in each cell, spread over the cell's whole
			height.
		</p>
		<div class="panel tall">
			<ChartContainer xLabel="species" yLabel="island">
				<Frame /><AxisLeft titleOffset="auto" /><AxisBottom />
				<DotsMark
					table="shapes_penguins"
					x="species"
					y="island"
					fill="sex"
					group
					jitter={dotJitter}
					selection="flipper"
				/>
			</ChartContainer>
		</div>
		<p>
			200 000 flights, culled: three parts a band, by how far they flew. Zoom in on the delay: more
			of them show, and none changes places. Click a legend entry: the others leave no gap that
			closes.
		</p>
		<div class="panel tall">
			<ChartContainer xLabel="time of day" yLabel="delay (min)">
				<Frame /><AxisLeft /><AxisBottom />
				<DotsMark
					table="shapes_flights"
					x="block"
					y="delay"
					fill="haul"
					group
					r={1}
					opacity={0.3}
					jitter={dotJitter}
					selection="haul"
					selectionResponse="filter"
				/>
				<Legend color="haul" selection="haul" />
			</ChartContainer>
		</div>

		<h3>16. Groups that cannot be drawn</h3>
		<p>
			With no category axis: a warning, and dots as without it. By body mass, which has more than 20
			values: nothing is drawn, and the chart says why.
		</p>
		<div class="panel">
			<ChartContainer xLabel="flipper length (mm)" yLabel="body mass (g)">
				<Frame /><AxisLeft /><AxisBottom />
				<DotsMark table="shapes_penguins" x="flipper_length" y="body_mass" fill="sex" group />
			</ChartContainer>
		</div>
		<div class="panel">
			<ChartContainer xLabel="species" yLabel="flipper length (mm)">
				<Frame /><AxisLeft /><AxisBottom />
				<DotsMark table="shapes_penguins" x="species" y="flipper_length" group="body_mass" />
			</ChartContainer>
		</div>

		<h3>17. Violins</h3>
		<p>
			Each species' body mass as a density across its band, the widest filling it. Brush flipper
			lengths below: the curves follow, and their widths settle once the brush rests. Until then a
			narrow curve may reach into its neighbour's band. Zoom the mass axis: the bins change, and
			each curve goes over to its new shape in its own band, its outline with it. Not smoothed, the
			counts fall as the bins get finer, and the widths stay. Hovering a curve names its species,
			the nearest bin and how much of the curve lies below it (about 50% at the median); not
			smoothed, the count too, and zoomed in then the count alone. A click on it selects the
			species, one beside it clears.
		</p>
		{#each Object.keys(VIOLINS) as name (name)}
			<label><input type="radio" value={name} bind:group={violins} /> {name}</label>
		{/each}
		<label><input type="checkbox" bind:checked={outlined} /> outlined</label>
		<label><input type="checkbox" bind:checked={densityTip} /> tip asks for the density too</label>
		<div class="panel tall">
			<ChartContainer xLabel="species" yLabel="body mass (g)">
				<Frame /><AxisLeft /><AxisBottom />
				<AreaMarkX
					table="shapes_penguins"
					x="species"
					y={bin('body_mass', { steps: 60 })}
					fill="species"
					strokeWidth={outlined ? undefined : 0}
					tip={densityTip ? ['x', 'y', 'percentile', 'density'] : undefined}
					transforms={VIOLINS[violins]}
					selection="flipper"
				/>
				<Toggle selection="flipper" field="species" />
			</ChartContainer>
		</div>
		<div class="panel short">
			<ChartContainer xLabel="flipper length (mm)" yLabel="penguins">
				<Frame /><AxisLeft ticksNumber={3} /><AxisBottom />
				<RectYMark
					table="shapes_penguins"
					x={bin('flipper_length', { steps: 60 })}
					y={count()}
					selection="flipper"
				/>
				<IntervalX selection="flipper" />
			</ChartContainer>
		</div>
		<p>One half of each, on the right of the middle, over every penguin.</p>
		<div class="panel tall">
			<ChartContainer xLabel="species" yLabel="body mass (g)">
				<Frame /><AxisLeft /><AxisBottom />
				<DotsMark
					table="shapes_penguins"
					x="species"
					y="body_mass"
					fill="species"
					r={1.5}
					jitter={0.3}
					selection="flipper"
				/>
				<AreaMarkX
					table="shapes_penguins"
					x="species"
					y={bin('body_mass', { steps: 60 })}
					fill="species"
					side="right"
					strokeWidth={outlined ? undefined : 0}
					transforms={VIOLINS[violins]}
					selection="flipper"
				/>
			</ChartContainer>
		</div>
		<p>
			Lying down, a curve for each sex over the other in each island's band. A click on a sex in the
			legend dims the other's curves; no island has an outline with no curve in it.
		</p>
		<div class="panel tall">
			<ChartContainer xLabel="body mass (g)" yLabel="island">
				<Frame /><AxisLeft /><AxisBottom />
				<AreaMarkY
					table="shapes_penguins"
					x={bin('body_mass', { steps: 60 })}
					y="island"
					fill="sex"
					strokeWidth={outlined ? undefined : 0}
					transforms={VIOLINS[violins]}
					selection="flipper"
				/>
				<Legend color="sex" selection="flipper" />
			</ChartContainer>
		</div>
		<p>In a facet for each island: Dream has no Gentoo, Torgersen Adelie only.</p>
		<div class="panel tall">
			<ChartContainer xLabel="species" yLabel="body mass (g)" fx="island" columns={3}>
				<Frame /><AxisLeft /><AxisBottom />
				<AreaMarkX
					table="shapes_penguins"
					x="species"
					y={bin('body_mass', { steps: 60 })}
					fill="species"
					strokeWidth={outlined ? undefined : 0}
					transforms={VIOLINS[violins]}
					selection="flipper"
				/>
			</ChartContainer>
		</div>

		<h3>18. Violins from a spec</h3>
		<p>
			The first is chart 17's first, smoothed to area 1 each: the same under the brush and a zoom.
			The second is the left half of it. The third weighs each penguin by its flipper length, in mm:
			nearly the first's shape and as smooth, whatever unit the lengths are in. The fourth has the
			sexes back to back.
		</p>
		{#each VIOLIN_SPECS as spec, i (i)}
			<PlotFromSpec {spec} />
		{/each}

		<h3>19. Violins in groups</h3>
		<p>
			Body mass by species and sex, the rows with no sex left out. Side by side, each curve is as
			wide as its part of the band allows, its median in the same place; split, female and male
			share the band's middle, with no line down it. One width for all: the widest fills its part.
			Brush the flipper lengths below and zoom the mass axis: every curve keeps to its own part. A
			click in the legend dims the others. Where the colours are the species, the axis names the
			sexes in a second row. Hovering names the species and the sex of the curve under the pointer,
			and the median near its line; the curve beside a median is at about 50%.
		</p>
		{#each Object.keys(SHARED) as name (name)}
			<label><input type="radio" value={name} bind:group={shared} /> {name}</label>
		{/each}
		<div class="panel tall">
			<ChartContainer xLabel="species" yLabel="body mass (g)">
				<Frame /><AxisLeft /><AxisBottom />
				<AreaMarkX
					table="shapes_penguins"
					x="species"
					y={bin('body_mass', { steps: 60 })}
					nulls="drop"
					strokeWidth={outlined ? undefined : 0}
					transforms={VIOLINS[violins]}
					selection="flipper19"
					{...SHARED[shared]}
				/>
				{#if shared === 'side by side'}
					<TickMarkY
						table="shapes_penguins"
						x="species"
						y={median('body_mass')}
						group="sex"
						stroke={MEDIAN}
						nulls="drop"
						selection="flipper19"
					/>
				{/if}
				<Toggle selection="flipper19" field="sex" />
				{#key SHARED[shared].fill}
					<Legend color={SHARED[shared].fill} selection="flipper19" />
				{/key}
			</ChartContainer>
		</div>
		<div class="panel short">
			<ChartContainer xLabel="flipper length (mm)" yLabel="penguins">
				<Frame /><AxisLeft ticksNumber={3} /><AxisBottom />
				<RectYMark
					table="shapes_penguins"
					x={bin('flipper_length', { steps: 60 })}
					y={count()}
					selection="flipper19"
				/>
				<IntervalX selection="flipper19" />
			</ChartContainer>
		</div>
		<p>Split, lying down (the first sex above the middle), and in a facet for each island.</p>
		<div class="panel tall">
			<ChartContainer xLabel="body mass (g)" yLabel="species">
				<Frame /><AxisLeft /><AxisBottom />
				<AreaMarkY
					table="shapes_penguins"
					x={bin('body_mass', { steps: 60 })}
					y="species"
					fill="sex"
					side="split"
					nulls="drop"
					transforms={VIOLINS[violins]}
					selection="flipper19"
				/>
			</ChartContainer>
		</div>
		<div class="panel tall">
			<ChartContainer xLabel="species" yLabel="body mass (g)" fx="island" columns={3}>
				<Frame /><AxisLeft /><AxisBottom />
				<AreaMarkX
					table="shapes_penguins"
					x="species"
					y={bin('body_mass', { steps: 60 })}
					fill="sex"
					side="split"
					nulls="drop"
					transforms={VIOLINS[violins]}
					selection="flipper19"
				/>
			</ChartContainer>
		</div>

		<h3>20. Histogram-violins</h3>
		<p>
			Body mass by species, as bars. Brush the flipper lengths below: the bars follow, and their
			widths settle once the brush rests. Zoom the mass axis, slowly and fast: finer bins grow out
			of the bars they were, coarser ones gather, and no bar passes through another band or part of
			one on its way. Split, the halves meet with no gap.
		</p>
		{#each Object.keys(BARS) as name (name)}
			<label><input type="radio" value={name} bind:group={bars} /> {name}</label>
		{/each}
		<br />
		{#each ['count', 'density', 'rate'] as name (name)}
			<label><input type="radio" value={name} bind:group={barStat} /> {name}</label>
		{/each}
		<div class="panel tall">
			<ChartContainer xLabel="species" yLabel="body mass (g)">
				<Frame /><AxisLeft /><AxisBottom />
				<RectXMark
					table="shapes_penguins"
					x="species"
					y={bin('body_mass')}
					nulls="drop"
					stat={barStat}
					selection="flipper20"
					{...BARS[bars]}
				/>
				<Legend color={BARS[bars].fill} selection="flipper20" />
			</ChartContainer>
		</div>
		<div class="panel short">
			<ChartContainer xLabel="flipper length (mm)" yLabel="penguins">
				<Frame /><AxisLeft ticksNumber={3} /><AxisBottom />
				<RectYMark
					table="shapes_penguins"
					x={bin('flipper_length', { steps: 60 })}
					y={count()}
					selection="flipper20"
				/>
				<IntervalX selection="flipper20" />
			</ChartContainer>
		</div>
		<p>
			Under a curve of the same density, which the bars take their unit from: the curve runs along
			the bars' ends, brushed, zoomed and with Shift+scroll too, as both are measured on one width.
			Taken away, the bars are counts again and fill their bands by themselves. Hovering names the
			curve, which is drawn on top, and the bars without it.
		</p>
		<label><input type="checkbox" bind:checked={underCurve} /> the curve</label>
		<div class="panel tall">
			<ChartContainer xLabel="species" yLabel="body mass (g)">
				<Frame /><AxisLeft /><AxisBottom />
				<RectXMark
					table="shapes_penguins"
					x="species"
					y={bin('body_mass')}
					fill="species"
					opacity={0.35}
					selection="flipper20"
				/>
				{#if underCurve}
					<AreaMarkX
						table="shapes_penguins"
						x="species"
						y={bin('body_mass', { steps: 60 })}
						fill="species"
						fillOpacity={0.15}
						transforms={VIOLINS['area 1 each']}
						selection="flipper20"
					/>
				{/if}
			</ChartContainer>
		</div>
		<p>Lying down, side by side; split in a facet for each island; and split, from a spec.</p>
		<div class="panel tall">
			<ChartContainer xLabel="body mass (g)" yLabel="species">
				<Frame /><AxisLeft /><AxisBottom />
				<RectYMark
					table="shapes_penguins"
					x={bin('body_mass')}
					y="species"
					fill="sex"
					group
					nulls="drop"
					selection="flipper20"
				/>
			</ChartContainer>
		</div>
		<div class="panel tall">
			<ChartContainer xLabel="species" yLabel="body mass (g)" fx="island" columns={3}>
				<Frame /><AxisLeft /><AxisBottom />
				<RectXMark
					table="shapes_penguins"
					x="species"
					y={bin('body_mass')}
					fill="sex"
					side="split"
					nulls="drop"
					stat={barStat}
					selection="flipper20"
				/>
			</ChartContainer>
		</div>
		<PlotFromSpec spec={HISTOGRAM_VIOLIN_SPEC} />

		<h3>21. One field as fill and by</h3>
		<p>The two charts are the same, under the brush too.</p>
		{#each [undefined, 'species'] as by (by ?? 'none')}
			<div class="panel">
				<ChartContainer xLabel="body mass (g)" yLabel="penguins">
					<Frame /><AxisLeft /><AxisBottom />
					<AreaMarkY
						table="shapes_penguins"
						x={bin('body_mass', { steps: 40 })}
						y={count()}
						fill="species"
						{by}
						selection="flipper"
					/>
				</ChartContainer>
			</div>
		{/each}

		<h3>22. Violins that cannot be drawn as asked</h3>
		<p>
			Each chart says why: a stack, a side of the other axis, no bins, no category; split with a
			NULL sex, by three species, and with no group; and a group of another field than fill beside
			by.
		</p>
		{#each [{ x: 'species', y: bin('body_mass'), stack: true }, { x: 'species', y: bin('body_mass'), side: 'top' }, { x: 'species', y: 'body_mass' }, { x: 'flipper_length', y: 'body_mass', side: 'right' }, { x: 'species', y: bin('body_mass'), fill: 'sex', side: 'split' }, { x: 'island', y: bin('body_mass'), fill: 'species', side: 'split' }, { x: 'species', y: bin('body_mass'), side: 'split' }, { x: 'species', y: bin('body_mass'), by: 'island', group: 'sex' }] as props, i (i)}
			<div class="panel short">
				<ChartContainer xLabel="" yLabel="">
					<Frame />
					<AreaMarkX table="shapes_penguins" {...props} />
				</ChartContainer>
			</div>
		{/each}
		<p>And as bars: a stack, no bins, and side on no category.</p>
		{#each [{ x: 'species', y: bin('body_mass'), stack: true }, { x: 'species', y: 'body_mass' }, { x: count(), y: bin('body_mass'), side: 'right' }] as props, i (i)}
			<div class="panel short">
				<ChartContainer xLabel="" yLabel="">
					<Frame />
					<RectXMark table="shapes_penguins" {...props} />
				</ChartContainer>
			</div>
		{/each}

		<h3>23. The violin and box marks, and the README's recipes</h3>
		<p>
			The first four are the recipes as the README has them. Then the same violin written both ways,
			and the same box plot: each pair is one picture, and moves alike under the brush.
		</p>
		{#snippet axes()}<Frame /><AxisLeft /><AxisBottom />{/snippet}
		{#snippet recipe(marks)}
			<div class="panel">
				<ChartContainer xLabel="species" yLabel="body mass (g)">
					{@render axes()}
					{@render marks()}
				</ChartContainer>
			</div>
		{/snippet}
		{#snippet violin()}
			<ViolinMarkY
				table="shapes_penguins"
				x="species"
				y="body_mass"
				fill="species"
				selection="flipper23"
			/>
			<Toggle selection="flipper23" field="species" />
		{/snippet}
		{#snippet split()}
			<ViolinMarkY
				table="shapes_penguins"
				x="species"
				y="body_mass"
				fill="sex"
				side="split"
				nulls="drop"
				selection="flipper23"
			/>
			<Legend color="sex" selection="flipper23" />
		{/snippet}
		{#snippet half()}
			<DotsMark
				table="shapes_penguins"
				x="species"
				y="body_mass"
				fill="species"
				r={1.5}
				jitter={0.3}
				selection="flipper23"
			/>
			<ViolinMarkY
				table="shapes_penguins"
				x="species"
				y="body_mass"
				fill="species"
				side="right"
				selection="flipper23"
			/>
		{/snippet}
		{#snippet box()}
			<BoxMarkY
				table="shapes_penguins"
				x="species"
				y="body_mass"
				fill="sex"
				group
				selection="flipper23"
			/>
			<Legend color="sex" selection="flipper23" />
			<Toggle selection="flipper23" field="sex" />
		{/snippet}
		{#snippet area()}
			<AreaMarkX
				table="shapes_penguins"
				x="species"
				y={bin('body_mass')}
				fill="species"
				transforms={VIOLINS['area 1 each']}
				selection="flipper23"
			/>
		{/snippet}
		{#snippet histogram()}
			<RectXMark
				table="shapes_penguins"
				x="species"
				y={bin('body_mass')}
				fill="species"
				selection="flipper23"
			/>
		{/snippet}
		{#snippet parts()}
			<RuleMarkX
				table="shapes_penguins"
				x="species"
				y1={min('body_mass')}
				y2={max('body_mass')}
				stroke="sex"
				group
				selection="flipper23"
			/>
			<BarMarkY
				table="shapes_penguins"
				x="species"
				y1={quantile('body_mass', 0.25)}
				y2={quantile('body_mass', 0.75)}
				fill="sex"
				group
				selection="flipper23"
			/>
			<TickMarkY
				table="shapes_penguins"
				x="species"
				y={median('body_mass')}
				stroke={MEDIAN}
				group="sex"
				selection="flipper23"
			/>
		{/snippet}
		{#snippet percentiles()}
			<RuleMarkX
				table="shapes_penguins"
				x="species"
				y1={quantile('body_mass', 0.05)}
				y2={quantile('body_mass', 0.95)}
				selection="flipper23"
			/>
			<BarMarkY
				table="shapes_penguins"
				x="species"
				y1={quantile('body_mass', 0.25)}
				y2={quantile('body_mass', 0.75)}
				fill="species"
				selection="flipper23"
			/>
			<TickMarkY
				table="shapes_penguins"
				x="species"
				y={median('body_mass')}
				stroke="black"
				selection="flipper23"
			/>
		{/snippet}
		{#each [violin, split, half, box] as marks, i (i)}
			{@render recipe(marks)}
		{/each}
		<div class="panel short">
			<ChartContainer xLabel="flipper length (mm)" yLabel="penguins">
				<Frame /><AxisLeft ticksNumber={3} /><AxisBottom />
				<RectYMark
					table="shapes_penguins"
					x={bin('flipper_length', { steps: 60 })}
					y={count()}
					selection="flipper23"
				/>
				<IntervalX selection="flipper23" />
			</ChartContainer>
		</div>
		<p>The first violin as an area, then as a histogram; the box plot as its three marks.</p>
		{#each [area, histogram, parts] as marks, i (i)}
			{@render recipe(marks)}
		{/each}
		<p>Whiskers from the 5th percentile to the 95th. And both marks lying down.</p>
		{@render recipe(percentiles)}
		<div class="panel">
			<ChartContainer xLabel="body mass (g)" yLabel="species">
				{@render axes()}
				<ViolinMarkX
					table="shapes_penguins"
					x="body_mass"
					y="species"
					fill="sex"
					side="split"
					nulls="drop"
				/>
			</ChartContainer>
		</div>
		<div class="panel">
			<ChartContainer xLabel="body mass (g)" yLabel="species">
				{@render axes()}
				<BoxMarkX table="shapes_penguins" x="body_mass" y="species" fill="sex" group nulls="drop" />
			</ChartContainer>
		</div>
	</div>
{/if}

<style>
	.container {
		max-width: 900px;
		margin: 0 auto;
		padding: 16px;
	}
	.panel {
		height: 260px;
	}
	.panel.tall {
		height: 300px;
	}
	.panel.short {
		height: 160px;
	}
</style>
