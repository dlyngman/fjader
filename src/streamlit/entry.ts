/**
 * Streamlit custom component entry point.
 *
 * Receives spec + DataFrames via Streamlit's component args protocol.
 * DataFrames arrive as ArrowTable instances (native Arrow IPC serialization).
 */

import { Streamlit, type RenderData } from 'streamlit-component-lib';
import type { ArrowTable } from 'streamlit-component-lib';
import { renderFromData, showError, type FjaderHandle, type ManifestEntry } from '../widget/core';
import '$lib/theme.css';

const root = document.getElementById('root')!;
let handle: FjaderHandle | null = null;
let generation = 0;
/** The render before, settled: a run waits for it, or both would hold the tables a spec names. */
let previous: Promise<void> = Promise.resolve();

function onRender(event: Event): void {
	const gen = ++generation;
	const { args } = (event as CustomEvent<RenderData>).detail;

	// Destroy previous render
	if (handle) {
		handle.destroy();
		handle = null;
	}
	root.innerHTML = '';

	previous = previous
		.then(async () => {
			// Superseded while it waited.
			if (gen !== generation) return;
			const h = await renderFromData(
				root,
				args.spec as string,
				args.data_manifest as string,
				(entry: ManifestEntry) => {
					const arrowTable = args[entry.arg as string] as ArrowTable;
					// .serialize().data returns the Arrow IPC bytes for the data table
					return arrowTable.serialize().data;
				}
			);
			if (gen !== generation) {
				h.destroy();
				return;
			}
			handle = h;
		})
		.catch((err) => {
			if (gen !== generation) return;
			showError(root, err);
		});
}

/**
 * Register the Streamlit render listener and signal readiness.
 * Exported so an entry point can defer this until its DuckDB-WASM is configured.
 */
export function init(): void {
	Streamlit.events.addEventListener(Streamlit.RENDER_EVENT, onRender);
	Streamlit.setComponentReady();
}
