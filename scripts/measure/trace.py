# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Chrome performance traces: where main-thread and GPU-process time went, per session phase.

    uv run scripts/measure/trace.py ~/Downloads/Trace-20261120T101500.json.gz
    uv run scripts/measure/trace.py main=Trace-a.json.gz branch=Trace-b.json.gz --window brush
    uv run scripts/measure/trace.py main=Trace-a.json.gz branch=Trace-b.json.gz --window brush --diff
    uv run scripts/measure/trace.py Trace-a.json.gz --window brush --children 'assembleQuery'

Reads a trace saved from DevTools → Performance (.json or .json.gz). Splits it into windows by the
test pages' User Timing marks: `fjader:phase:<name>` starts a phase, which runs to the next phase
mark or `fjader:end:*`; `fjader:drag:start` / `fjader:drag:end` bound a drag. A trace without
fjader marks is one window, `all`.

Per window and trace:
- busy: the page's main thread (CrRendererMain), the sum of its top-level tasks
- gc:   self time of garbage-collection events on it (MinorGC, MajorGC, V8.GC_*, CppGC.*)
- gpu:  the GPU process's main thread (CrGpuMain), the sum of its top-level tasks

Then the event names with the most self time on the page's main thread in one window
(--window, default the window busiest in the first trace), one column per trace. Self time is an
event's duration minus its children's, so nested events (RunTask > FunctionCall > MinorGC) are not
counted twice. Recording a trace costs time itself: compare traces with traces, not with logs.

With --functions, also the JavaScript functions with the most time in that window, from the
trace's CPU profile (samples about every 0.1 to 1 ms): `self` is time in the function's own
code, `total` includes what it called, each with its share of the window's sampled time that
was not idle. `--match PATTERN` keeps only functions whose name or file matches (`--match
'lod/|lifecycle'`), and implies --functions. A production build's names are minified: record on
the dev server to read them, and compare shares there, not milliseconds; or build with
`npx vite build --minify false`, a production build that keeps its names.

Between two traces, or to see inside a function (each of these reads the CPU profile too, and
names a function without its line, `name (dir/file)`, so that one which moved is still one function; the
line stays where a file has several functions of that name in a trace, as anonymous ones):
- `--diff`: the functions whose self and total time changed most from the first trace to the
  second, in place of the largest.
