/**
 * The capture net, for a test page: what each of its cases comes to rest at,
 * as pixels, saved as JSON for `scripts/measure/captures.py` to compare two
 * builds with. A net under changes that should not change what is drawn.
 *
 * A page gives its cases as elements (each a `.case` with an `h3`), drives its
 * own sequence of states, and calls `captureCases` in each. The coordinator
 * must read back: `gpuCoordinator.readbackEnabled = true` before any chart
 * mounts (a canvas reads it when it configures its context).
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hashPixels(pixels) {
	const words = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >> 2);
	let hash = words.length;
	for (let i = 0; i < words.length; i++) hash = (Math.imul(hash, 31) + words[i]) | 0;
	return hash >>> 0;
}

/** Gzipped, as base64: the pixels exactly, where a PNG through a 2D canvas would premultiply. */
async function packed(bytes) {
	const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
	const zipped = new Uint8Array(await new Response(stream).arrayBuffer());
	let text = '';
	for (let i = 0; i < zipped.length; i += 0x8000) {
		text += String.fromCharCode.apply(null, zipped.subarray(i, i + 0x8000));
	}
	return btoa(text);
}

/**
 * One case's canvases, once two readbacks in a row are the same pixels: a
 * case scrolled into view may still be querying or travelling. `settled`
 * false means ten tries never agreed.
 */
async function captureCase(gpuCoordinator, el) {
	// A chart off screen neither queries nor draws.
	el.scrollIntoView({ block: 'center' });
	await sleep(700);
	let last = null;
	let settled = false;
	for (let attempt = 0; attempt < 10 && !settled; attempt++) {
		const map = await gpuCoordinator.captureCharts();
		const shots = [...el.querySelectorAll('canvas')].map((c) => map.get(c) ?? null);
		const hashes = shots.map((shot) => (shot ? hashPixels(shot.pixels) : null));
		settled =
			last !== null &&
			hashes.length === last.hashes.length &&
			hashes.every((h, i) => h !== null && h === last.hashes[i]);
		last = { shots, hashes };
		if (!settled) await sleep(400);
	}
	return last.shots.map((shot, index) => ({ shot, index, hash: last.hashes[index], settled }));
}

/** Every case in `els`, as `state`: a record a canvas pushed onto `out`. */
export async function captureCases(gpuCoordinator, state, els, out) {
	for (const el of els) {
		const title = el.querySelector('h3')?.textContent ?? '';
		for (const { shot, index, hash, settled } of await captureCase(gpuCoordinator, el)) {
			out.push({
				state,
				case: title,
				index,
				settled,
				hash,
				drew: shot?.drew ?? false,
				width: shot?.width ?? 0,
				height: shot?.height ?? 0,
				pixels: shot ? await packed(shot.pixels) : null
			});
		}
	}
}

/**
 * Every continuous scale in use, as `state`: its domain as drawn, its target
 * and its extent, at full precision. Pixels show that a domain moved; this
 * says by how much (a resting domain a hair off a round end shifts text by a
 * subpixel and drops a tick).
 */
export function scaleDomains(scaleRegistry, state) {
	const rows = [];
	for (const [scale, charts] of scaleRegistry.scaleUsage) {
		if (scale.scaleType === 'band' || !scale.domain?.current || !('effectiveExtent' in scale)) {
			continue;
		}
		rows.push({
			state,
			name: scale.name,
			type: scale.scaleType,
			charts: charts.size,
			current: Array.from(scale.domain.current),
			target: Array.from(scale.domain.target),
			extent: scale.effectiveExtent
		});
	}
	return rows;
}

/** Download `captures` as `filename`, with what a comparison needs to know of the run. */
export function saveCaptures(page, filename, captures, extra = {}) {
	const blob = new Blob(
		[
			JSON.stringify({
				page,
				format: navigator.gpu.getPreferredCanvasFormat(),
				viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
				userAgent: navigator.userAgent,
				// What a page adds beside the pixels: read by nothing but a person.
				...extra,
				captures
			})
		],
		{ type: 'application/json' }
	);
	const a = document.createElement('a');
	a.href = URL.createObjectURL(blob);
	a.download = filename;
	a.click();
	URL.revokeObjectURL(a.href);
	return filename;
}
