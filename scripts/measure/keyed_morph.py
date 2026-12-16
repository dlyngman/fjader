# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Dots drawn one an entity, and what a change of period costs: /test/keyed-morph's Run.

    uv run scripts/measure/keyed_morph.py ~/Downloads/keyed-morph.json

- **Steps**: what was done to the small table, whether the dots moved (submits with a `morph`
  pass), and what went wrong (a GPU error, the strip missing or there when it should not be).
  With labels (`?labels=1`): how often the entity clock started, and ms from the step to each
  mark's last landing (dots, labels), which are to be within a frame of each other.
- **Periods**, 500 000 entities: GPU ms p50 / p95 of the submits that morph, by pass: `entities`
  (the scatter and the gathers, once a change), `morph` (the resolves), `placement` (the culling),
  the chart's render pass, and the whole submit. Then, a change: ms from the click to the entity
  step and to the first and last morphing submit, and the chart's submits a second between.
- **Pan and zoom**, with `by` and without, on the same rows.
- **Arrivals** (`?agg=1&labels=1`): under the brush, the dots' and the labels' query of one
  change, by when each settled on the main thread: ms apart, and frames begun between them.

Chrome quantizes GPU timestamps to 100 us. See docs/measuring.md.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path


def q(values: list[float], p: float) -> float | None:
    s = sorted(values)
    return s[min(len(s) - 1, int(len(s) * p))] if s else None


def f(v: float | None, digits: int = 2) -> str:
    return '-' if v is None else f'{v:.{digits}f}'


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__)
        return 1
    for arg in argv:
        log = json.loads(Path(arg).expanduser().read_text())
        if log.get('page') != 'keyed-morph':
            print(f'{arg}: not a keyed-morph log', file=sys.stderr)
            return 1
        report(arg, log)
    return 0


def report(name: str, log: dict) -> None:
    print(f"== {name}\n   viewport={log['viewport']} error={log['error']}")
    print(f"   failures: {log['failures'] or 'none'}; GPU errors: {len(log['gpuErrors'])}")
    for e in dict.fromkeys(log['gpuErrors']):
        print(f'   GPU: {e}')
    probe = log['probe']
    if not probe or not probe['submits']:
        return
    names, subs, frames = probe['phases'], probe['submits'], probe['frames']
    by_phase: dict[str, list[int]] = {}
    for s, p in enumerate(subs['phase']):
        by_phase.setdefault(names[p], []).append(s)

    def passes(s: int) -> dict[str, float]:
        t = subs['timings'][s]
        return dict(zip(t['labels'], t['each'])) if t else {}

    print('\n-- steps')
    for step in log['steps']:
        moved = sum('morph' in passes(s) for s in by_phase.get(step['phase'], []))
        wrong = '; '.join(step['wrong'])
        clock = step.get('clock') or {}
        last: dict[str, float] = {}
        for l in clock.get('landings', []):
            kind = l['mark'].split(':')[0].removesuffix('-entities')
            last[kind] = max(last.get(kind, 0.0), l['at'])
        landed = '  '.join(f'{k} {v:.0f}' for k, v in sorted(last.items()))
        starts = f"starts {clock['starts']}  " if clock else ''
        print(
            f"   {step['name']:<32} {moved:>4} morphing submits  {starts}{landed + '  ' if landed else ''}"
            f"{'WRONG ' + wrong if wrong else 'ok'}"
        )

    brushes = [v for v in log['variants'] if f"{v['variant']}/brush" in by_phase]
    if brushes:
        print('\n-- a brush moving a year every 100 ms for 4 s, dots aggregated by country')
        print('   countries  entity steps/s  submits/s  max gap  submit p50/p95  entities p50/p95  work p50/p95')
    for v in brushes:
        clock = v.get('clock')
        if clock:
            last: dict[str, float] = {}
            for l in clock['landings']:
                kind = l['mark'].split(':')[0].removesuffix('-entities')
                last[kind] = max(last.get(kind, 0.0), l['at'])
            landed = '  '.join(f'{k} {t:.0f}' for k, t in sorted(last.items()))
            print(f"   {v['variant']:>9}  clock: starts {clock['starts']}, last landed (ms from the brush) {landed or 'none'}")
        here = [s for s in by_phase[f"{v['variant']}/brush"] if passes(s)]
        at = [subs['at'][s] for s in here]
        span = (at[-1] - at[0]) / 1000
        steps = [passes(s)['entities'] for s in here if passes(s).get('entities')]
        total = [subs['timings'][s]['sumMs'] for s in here]
        k = names.index(f"{v['variant']}/brush")
        work = [w for w, p in zip(frames['work'], frames['phase']) if p == k and w == w]
        print(
            f"   {v['variant']:>9}  {f(len(steps) / span, 1):>14}  {f(len(here) / span, 0):>9}  "
            f"{f(max((b - a for a, b in zip(at, at[1:])), default=None), 0):>7}  "
            f"{f(q(total, 0.5))}/{f(q(total, 0.95))}       {f(q(steps, 0.5))}/{f(q(steps, 0.95))}         "
            f"{f(q(work, 0.5))}/{f(q(work, 0.95))}"
        )
    arrivals(log, frames)
    for v in log['variants']:
        if v in brushes:
            continue
        variant, chart = v['variant'], v['chartId']
        print(f"\n-- {variant}: columns {v['columns']}, strip {v['strip'] or 'none'}")
        switches = [s for s in log['switches'] if s['variant'] == variant]
        ids = [s for sw in switches for s in by_phase.get(sw['phase'], [])]
        moving = [s for s in ids if 'morph' in passes(s)]
        pick = moving or ids
        print(f"   GPU ms a submit, {'morphing' if moving else 'all'} (n={len(pick)}):")
        for label in ('table-masks', 'entities', 'morph', 'placement', chart):
            vals = [passes(s)[label] for s in ids if label in passes(s)] if label in (
                'table-masks', 'entities') else [passes(s)[label] for s in pick if label in passes(s)]
            shown = 'render' if label == chart else label
            print(f'     {shown:<12} n={len(vals):<5} p50={f(q(vals, 0.5))} p95={f(q(vals, 0.95))} max={f(max(vals) if vals else None)}')
        total = [subs['timings'][s]['sumMs'] for s in pick if subs['timings'][s]]
        print(f'     {"submit":<12} n={len(total):<5} p50={f(q(total, 0.5))} p95={f(q(total, 0.95))} max={f(max(total) if total else None)}')
        if moving:
            # A scale type (log, linear) is listed as a period: the same dots, another axis.
            print('   period  entity step  first morph  last morph  submits/s  max gap  uploads  work p50/p95')
        for sw in switches if moving else []:
            here = by_phase.get(sw['phase'], [])
            step = [subs['at'][s] - sw['t'] for s in here if 'entities' in passes(s)]
            m = [subs['at'][s] for s in here if 'morph' in passes(s)]
            if not m:
                print(f"   {sw['period']:>6}  no morph")
                continue
            rate = (len(m) - 1) / ((m[-1] - m[0]) / 1000) if m[-1] > m[0] else None
            gap = max((b - a for a, b in zip(m, m[1:])), default=None)
            at = names.index(sw['phase'])
            # Thousands of buffer writes: a column was read again, batch by batch.
            uploads = sum(n for n, p in zip(frames['created']['writeBuffers'], frames['phase']) if p == at)
            work = [w for t, w in zip(frames['ts'], frames['work']) if m[0] <= t <= m[-1] and w == w]
            print(
                f"   {sw['period']:>6}  {f(step[0] if step else None, 0):>11}  {m[0] - sw['t']:>11.0f}  "
                f"{m[-1] - sw['t']:>10.0f}  {f(rate, 0):>9}  {f(gap, 0):>7}  {uploads:>7}  {f(q(work, 0.5))}/{f(q(work, 0.95))}"
            )
        for gesture in ('pan', 'zoom'):
            here = [s for s in by_phase.get(f'{variant}/{gesture}', []) if passes(s)]
            if not here:
                continue
            when = [subs['at'][s] for s in here]
            rate = (len(when) - 1) / ((when[-1] - when[0]) / 1000) if when[-1] > when[0] else None
            cols = {
                'placement': [passes(s)['placement'] for s in here if 'placement' in passes(s)],
                'render': [passes(s)[chart] for s in here if chart in passes(s)],
                'submit': [subs['timings'][s]['sumMs'] for s in here],
            }
            print(f'   {gesture:<5} submits/s {f(rate, 0):>4}  ' + '  '.join(
                f'{k} {f(q(c, 0.5))}/{f(q(c, 0.95))}' for k, c in cols.items()))
    print()