- `--children PATTERN`: for each function matching the regex, its total time by what it called
  directly (and `(self)`). A callee is counted once per sample, so no row exceeds the total; under
  a function that calls itself (a tree's toString) the rows can add up to more than it.
- `--callers PATTERN`: for each matching function, its self time by the nearest caller in the
  page's own code: who is behind a hot function of a dependency. Own code is a function whose URL
  matches `--own` (default `/src/`, the dev server's); a production build has none, and is told so.
`--names` gives the plain tables those names too.

With --gc, garbage collection as interruptions, per window: a collection that takes 30 ms of one
task drops frames however small the window's total is. Per window: GC self time, split into
Blink's C++ heap (CppGC.*: DOM nodes and WebGPU wrapper objects) and V8's (the JavaScript heap);
how many top-level tasks had GC in them, and how many of those ran longer than a frame (--frame,
default 8.33 ms, a 120 Hz display); and the most GC in one task, with that task's length.

See docs/measuring.md.
"""

from __future__ import annotations

import argparse
import gzip
import json
import re
import sys
from collections import defaultdict
from pathlib import Path

GC = re.compile(r'GC|Scavenge')


def load(path: Path) -> list[dict]:
    opener = gzip.open if path.suffix == '.gz' else open
    with opener(path, 'rt') as f:
        data = json.load(f)
    return data['traceEvents'] if isinstance(data, dict) else data


class Trace:
    def __init__(self, events: list[dict]):
        names: dict[tuple[int, int], str] = {}
        for e in events:
            if e.get('ph') == 'M' and e.get('name') == 'thread_name':
                names[(e['pid'], e['tid'])] = e['args']['name']
        marks = sorted(
            (e['ts'], e['name'], (e['pid'], e['tid']))
            for e in events
            if isinstance(e.get('name'), str) and e['name'].startswith('fjader:') and 'ts' in e
        )
        complete: dict[tuple[int, int], list[dict]] = defaultdict(list)
        for e in events:
            if e.get('ph') == 'X' and 'dur' in e:
                complete[(e['pid'], e['tid'])].append(e)

        def busiest(thread_name: str) -> tuple[int, int] | None:
            candidates = [k for k, v in names.items() if v == thread_name and k in complete]
            return max(candidates, key=lambda k: sum(e['dur'] for e in complete[k]), default=None)

        # The page's main thread: where the marks were made, else the busiest renderer.
        self.main = marks[0][2] if marks else busiest('CrRendererMain')
        self.gpu = busiest('CrGpuMain')
        self.windows = self._windows(marks, complete.get(self.main, []))
        self.main_events = self._with_self_time(complete.get(self.main, []))
        self.gpu_events = self._with_self_time(complete.get(self.gpu, [])) if self.gpu else []
        self._profile(events)

    @staticmethod
    def _windows(marks: list, main_events: list[dict]) -> list[tuple[str, float, float]]:
        end_of_trace = max((e['ts'] + e['dur'] for e in main_events), default=0.0)
        windows: list[tuple[str, float, float]] = []
        open_phase: tuple[str, float] | None = None
        drag_start: float | None = None
        for ts, name, _ in marks:
            _, kind, label = (name.split(':', 2) + ['', ''])[:3]
            if kind in ('phase', 'end') and open_phase:
                windows.append((open_phase[0], open_phase[1], ts))
                open_phase = None
            if kind == 'phase':
                open_phase = (label, ts)
            elif kind == 'drag' and label == 'start':
                drag_start = ts
            elif kind == 'drag' and label == 'end' and drag_start is not None:
                windows.append(('drag', drag_start, ts))
                drag_start = None
        if open_phase:
            windows.append((open_phase[0], open_phase[1], end_of_trace))
        if not windows:
            start = min((e['ts'] for e in main_events), default=0.0)
            windows.append(('all', start, end_of_trace))
        return windows

    @staticmethod
    def _with_self_time(events: list[dict]) -> list[tuple[float, float, float, str, int]]:
        """(start, dur, self, name, depth) per event; events on one thread nest."""
        ordered = sorted(events, key=lambda e: (e['ts'], -e['dur']))
        out: list[list] = []
        stack: list[int] = []
        for e in ordered:
            start, dur = e['ts'], e['dur']
            while stack and out[stack[-1]][0] + out[stack[-1]][1] <= start:
                stack.pop()
            if stack:
                out[stack[-1]][2] -= dur
            out.append([start, dur, dur, e['name'], len(stack)])
            stack.append(len(out) - 1)
        return [tuple(x) for x in out]

    def summary(self, window: tuple[str, float, float]) -> dict[str, float]:
        _, a, b = window
        busy = sum(d for s, d, _, _, depth in self.main_events if depth == 0 and a <= s < b)
        gc = sum(own for s, _, own, n, _ in self.main_events if a <= s < b and GC.search(n))
        gpu = sum(d for s, d, _, _, depth in self.gpu_events if depth == 0 and a <= s < b)
        return {'busy': busy / 1000, 'gc': gc / 1000, 'gpu': gpu / 1000, 'span': (b - a) / 1000}

    def gc_tasks(self, window: tuple[str, float, float]) -> list[tuple[float, float, float]]:
        """(duration, GC self time, of which CppGC) in ms, per top-level task with GC in it."""
        _, a, b = window
        out: list[tuple[float, float, float]] = []
        task: list[float] | None = None
        # main_events is in start order, a task before the events nested in it.
        for start, dur, own, name, depth in self.main_events:
            if depth == 0:
                if task and task[1] > 0:
                    out.append((task[0] / 1000, task[1] / 1000, task[2] / 1000))
                task = [dur, 0.0, 0.0] if a <= start < b else None
            if task and GC.search(name):
                task[1] += own
                if name.startswith('CppGC'):
                    task[2] += own
        if task and task[1] > 0:
            out.append((task[0] / 1000, task[1] / 1000, task[2] / 1000))
        return out

    def function_times(
        self, window: tuple[str, float, float]
    ) -> tuple[dict[str, list[float]], float]:
        """[self ms, total ms] per JavaScript function on the page's main thread, in the window,
        and the window's sampled time that was not idle, ms (what a share is of)."""
        _, a, b = window
        totals: dict[str, list[float]] = defaultdict(lambda: [0.0, 0.0])
        busy = 0.0
        for at, dur, node in self.samples:
            if not (a <= at < b):
                continue
            if node not in self.idle:
                busy += dur / 1000
            seen: set[str] = set()
            own = True
            while node is not None:
                label = self.functions.get(node)
                if label is not None:
                    if own:
                        totals[label][0] += dur / 1000
                    if label not in seen:
                        seen.add(label)
                        totals[label][1] += dur / 1000
                own = False
                node = self.parents.get(node)
        return totals, busy

    def _profile(self, events: list[dict]) -> None:
        """The main thread's CPU profiles: their samples as (time, duration, node), and the call
        tree. Every profile on the thread is read (a profiler restart, a reload); node ids are
        per profile, so a node is keyed by (profile id, node id)."""
        self.samples: list[tuple[float, float, tuple]] = []
        self.parents: dict[tuple, tuple | None] = {}
        self.functions: dict[tuple, str | None] = {}
        self.idle: set[tuple] = set()
        # (name, dir/file, line, url without its query) per function node.
        self.frames: dict[tuple, tuple[str, str, int, str]] = {}
        profiles = [
            e
            for e in events
            if e.get('name') == 'Profile' and (e.get('pid'), e.get('tid')) == self.main
        ]
        for profile in profiles:
            pid = profile['id']
            chunks = sorted(
                (
                    e
                    for e in events
                    if e.get('name') == 'ProfileChunk'
                    and e.get('pid') == profile['pid']
                    and e.get('id') == pid
                ),
                key=lambda e: e['ts'],
            )
            at = float(profile['args']['data']['startTime'])
            timed: list[tuple[float, tuple]] = []
            for chunk in chunks:
                data = chunk['args']['data']
                for node in data.get('cpuProfile', {}).get('nodes', []):
                    key = (pid, node['id'])
                    frame = node.get('callFrame', {})
                    name = frame.get('functionName') or '(anonymous)'
                    parent = node.get('parent')
                    self.parents[key] = (pid, parent) if parent is not None else None
                    # The profiler's own rows are not functions of the page.
                    if name in ('(root)', '(idle)', '(program)'):
                        self.functions[key] = None
                        if name == '(idle)':
                            self.idle.add(key)
                        continue
                    url = frame.get('url') or ''
                    file = url.split('?')[0].rsplit('/', 2)[-2:] if url else []
                    # Line and column: a minified bundle has most functions on line 1.
                    where = (
                        f" ({'/'.join(file)}:{frame.get('lineNumber', 0) + 1}"
                        f":{frame.get('columnNumber', 0) + 1})"
                        if file
                        else ''
                    )
                    self.functions[key] = name + where
                    self.frames[key] = (
                        name,
                        '/'.join(file),
                        frame.get('lineNumber', 0) + 1,
                        url.split('?')[0],
                    )
                for node, delta in zip(
                    data.get('cpuProfile', {}).get('samples', []), data.get('timeDeltas', [])
                ):
                    at += delta
                    timed.append((at, (pid, node)))
            # Deltas can be negative: samples in time order, as DevTools reads them.
            timed.sort(key=lambda t: t[0])
            # A sample stands for the time until the next one of its profile.
            for i, (t, node) in enumerate(timed):
                dur = timed[i + 1][0] - t if i + 1 < len(timed) else 0.0
                self.samples.append((t, dur, node))

    def call_tree(
        self, window: tuple[str, float, float], names: dict[tuple, str], own: set[tuple]
    ) -> tuple[dict, dict, dict]:
        """Per function named by `names`, in the window, ms: [self, total]; its total by direct
        callee ('(self)' for its own code); and its self time by the nearest caller among the
        `own` nodes ('(none)' without one)."""
        _, a, b = window
        totals: dict[str, list[float]] = defaultdict(lambda: [0.0, 0.0])
        children: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
        callers: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
        # A node's stack, leaf first, as (name, whether own): the same for each of its samples.
        stacks: dict[tuple, list[tuple[str, bool]]] = {}
        for at, dur, node in self.samples:
            if not (a <= at < b):
                continue
            stack = stacks.get(node)
            if stack is None:
                stack = []
                walk = node
                while walk is not None:
                    if self.functions.get(walk) is not None:
                        stack.append((names[walk], walk in own))
                    walk = self.parents.get(walk)
                stacks[node] = stack
            if not stack:
                continue
            ms = dur / 1000
            leaf = stack[0][0]
            totals[leaf][0] += ms
            children[leaf]['(self)'] += ms
            seen: set[str] = set()
            edges: set[tuple[str, str]] = set()
            for i, (name, _) in enumerate(stack):
                if name not in seen:
                    seen.add(name)
                    totals[name][1] += ms
                # Once per sample, as the total is: a function on the stack twice calls a
                # callee twice, in one sample's time.
                if i > 0 and (name, stack[i - 1][0]) not in edges:
                    edges.add((name, stack[i - 1][0]))
                    children[name][stack[i - 1][0]] += ms
            caller = next((n for n, is_own in stack[1:] if is_own and n != leaf), '(none)')
            callers[leaf][caller] += ms
        return totals, children, callers

    def self_times(self, window: tuple[str, float, float]) -> dict[str, float]:
        _, a, b = window
        totals: dict[str, float] = defaultdict(float)
        for s, _, own, name, _ in self.main_events:
            if a <= s < b:
                totals[name] += own / 1000
        return totals


def plain_names(traces: list[Trace]) -> None:
    """Give each trace `plain`: its function nodes named without a position, `name (dir/file)`,
    so a function that moved lines, or whose file changed above it, is the same function in two
    traces. Where a file has several functions of one name in a trace (anonymous ones, a class's
    methods of the same name), the name says too little and the line stays, in every trace."""
    several: set[tuple[str, str]] = set()
    for trace in traces:
        lines: dict[tuple[str, str], set[int]] = defaultdict(set)
        for name, file, line, _ in trace.frames.values():
            lines[(name, file)].add(line)
        several |= {key for key, at in lines.items() if len(at) > 1}
    for trace in traces:
        trace.plain = {}
        for node, (name, file, line, _) in trace.frames.items():
            if not file:
                trace.plain[node] = name
            elif (name, file) in several:
                trace.plain[node] = f'{name} ({file}:{line})'
            else:
                trace.plain[node] = f'{name} ({file})'


def merged(trace: Trace) -> dict[str, list[tuple[str, float, float]]]:
    """Windows by name (a phase that recurs is all its windows)."""
    out: dict[str, list] = defaultdict(list)
    for w in trace.windows:
        out[w[0]].append(w)
    return out


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument('traces', nargs='+', help='trace files, or label=file')
    parser.add_argument('--window', help='the window for the self-time table (default: the busiest)')
    parser.add_argument('--top', type=int, default=15, help='event names to show (default 15)')
    parser.add_argument(
        '--gc', action='store_true', help='also garbage collection per task: the largest slices'
    )
    parser.add_argument(
        '--frame',
        type=float,
        default=8.33,
        metavar='MS',
        help='the frame length a task with GC is held against (default 8.33, 120 Hz)',
    )
    parser.add_argument(
        '--functions',
        action='store_true',
        help='also JavaScript functions by self and total time, from the CPU profile',
    )
    parser.add_argument(
        '--match',
        metavar='PATTERN',
        help='only functions whose name or file matches this regex (implies --functions)',
    )
    parser.add_argument(
        '--names',
        action='store_true',
        help='name functions without their line, so one that moved is one function',
    )
    parser.add_argument(
        '--diff',
        action='store_true',
        help='functions by their change from the first trace to the second, not by size',
    )
    parser.add_argument(
        '--children',
        metavar='PATTERN',
        help='what each function matching this regex called, by time',
    )
    parser.add_argument(
        '--callers',
        metavar='PATTERN',
        help="each matching function's self time by its nearest caller in own code",
    )
    parser.add_argument(
        '--own',
        metavar='PATTERN',
        default='/src/',
        help="URLs of the page's own code, for --callers (default /src/, the dev server's)",
    )
    args = parser.parse_args()

    def regex(option: str, value: str | None) -> re.Pattern | None:
        if value is None:
            return None
        try:
            return re.compile(value)
        except re.error as e:
            parser.error(f'{option}: not a regular expression: {e}')

    keep = regex('--match', args.match)
    of_children = regex('--children', args.children)
    of_callers = regex('--callers', args.callers)
    own_code = regex('--own', args.own)
    tree = args.diff or of_children is not None or of_callers is not None

    traces: dict[str, Trace] = {}
    for arg in args.traces:
        label, sep, path = arg.partition('=')
        if not sep or not Path(path).expanduser().exists():
            label, path = '', arg
        p = Path(path).expanduser()
        traces[label or p.name.split('.')[0]] = Trace(load(p))

    labels = list(traces)
    if args.diff and len(labels) != 2:
        parser.error('--diff compares two traces')
    windows = {label: merged(t) for label, t in traces.items()}
    order: list[str] = []
    for label in labels:
        for name in windows[label]:
            if name not in order:
                order.append(name)

    def total(label: str, name: str) -> dict[str, float]:
        acc = {'busy': 0.0, 'gc': 0.0, 'gpu': 0.0, 'span': 0.0}
        for w in windows[label].get(name, []):
            for k, v in traces[label].summary(w).items():
                acc[k] += v
        return acc

    print(
        'Per window, ms: page main thread busy / of which GC / GPU process main thread busy (window length)\n'
    )
    print('| window | ' + ' | '.join(labels) + ' |')
    print('|---|' + '---|' * len(labels))
    for name in order:
        cells = []
        for label in labels:
            if name not in windows[label]:
                cells.append('–')
                continue
            t = total(label, name)
            cells.append(f'{t["busy"]:.0f} / {t["gc"]:.0f} / {t["gpu"]:.0f} ({t["span"]:.0f})')
        print(f'| {name} | ' + ' | '.join(cells) + ' |')

    if args.gc:
        for label in labels:
            print(
                f'\nGarbage collection per window, `{label}`, ms: GC self time (Blink C++ heap / V8); '
                f'tasks with GC, and those longer than {args.frame:g} ms; the most GC in one task '
                '(that task\'s length)\n'
            )
            print('| window | GC | CppGC | V8 | tasks | over a frame | largest slice |')
            print('|---|---|---|---|---|---|---|')
            for name in order:
                tasks = [t for w in windows[label].get(name, []) for t in traces[label].gc_tasks(w)]
                if not tasks:
                    print(f'| {name} | 0 | 0 | 0 | 0 | 0 | – |')
                    continue
                gc = sum(t[1] for t in tasks)
                cpp = sum(t[2] for t in tasks)
                over = sum(1 for t in tasks if t[0] > args.frame)
                worst = max(tasks, key=lambda t: t[1])
                print(
                    f'| {name} | {gc:.0f} | {cpp:.0f} | {gc - cpp:.0f} | {len(tasks)} | {over} | '
                    f'{worst[1]:.1f} ({worst[0]:.1f}) |'
                )

    focus = args.window or max(order, key=lambda n: total(labels[0], n)['busy'])
    print(f'\nSelf time on the page main thread in `{focus}`, ms (top {args.top}):\n')
    per_label = {}
    for label in labels:
        acc: dict[str, float] = defaultdict(float)
        for w in windows[label].get(focus, []):
            for n, v in traces[label].self_times(w).items():
                acc[n] += v
        per_label[label] = acc
    names = sorted(
        {n for acc in per_label.values() for n in acc},
        key=lambda n: -max(acc.get(n, 0.0) for acc in per_label.values()),
    )
    print('| event | ' + ' | '.join(labels) + ' |')
    print('|---|' + '---|' * len(labels))
    for n in names[: args.top]:
        print(f'| {n} | ' + ' | '.join(f'{per_label[label].get(n, 0.0):.1f}' for label in labels) + ' |')

    if args.functions or keep is not None or tree:
        plain = args.names or tree
        if plain:
            plain_names(list(traces.values()))
        per_fn: dict[str, dict[str, list[float]]] = {}
        per_children: dict[str, dict[str, dict[str, float]]] = {}
        per_callers: dict[str, dict[str, dict[str, float]]] = {}
        # Every function's [self, total]: --match narrows the tables, not what these look inside.
        per_total: dict[str, dict[str, list[float]]] = {}
        own_nodes: dict[str, set[tuple]] = {}
        busy: dict[str, float] = {}
        for label in labels:
            trace = traces[label]
            acc: dict[str, list[float]] = defaultdict(lambda: [0.0, 0.0])
            kids: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
            above: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
            every: dict[str, list[float]] = defaultdict(lambda: [0.0, 0.0])
            own_nodes[label] = {
                node for node, frame in trace.frames.items() if own_code.search(frame[3])
            }
            busy[label] = 0.0
            for w in windows[label].get(focus, []):
                times, sampled = trace.function_times(w)
                busy[label] += sampled
                if plain:
                    times, children, callers = trace.call_tree(w, trace.plain, own_nodes[label])
                    for n, by in children.items():
                        for callee, ms in by.items():
                            kids[n][callee] += ms
                    for n, by in callers.items():
                        for caller, ms in by.items():
                            above[n][caller] += ms
                for n, (own, whole) in times.items():
                    every[n][0] += own
                    every[n][1] += whole
                    if keep is None or keep.search(n):
                        acc[n][0] += own
                        acc[n][1] += whole
            per_fn[label] = acc
            per_children[label] = kids
            per_callers[label] = above
            per_total[label] = every
        if not any(busy.values()):
            print('\nNo CPU profile samples for the page main thread in this window.')
            return 0
        if not any(per_fn.values()):
            if keep is not None:
                print(f'\nNo function in `{focus}` matches `{args.match}`.')
            else:
                print(f'\nNo JavaScript function in the CPU profile samples of `{focus}`.')
            return 0

        def cell(label: str, n: str, column: int) -> str:
            ms = per_fn[label][n][column] if n in per_fn[label] else 0.0
            share = 100 * ms / busy[label] if busy[label] else 0.0
            return f'{ms:.1f} ({share:.1f} %)'

        matching = f', matching `{args.match}`' if keep is not None else ''
        columns = ((0, 'self'), (1, 'total (with what it called)'))
        if args.diff:
            first, second = labels
            sampled = f'sampled time not idle: {busy[first]:.0f} and {busy[second]:.0f} ms'

            def ms_of(label: str, n: str, column: int) -> float:
                return per_fn[label][n][column] if n in per_fn[label] else 0.0

            for column, title in columns:
                changes = sorted(
                    (
                        (ms_of(second, n, column) - ms_of(first, n, column), n)
                        for n in {n for acc in per_fn.values() for n in acc}
                    ),
                    key=lambda change: (-change[0], change[1]),
                )
                for rows, direction in (
                    ([c for c in changes if c[0] > 0][: args.top], 'increases'),
                    ([c for c in reversed(changes) if c[0] < 0][: args.top], 'decreases'),
                ):
                    print(
                        f'\nJavaScript functions in `{focus}` by {title} time: the largest '
                        f'{direction} from `{first}` to `{second}`, ms ({sampled}; top '
                        f'{args.top}{matching}):\n'
                    )
                    print(f'| function | {first} | {second} | change |')
                    print('|---|---|---|---|')
                    for change, n in rows:
                        print(
                            f'| {n} | {ms_of(first, n, column):.1f} | '
                            f'{ms_of(second, n, column):.1f} | {change:+.1f} |'
                        )
        elif args.functions or keep is not None:
            for column, title in columns:
                fns = sorted(
                    {n for acc in per_fn.values() for n in acc},
                    key=lambda n: -max(acc[n][column] if n in acc else 0.0 for acc in per_fn.values()),
                )
                print(
                    f'\nJavaScript functions in `{focus}` by {title} time, ms (share of sampled time '
                    f'not idle; top {args.top}{matching}):\n'
                )
                print('| function | ' + ' | '.join(labels) + ' |')
                print('|---|' + '---|' * len(labels))
                for n in fns[: args.top]:
                    print(f'| {n} | ' + ' | '.join(cell(label, n, column) for label in labels) + ' |')

        def breakdown(
            pattern: re.Pattern,
            option: str,
            given: str,
            parts: dict[str, dict[str, dict[str, float]]],
            column: int,
            title: str,
            part: str,
        ) -> None:
            """A table per function matching `pattern`: its time by part (callee or caller)."""
            totals = per_total
            found = sorted(
                {n for label in labels for n in totals[label] if pattern.search(n)},
                key=lambda n: -max(totals[label].get(n, [0.0, 0.0])[column] for label in labels),
            )
            if not found:
                print(f'\nNo function in `{focus}` matches `{given}` ({option}).')
                return
            shown = found[:10]
            if len(found) > len(shown):
                print(
                    f'\n{len(found)} functions match `{given}` ({option}): the {len(shown)} '
                    'with the most time.'
                )
            for n in shown:
                of = ', '.join(
                    f'{label} {totals[label].get(n, [0.0, 0.0])[column]:.1f}' for label in labels
                )
                print(f'\n`{n}` in `{focus}`: its {title}, ms ({of}; top {args.top}):\n')
                print(f'| {part} | ' + ' | '.join(labels) + ' |')
                print('|---|' + '---|' * len(labels))
                rows = sorted(
                    {k for label in labels for k in parts[label].get(n, {})},
                    key=lambda k: -max(parts[label].get(n, {}).get(k, 0.0) for label in labels),
                )
                for k in rows[: args.top]:
                    print(
                        f'| {k} | '
                        + ' | '.join(f'{parts[label].get(n, {}).get(k, 0.0):.1f}' for label in labels)
                        + ' |'
                    )

        if of_children is not None:
            breakdown(
                of_children,
                '--children',
                args.children,
                per_children,
                1,
                'total time by what it called',
                'callee',
            )
        if of_callers is not None:
            without = [label for label in labels if not own_nodes[label]]
            if without:
                print(
                    f'\nNo function of {", ".join(f"`{label}`" for label in without)} has a URL '
                    f'matching `{args.own}` (--own): a production build? Its callers cannot be '
                    'told from its dependencies; give --own a pattern of its own code, or record '
                    'on the dev server.'
                )
            else:
                breakdown(
                    of_callers,
                    '--callers',
                    args.callers,
                    per_callers,
                    0,
                    'self time by its nearest caller in own code',
                    'caller',
                )
    return 0


if __name__ == '__main__':
    sys.exit(main())
