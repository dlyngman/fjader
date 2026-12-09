# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""What a column switch costs on a resident scatter: /test/column-morph's Time switches.

    uv run scripts/measure/column_morph.py ~/Downloads/switch-timing-column-morph.json
    uv run scripts/measure/column_morph.py culled=a.json every-row=b.json

Each argument is `label=path.json`, or a path, labelled by its file name. Per tier (500k, 1M, 2M
rows), from the frame probe's per-submit pass timings (timestamp queries):

- **Morph frames vs the rest.** A submit with a `morph` pass is a frame the dots move in; every
  other submit of the switch phases is settling or at rest (the axis fade, the entrance's tail).
  A whole-phase median would be mostly the latter: ~300 ms of a 1.5 s phase move. For each:
  the `morph` pass, the `placement` pass (the culling, re-run each frame the dots move), the
  chart's render pass, and every pass of the submit summed.
- **Per switch:** when the switched columns were first on the GPU (the page polls each frame),
  when the first and last morph passes ran (the dots are held at their old pixels until the new
  column is there, then travel), and how many submits morphed.
- **Pan and zoom** (`<tier>/pan`, `<tier>/zoom`, after the switches): GPU time of the placement
  pass, the chart's render pass and the submit, p50 / p95; the chart's submits a second;
  main-thread work; `writeBuffer` calls a frame (median, and the phase's total).
- **Inside each morph** (first morph submit to last): the chart's submits a second and the
  largest gap between two (the largest is mostly the wait for the new column, in which nothing
  moves and nothing is drawn), main-thread work p50 / p95, and the submits' GPU time p50 (done
  minus submitted: queueing included). The browser's frames keep their cadence when the GPU
  falls behind, so a frame interval does not show it: a chart drawing every other frame does.

`traced: true` in a log means the destroyed-buffer trace was on when the page loaded. The
session takes it off before timing, but say so beside the numbers. Chrome quantizes GPU
timestamps to 100 us, so a pass shorter than that reads 0.0 or 0.1 ms.

See docs/measuring.md.
"""

from __future__ import annotations

import json
import statistics
import sys
from pathlib import Path


def q(values: list[float], p: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    return s[min(len(s) - 1, int(len(s) * p))]


def fmt(v: float | None, digits: int = 2) -> str:
    return '-' if v is None else f'{v:.{digits}f}'


def analyse(label: str, log: dict) -> None:
    probe = log['probe']
    names: list[str] = probe['phases']
    frames = probe['frames']
    submits = probe['submits']
    if submits is None:
        print(f'{label}: no submits timed (no device)')
        return
    timings = submits['timings']

    ts = frames['ts']
    dts = [ts[i] - ts[i - 1] for i in range(1, len(ts))]
    cadence = statistics.median(dts) if dts else float('nan')

    print(f'== {label}')
    print(
        f"   traced={log.get('traced')} culled={log.get('culled')} cullFrom={log.get('cullFrom')} "
        f"cullK={log.get('cullK')} cullCell={log.get('cullCell')} ladder={log.get('cullLadder')} "
        f"canSliceDraws={log.get('canSliceDraws')} "
        f"viewport={log['viewport']} cadence={cadence:.2f} ms"
    )
    if log.get('traced'):
        print('   NOTE: the trace was on at load (taken off before timing).')

    switches_by_tier: dict[str, list[dict]] = {}
    for sw in log['switches']:
        switches_by_tier.setdefault(sw['tier'], []).append(sw)

    for tier in log['tiers']:
        name = tier['tier']
        chart = tier['chartId']
        print(
            f"\n-- {name} ({tier['rows']:,} rows): table {tier['madeMs']:.0f} ms, "
            f"first draw {tier['firstDrawMs']:.0f} ms"
        )
        phases = {f'{name}/{i}' for i in range(len(switches_by_tier.get(name, [])))}
        moving = {'morph': [], 'placement': [], 'render': [], 'submit': []}
        rest = {'placement': [], 'render': [], 'submit': []}
        for s, p in enumerate(submits['phase']):
            if names[p] not in phases:
                continue
            t = timings[s]
            if not t:
                continue
            by = dict(zip(t['labels'], t['each']))
            into = moving if 'morph' in by else rest
            if 'morph' in by:
                moving['morph'].append(by['morph'])
            if 'placement' in by:
                into['placement'].append(by['placement'])
            if chart in by:
                into['render'].append(by[chart])
            into['submit'].append(t['sumMs'])

        def row(title: str, vals: list[float]) -> str:
            return (
                f'   {title:<22} n={len(vals):<4} p50={fmt(q(vals, 0.5))} '
                f'p95={fmt(q(vals, 0.95))} max={fmt(max(vals) if vals else None)}'
            )

        print('   GPU ms, submits that morph:')
        for k in ('morph', 'placement', 'render', 'submit'):
            print(row(k, moving[k]))
        print('   GPU ms, other submits of the switches:')
        for k in ('placement', 'render', 'submit'):
            print(row(k, rest[k]))

        print('   switch                  on GPU  morph from  to      morphs  submits/s  max gap  work p50/p95  done p50')
        for sw in switches_by_tier.get(name, []):
            at = names.index(sw['phase']) if sw['phase'] in names else -1
            idx = [
                s
                for s, p in enumerate(submits['phase'])
                if p == at and timings[s] and 'morph' in timings[s]['labels']
            ]
            morph_at = [submits['at'][s] for s in idx]
            change = ', '.join(f'{a}>{c}' for a, c in sw['change'].items())
            if morph_at:
                first, last = morph_at[0], morph_at[-1]
                inside = [
                    i for i in range(1, len(ts)) if first <= ts[i] <= last + cadence
                ]
                work = [frames['work'][i] for i in inside if frames['work'][i] == frames['work'][i]]
                gaps = [morph_at[i] - morph_at[i - 1] for i in range(1, len(morph_at))]
                rate = (len(morph_at) - 1) / ((last - first) / 1000) if last > first else None
                done = [
                    submits['done'][s] - submits['at'][s]
                    for s in idx
                    if submits['done'][s] == submits['done'][s]
                ]
                print(
                    f"   {change:<22} {fmt(sw['onGpuMs'], 0):>6}  {first - sw['t']:>8.0f}  "
                    f"{last - sw['t']:>6.0f}  {len(morph_at):>6}  {fmt(rate, 0):>9}  "
                    f"{fmt(max(gaps) if gaps else None, 0):>7}  "
                    f'{fmt(q(work, 0.5))}/{fmt(q(work, 0.95))}    {fmt(q(done, 0.5), 1):>6}'
                )
            else:
                print(f"   {change:<22} {fmt(sw['onGpuMs'], 0):>6}  no morph pass (snapped)")
        gestures(name, chart, names, frames, submits, cadence)
        for gesture in ('pan', 'zoom'):
            stats = (log.get('panImage') or {}).get(f'{name}/{gesture}')
            if stats:
                shown = ', '.join(f'{k} {v}' for k, v in sorted(stats.items()) if v)
                print(f'   pan image, {gesture}: {shown}')
    print()


def gestures(tier: str, chart: str, names: list[str], frames: dict, submits: dict, cadence: float) -> None:
    """The tier's pan and zoom phases: GPU time a submit, its rate, uploads a frame."""
    timings = submits['timings']
    created = frames.get('created') or {}
    uploads = created.get('writeBuffers')
    rows = []
    for gesture in ('pan', 'zoom'):
        phase = f'{tier}/{gesture}'
        if phase not in names:
            continue
        at = names.index(phase)
        idx = [s for s, p in enumerate(submits['phase']) if p == at and timings[s]]
        if not idx:
            continue
        by = [dict(zip(timings[s]['labels'], timings[s]['each'])) for s in idx]
        place = [b['placement'] for b in by if 'placement' in b]
        render = [b[chart] for b in by if chart in b]
        total = [timings[s]['sumMs'] for s in idx]
        when = [submits['at'][s] for s in idx]
        rate = (len(when) - 1) / ((when[-1] - when[0]) / 1000) if when[-1] > when[0] else None
        in_phase = [i for i, p in enumerate(frames['phase']) if p == at]
        work = [frames['work'][i] for i in in_phase if frames['work'][i] == frames['work'][i]]
        up = [uploads[i] for i in in_phase] if uploads else []
        rows.append(
            f'   {gesture:<5} {len(idx):>5}  {fmt(rate, 0):>9}  '
            f'{fmt(q(place, 0.5))}/{fmt(q(place, 0.95))}  '
            f'{fmt(q(render, 0.5))}/{fmt(q(render, 0.95))}  '
            f'{fmt(q(total, 0.5))}/{fmt(q(total, 0.95))}  '
            f'{fmt(q(work, 0.5))}/{fmt(q(work, 0.95))}  '
            f"{fmt(q(up, 0.5), 0) if up else '-':>6} {sum(up) if up else '-':>6}"
        )
    if rows:
        print(
            '   gesture submits submits/s  placement p50/95  render p50/95  submit p50/95  '
            'work p50/95  writeBuffers median/total'
        )
        for r in rows:
            print(r)


def hand(label: str, log: dict) -> None:
    """A hand recording: every long frame (an interval over 1.5x the cadence), with its submit's passes and what the pan image decided."""
    probe = log['probe']
    frames = probe['frames']
    submits = probe['submits']
    ts = frames['ts']
    dts = [ts[i] - ts[i - 1] for i in range(1, len(ts))]
    cadence = statistics.median(dts) if dts else float('nan')
    print(f'== {label} (by hand)')
    print(f"   rows={log.get('rows')} color={log.get('color')} canSliceDraws={log.get('canSliceDraws')} cadence={cadence:.2f} ms")
    totals: dict[str, int] = {}
    for d in log.get('decisions', []):
        for m in d['moved']:
            k, _, n = m.rpartition(' ')
            totals[k] = totals.get(k, 0) + int(n)
    print('   decisions: ' + ', '.join(f'{k} {v}' for k, v in sorted(totals.items())))
    at = submits['at'] if submits else []
    timings = submits['timings'] if submits else []
    decisions = log.get('decisions', [])
    long = [i for i in range(1, len(ts)) if ts[i] - ts[i - 1] > 1.5 * cadence]
    print(f'   frames {len(ts)}, long {len(long)} (over {1.5 * cadence:.1f} ms)')
    t0 = ts[0] if ts else 0
    for i in long:
        a, b = ts[i - 1], ts[i]
        subs = [s for s in range(len(at)) if a - 2 <= at[s] <= b + 2]
        parts = []
        for s in subs:
            t = timings[s]
            if not t:
                continue
            done = submits['done'][s] - at[s]
            parts.append(
                f"span {t['spanMs']:.1f} done {done:.0f} ["
                + ', '.join(f"{l[-10:]}:{e:.1f}" for l, e in zip(t['labels'], t['each']))
                + ']'
            )
        dec = [', '.join(d['moved']) for d in decisions if a - 2 <= d['t'] <= b + 2]
        print(f"   {a - t0:7.0f} ms  gap {b - a:5.1f}  work {frames['work'][i]:4.1f}  {' | '.join(parts) or 'no submit'}  {'; '.join(dec)}")
    print()


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__)
        return 1
    for arg in argv:
        label, _, path = arg.rpartition('=')
        p = Path(path).expanduser()
        log = json.loads(p.read_text())
        if log.get('run') == 'hand':
            hand(label or p.name, log)
            continue
        if log.get('run') != 'switch-timing':
            print(f'{p}: not a Time switches or hand log', file=sys.stderr)
            return 1
        analyse(label or p.name, log)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