def arrivals(log: dict, frames: dict) -> None:
    """The dots' and the labels' query of one brush change: how far apart they settle."""
    got = log.get('arrivals') or []
    if not got:
        return
    ts = sorted(frames['ts'])
    print('\n-- arrivals under the brush: the labels\' query against the dots\', one change')
    print('   countries  pairs  dots ms p50/p95  labels ms p50/p95  apart p50/p95/max  same frame')
    for variant in dict.fromkeys(a['variant'] for a in got):
        here = [a for a in got if a['variant'] == variant]
        dots = sorted((a for a in here if a['caller'].startswith('dot')), key=lambda a: a['start'])
        labels = sorted((a for a in here if a['caller'].startswith('text')), key=lambda a: a['start'])
        pairs = []
        for d in dots:
            near = min(labels, key=lambda l: abs(l['start'] - d['start']), default=None)
            if near is not None and abs(near['start'] - d['start']) < 20:
                pairs.append((d, near))
        if not pairs:
            print(f'   {variant:>9}  no labels')
            continue
        apart = [abs(l['end'] - d['end']) for d, l in pairs]
        between = [
            sum(1 for t in ts if min(d['end'], l['end']) < t <= max(d['end'], l['end'])) for d, l in pairs
        ]
        same = sum(1 for n in between if n == 0) / len(pairs)
        dms = [d['end'] - d['start'] for d, _ in pairs]
        lms = [l['end'] - l['start'] for _, l in pairs]
        print(
            f'   {variant:>9}  {len(pairs):>5}  {f(q(dms, 0.5), 1)}/{f(q(dms, 0.95), 1):<9} '
            f'{f(q(lms, 0.5), 1)}/{f(q(lms, 0.95), 1):<11} {f(q(apart, 0.5), 1)}/{f(q(apart, 0.95), 1)}/{f(max(apart), 1):<8} '
            f'{same:.0%}'
        )


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
