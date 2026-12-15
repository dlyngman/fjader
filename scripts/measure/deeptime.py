# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Tabulate /test/deep-time sessions: what a deep view costs and how origin moves land.

    uv run scripts/measure/deeptime.py ~/Downloads/deeptime-200k*.json
    uv run scripts/measure/deeptime.py main=a.json main=b.json main=c.json branch=d.json ...
    uv run scripts/measure/deeptime.py --runs ~/Downloads/deeptime-200k*.json   # each run on its own

Runs are grouped by a label you give (`label=file`, as the other scripts here), else by the log's
`variant` (rows, `-dots`). A group's frames are medians over its runs (frame times want three);
counts and windows come from its first run (they need one). Tables, per phase of the session:

- frames: frames, dropped (% of the display's), main-thread work (p50, p95, total), GPU time per
  submit (p50, p95), from the frame probe's summary (/test/dashboard-30/frame-probe.ts);
- GPU by pass: each timed pass's GPU time per phase (per chart, and the compute passes), summed
  and at most in one submit. Passes of one submit overlap on Apple GPUs: not additive
  (docs/measuring.md);
- statements: how many, by mark (its caller id's prefix: `dot`, `line`, `rect`, …), with their
  work (settled minus sent, wall time on the main thread);
- origins: the time scales' query-origin and GPU-origin moves;
- landings: commits applied at a new origin (the transition log's `origin` part), by mark, and
  how many forced a travelling morph to land.

And per query-origin move, its coarse window: from the move to each mark's landing at the new
origin on that scale's charts, before the scale's next move. A mark that never landed in that
span drew at the old origin until then (`open`).

See docs/measuring.md.
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
from collections import defaultdict
from pathlib import Path

PHASES = ['idle', 'brush', 'sweep', 'zoom', 'jump', 'clear', 'idle-end']


def load(path: Path) -> dict:
    with path.open() as f:
        return json.load(f)


def phase_of(t: float, windows: dict) -> str | None:
    for name, w in windows.items():
        if w['start'] <= t < w['end']:
            return name
    return None


def mark_kind(caller: str | None) -> str:
    """A mark id is its prefix and 8 characters (`dot-a1b2c3d4`); a renderer id its type and a uuid."""
    if not caller:
        return '(none)'
    m = re.match(r'^([a-zA-Z]+)', caller)
    return m.group(1) if m else caller


def stmt_mark(log: dict, caller: str | None) -> str:
    """A statement's mark: its caller, by the page's fixed mark ids where the log has them
    (`marks`; a level-of-detail statement's caller is `lod-<mark>`), else the caller's kind."""
    marks = log.get('marks')
    if not marks or not caller:
        return mark_kind(caller)
    base = caller[4:] if caller.startswith('lod-') else caller
    if base in marks:
        return f'{base} (lod)' if base != caller else base
    return mark_kind(caller)


def rec_mark(log: dict, record: dict) -> str:
    """A renderer's record's mark: its `mark` where the renderer was told it, else its kind."""
    return record.get('mark') or mark_kind(record.get('label'))


def frames(log: dict) -> dict[str, dict]:
    rows = {r['phase']: dict(r) for r in (log.get('summary') or {}).get('phases', [])}
    probe = log.get('probe') or {}
    names = probe.get('phases') or []
    fr = probe.get('frames') or {}
    work = fr.get('work') or []
    ph = fr.get('phase') or []
    totals: dict[str, float] = defaultdict(float)
    for i in range(1, min(len(work), len(ph))):
        w = work[i]
        if w is None or w != w:
            continue
        totals[names[ph[i]] if ph[i] < len(names) else str(ph[i])] += w
    for name, row in rows.items():
        row['workTotal'] = totals.get(name)
    return rows


def statements(log: dict) -> dict[str, dict[str, list[float]]]:
    """Per phase, per mark: each statement's work (ms)."""
    out: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
    for s in log.get('statements', []):
        p = phase_of(s.get('start', -1), log['windows'])
        if p is None:
            continue
        out[p][stmt_mark(log, s.get('caller'))].append(s['end'] - s['start'])
    return out


def origin_moves(log: dict) -> dict[str, dict[str, int]]:
    out: dict[str, dict[str, int]] = defaultdict(lambda: {'query': 0, 'gpu': 0})
    for m in log.get('originMoves', []):
        if m['query'] != m['queryFrom']:
            out[m['phase']]['query'] += 1
        if m['gpu'] != m['gpuFrom']:
            out[m['phase']]['gpu'] += 1
    return out


def landings(log: dict) -> dict[str, dict[str, list[int]]]:
    """Per phase, per mark: [landings, forced]."""
    out: dict[str, dict[str, list[int]]] = defaultdict(lambda: defaultdict(lambda: [0, 0]))
    for r in log.get('landings', []):
        k = out[r['phase']][rec_mark(log, r)]
        k[0] += 1
        if 'forced' in (r.get('detail') or ''):
            k[1] += 1
    return out


def coarse_windows(log: dict) -> list[dict]:
    session = next((e for e in log.get('events', []) if e['kind'] == 'session'), None)
    charts_of = {s['name']: set(s['charts']) for s in (session or {}).get('scales', [])}
    moves = [m for m in log.get('originMoves', []) if m['query'] != m['queryFrom']]
    end = max((w['end'] for w in log['windows'].values()), default=float('inf'))
    out = []
    for i, m in enumerate(moves):
        nxt = next((n['t'] for n in moves[i + 1 :] if n['scale'] == m['scale']), end)
        charts = charts_of.get(m['scale'], set())
        first: dict[str, float] = {}
        for r in log.get('landings', []):
            if not (m['t'] - 50 <= r['t'] < nxt) or not charts.intersection(r['charts']):
                continue
            first.setdefault(rec_mark(log, r), r['t'] - m['t'])
        waits = sorted(first.values())
        out.append(
            {
                'phase': m['phase'],
                'scale': m['scale'],
                'charts': ','.join(sorted(charts)),
                'move': f"{m['queryFrom']:g}→{m['query']:g}",
                'width_s': m['width'],
                'landed': len(waits),
                'marks': ' '.join(sorted(first)),
                'first_ms': waits[0] if waits else None,
                'last_ms': waits[-1] if waits else None,
                'span_ms': nxt - m['t'],
            }
        )
    return out


def never_landed(log: dict) -> list[list]:
    """Each of the page's marks (`marks`) on a chart whose scale's query origin moved, with how
    many times it moved and how many times the mark landed at a new origin: 0 landings means
    the mark kept drawing from where it was counted before (origin 0: f32 from t0)."""
    marks = log.get('marks') or {}
    session = next((e for e in log.get('events', []) if e['kind'] == 'session'), {})
    scale_of = {c: s['name'] for s in session.get('scales', []) for c in s['charts']}
    moves: dict[str, int] = defaultdict(int)
    for m in log.get('originMoves', []):
        if m['query'] != m['queryFrom']:
            moves[m['scale']] += 1
    landed: dict[str, int] = defaultdict(int)
    for r in log.get('landings', []):
        landed[rec_mark(log, r)] += 1
    # Only the marks this run mounted (?only=dots leaves some out): those that sent a statement.
    mounted = {stmt_mark(log, s.get('caller')).removesuffix(' (lod)') for s in log.get('statements', [])}
    rows = []
    for mark, chart in marks.items():
        if mark not in mounted:
            continue
        n = moves.get(scale_of.get(chart, ''), 0)
        if n:
            rows.append([mark, chart, n, landed.get(mark, 0)])
    return rows


def fmt(v, digits=2) -> str:
    if v is None:
        return ''
    if isinstance(v, float):
        return f'{v:.{digits}f}'
    return str(v)


def med(values: list) -> float | None:
    vals = [v for v in values if v is not None]
    return statistics.median(vals) if vals else None


def pass_label(log: dict, label: str) -> str:
    """A timed pass by what it drew: its chart's name (a render pass's label is its chart's id)."""
    names = log.get('chartIds') or {}
    chart, sep, layer = label.partition(':')
    name = names.get(chart, chart)
    return f'{name}:{layer}' if sep else name


def gpu_by_pass(log: dict) -> dict[str, dict[str, tuple[float, float]]]:
    """Per phase, per pass label: GPU ms summed over the phase's submits, and the most in one submit."""
    probe = log.get('probe') or {}
    names = probe.get('phases') or []
    sub = probe.get('submits') or {}
    out: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(lambda: [0.0, 0.0]))
    for ph, timing in zip(sub.get('phase') or [], sub.get('timings') or []):
        if not timing:
            continue
        phase = names[ph] if ph < len(names) else str(ph)
        per: dict[str, float] = defaultdict(float)
        for label, ms in zip(timing.get('labels') or [], timing.get('each') or []):
            per[pass_label(log, label or '(unlabelled)')] += ms
        for label, ms in per.items():
            cell = out[phase][label]
            cell[0] += ms
            cell[1] = max(cell[1], ms)
    return {p: {k: (v[0], v[1]) for k, v in d.items()} for p, d in out.items()}


def table(head: list[str], rows: list[list]) -> str:
    lines = ['| ' + ' | '.join(head) + ' |', '|' + '---|' * len(head)]
    lines += ['| ' + ' | '.join(fmt(c) for c in r) + ' |' for r in rows]
    return '\n'.join(lines)


def ordered(names) -> list[str]:
    return [p for p in PHASES if p in names] + sorted(n for n in names if n not in PHASES)


def report(label: str, logs: list[dict]) -> None:
    first = logs[0]
    print(f'## {label}: {len(logs)} run(s), {first.get("rows")} rows, dotsOnly={first.get("dotsOnly")}')
    vp = first.get('viewport') or {}
    print(f'viewport {vp.get("w")}x{vp.get("h")} @{vp.get("dpr")}')
    for i, log in enumerate(logs):
        session = next((e for e in log.get('events', []) if e['kind'] == 'session'), {})
        hidden = [n for n, v in (session.get('visible') or {}).items() if not v]
        if hidden:
            # Off screen, a chart draws nothing and its renderers apply no commit:
            # its landings, GPU time and coarse windows are missing from this run.
            print(f'WARNING run {i + 1}: not wholly on screen at the start: {", ".join(hidden)}')
    print()

    per_run = [frames(log) for log in logs]
    phases = ordered({p for r in per_run for p in r})
    keys = ['frames', 'droppedPct', 'workP50', 'workP95', 'workTotal', 'gpuP50', 'gpuP95']
    print('### Frames (median over runs)')
    print(table(['phase'] + keys, [[p] + [med([r.get(p, {}).get(k) for r in per_run]) for k in keys] for p in phases]))
    print()

    # GPU time by pass: per chart, and the compute passes.
    per_pass = [gpu_by_pass(log) for log in logs]
    if any(per_pass):
        print('### GPU by pass (median over runs): ms summed over the phase / most in one submit')
        pp = ordered({p for r in per_pass for p in r})
        labels = sorted({k for r in per_pass for d in r.values() for k in d})
        rows = []
        for label in labels:
            row = [label]
            for p in pp:
                tot = med([r.get(p, {}).get(label, (None, None))[0] for r in per_pass])
                peak = med([r.get(p, {}).get(label, (None, None))[1] for r in per_pass])
                row.append(f'{tot:.0f} / {peak:.1f}' if tot is not None else '')
            rows.append(row)
        print(table(['pass'] + pp, rows))
        print()

    # Counts: from the first run (they need one).
    st = statements(first)
    print('### Statements by mark (first run): count, work total ms')
    kinds = sorted({k for p in st.values() for k in p})
    rows = []
    for p in ordered(st.keys()):
        rows.append([p] + [f'{len(st[p][k])} / {sum(st[p][k]):.0f}' if st[p].get(k) else '' for k in kinds])
    print(table(['phase'] + kinds, rows))
    print()

    om = origin_moves(first)
    la = landings(first)
    print('### Origin moves and landings (first run)')
    lk = sorted({k for p in la.values() for k in p})
    rows = []
    for p in ordered(set(om) | set(la)):
        rows.append(
            [p, om[p]['query'] if p in om else 0, om[p]['gpu'] if p in om else 0]
            + [f'{la[p][k][0]} ({la[p][k][1]} forced)' if k in la.get(p, {}) else '' for k in lk]
        )
    print(table(['phase', 'query moves', 'GPU moves'] + [f'landed: {k}' for k in lk], rows))
    print()

    cw = coarse_windows(first)
    print('### Coarse windows (first run): per query-origin move, until each mark landed')
    print(
        table(
            ['phase', 'charts', 'move (s)', 'view (s)', 'landed', 'marks', 'first ms', 'last ms', 'to next move ms'],
            [[c['phase'], c['charts'], c['move'], c['width_s'], c['landed'], c['marks'], c['first_ms'], c['last_ms'], c['span_ms']] for c in cw],
        )
    )
    print()

    nl = never_landed(first)
    if nl:
        print('### Marks on a scale whose query origin moved (first run): moves, landings')
        print(table(['mark', 'chart', 'origin moves', 'landings'], nl))
        print()


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('logs', nargs='+', help='files, or label=file')
    ap.add_argument('--runs', action='store_true', help='each run on its own, not grouped by variant')
    args = ap.parse_args()
    groups: dict[str, list[dict]] = defaultdict(list)
    for arg in args.logs:
        label, sep, file = arg.partition('=')
        path = Path(file if sep else arg).expanduser()
        log = load(path)
        key = path.name if args.runs else (label if sep else log.get('variant', path.name))
        groups[key].append(log)
    for label, logs in groups.items():
        report(label, logs)


if __name__ == '__main__':
    main()
