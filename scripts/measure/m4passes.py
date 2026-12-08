# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""GPU time of a raw line's passes on /test/m4-decimation, per phase and pass.

    uv run scripts/measure/m4passes.py 100k=~/Downloads/m4-session-auto-100000-split.json \\
        2m=~/Downloads/m4-session-auto-2000000-split.json 2m-whole=~/Downloads/m4-session-auto-2000000.json

Each argument is `label=path.json` (repeat a label for several runs of it), or a path, labelled by
its file name. From the probe's per-submit pass timings (timestamp queries, `submits.timings`):
per phase, each pass's median GPU time over the phase's submits, the M4 passes' total per submit,
the line's render pass, and the submits a second. With ?m4split=1 the M4 dispatches are passes of
their own (`m4:init`, `m4:bin`, `m4:minmax`, `m4:window`, `m4:window-scan`, `m4:plan`, `m4:scan`, `m4:emit`, `m4:pass-xy`, `m4:pass-sc`;
builds before the plan/scan rewrite have `m4:compact` after `m4:emit`, and no plan or scan);
without it they are one pass, `m4`. Several runs of a label: the median over the runs.

`m4 total` sums the M4 passes' own times, so split it leaves out the gaps between them; those
show in `submit span` (the submit's first pass's begin to its last pass's end, the render pass
included) and in the submits a second, against an unsplit run.

Chrome quantizes GPU timestamps to 100 µs, so a pass shorter than that reads 0.0 or 0.1 ms.

See docs/measuring.md.
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
import sys
from collections import defaultdict
from pathlib import Path

PHASES = ('pan', 'zoom', 'pan-y')
M4_ORDER = ('m4', 'm4:init', 'm4:bin', 'm4:minmax', 'm4:window', 'm4:window-scan', 'm4:plan', 'm4:scan', 'm4:emit', 'm4:compact', 'm4:pass-xy', 'm4:pass-sc')


def phase_span(log: dict, phase: str) -> tuple[float, float] | None:
    w = (log.get('windows') or {}).get(phase)
    if w is None:
        return None
    # { start, end }, or [start, end] as the page wrote it before #309.
    return (w[0], w[1]) if isinstance(w, list) else (w['start'], w['end'])


def analyse(log: dict) -> dict[str, dict[str, float]]:
    """Per phase: pass name -> median GPU ms; plus 'm4 total', 'render', 'submits/s'."""
    probe = log['probe']
    submits = probe['submits']
    names = probe.get('phases') or []
    out: dict[str, dict[str, float]] = {}
    for phase in PHASES:
        span = phase_span(log, phase)
        idx = [
            i
            for i, p in enumerate(submits['phase'])
            if (names[p] if isinstance(p, int) and p < len(names) else p) == phase
        ]
        by: dict[str, list[float]] = defaultdict(list)
        totals: list[float] = []
        spans: list[float] = []
        for i in idx:
            t = submits['timings'][i]
            if not t:
                continue
            m4 = 0.0
            has_m4 = False
            for label, kind, ms in zip(t['labels'], t['kinds'], t['each']):
                if label == 'm4' or label.startswith('m4:'):
                    by[label].append(ms)
                    m4 += ms
                    has_m4 = True
                elif kind == 'r':
                    by['render'].append(ms)
            # A submit with M4 passes counts though they all read 0.0 (100 µs
            # quantization); one with none (pan-y) does not.
            if has_m4:
                totals.append(m4)
                spans.append(t['spanMs'])
        row = {name: statistics.median(v) for name, v in by.items()}
        if totals:
            row['m4 total'] = statistics.median(totals)
            row['submit span'] = statistics.median(spans)
        if span:
            row['submits/s'] = len(idx) / ((span[1] - span[0]) / 1000)
        out[phase] = row
    return out


def label_of(path: Path) -> str:
    return re.sub(r' \(\d+\)$', '', path.stem)


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument('runs', nargs='+', help='label=path.json, or a path')
    args = parser.parse_args()

    runs: dict[str, list[dict]] = defaultdict(list)
    for arg in args.runs:
        label, sep, path = arg.partition('=')
        if not sep:
            label, path = label_of(Path(arg)), arg
        runs[label].append(analyse(json.loads(Path(path).expanduser().read_text())))

    labels = list(runs)
    print('Runs: ' + ', '.join(f'{label} ×{len(runs[label])}' for label in labels))
    for phase in PHASES:
        rows: list[str] = []
        seen = {name for label in labels for r in runs[label] for name in r.get(phase, {})}
        order = [n for n in M4_ORDER if n in seen] + [
            n for n in ('m4 total', 'render', 'submit span', 'submits/s') if n in seen
        ]
        if not order:
            continue
        print(f'\n### {phase}: GPU ms per submit, median (submits/s)\n')
        print('| pass | ' + ' | '.join(labels) + ' |')
        print('|---|' + '---|' * len(labels))
        for name in order:
            cells = []
            for label in labels:
                values = [r[phase][name] for r in runs[label] if name in r.get(phase, {})]
                if not values:
                    cells.append('–')
                    continue
                v = statistics.median(values)
                rng = f' ({min(values):.1f}–{max(values):.1f})' if len(values) > 1 else ''
                cells.append(f'{v:.1f}{rng}' if name == 'submits/s' else f'{v:.2f}{rng}')
            rows.append(f'| {name} | ' + ' | '.join(cells) + ' |')
        print('\n'.join(rows))
    return 0


if __name__ == '__main__':
    sys.exit(main())
