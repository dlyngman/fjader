"""FieldSpec helpers: count(), sum(), avg(), min_(), max_(), median(), quantile(), bin(),
window().

Users can pass these as channel values on marks, or use string shorthand.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal, Union

if TYPE_CHECKING:
    from ._types import AggregateType


@dataclass(frozen=True)
class AggregateField:
    """Structured aggregate field spec."""

    aggregate: AggregateType | Literal["quantile"]
    field: str | None = None
    p: float | None = None
    """Which quantile, 0 to 1: for ``quantile`` only."""

    def to_dict(self) -> dict[str, str | float]:
        result: dict[str, str | float] = {"aggregate": self.aggregate}
        if self.field is not None:
            result["field"] = self.field
        if self.p is not None:
            result["p"] = self.p
        return result


@dataclass(frozen=True)
class BinField:
    """Structured bin field spec."""

    bin: str
    steps: int | None = None

    def to_dict(self) -> dict[str, str | int]:
        result: dict[str, str | int] = {"bin": self.bin}
        if self.steps is not None:
            result["steps"] = self.steps
        return result


RangeBound = Union[str, int, None]
"""A bound of a window's ``range``: a signed duration (``"-7 days"``), ``0`` or ``None``."""

_RANGE_SECONDS = {"second": 1, "minute": 60, "hour": 3600, "day": 86400, "week": 604800}
_RANGE_MONTHS = {"month": 1, "year": 12}
_RANGE_UNITS = "second, minute, hour, day, week, month, year"
_DURATION = re.compile(r"^([+-]?)\s*(\d+)\s*([a-z]+)$", re.IGNORECASE)


def _range_bound(bound: RangeBound, end: bool) -> tuple[float, str | None]:
    """Where a ``range`` bound lies: signed seconds or months, or +-inf; and what it counts.

    The same grammar and messages as the Spec's parser (ExpressionParser.ts),
    which writes the frame: checked here so a notebook fails at the call.
    """
    if bound is None:
        return (math.inf if end else -math.inf), None
    if bound == 0 and not isinstance(bound, bool):
        return 0, None
    if not isinstance(bound, str):
        raise ValueError(
            f"Window range bound {bound!r} is not a duration: write \"-7 days\" (back) or "
            "\"7 days\" (ahead), 0 for the current row, None for unbounded. "
            "For a count of rows, use frame."
        )
    match = _DURATION.match(bound.strip())
    if not match:
        raise ValueError(
            f'Window range bound "{bound}" is not a duration: a whole number and a unit, signed, '
            f'as "-7 days" or "3 hours". Units: {_RANGE_UNITS}.'
        )
    sign, digits, word = match.groups()
    lower = word.lower()
    unit = lower if lower in _RANGE_SECONDS or lower in _RANGE_MONTHS else re.sub(r"s$", "", lower)
    if unit not in _RANGE_SECONDS and unit not in _RANGE_MONTHS:
        raise ValueError(
            f'Window range bound "{bound}" has an unknown unit "{word}": one of {_RANGE_UNITS}.'
        )
    steps = int(digits)
    if steps == 0:
        return 0, None
    if unit in _RANGE_SECONDS:
        per, family = _RANGE_SECONDS[unit], "seconds"
    else:
        per, family = _RANGE_MONTHS[unit], "months"
    return (-1 if sign == "-" else 1) * steps * per, family


def _check_range(window_range: Any, frame: Any, order_by: str | None) -> None:
    """A window's ``range``, checked as the Spec's parser checks it."""
    if frame is not None:
        raise ValueError(
            "A window takes one of frame (rows) and range (a span of time), not both."
        )
    if not order_by:
        raise ValueError("A window range needs order_by: the date or timestamp column it spans.")
    pair = isinstance(window_range, (tuple, list)) and len(window_range) == 2
    if not pair:
        raise ValueError(f'Window range is (start, end), as ("-7 days", 0); got {window_range!r}.')
    start_at, start_family = _range_bound(window_range[0], False)
    end_at, end_family = _range_bound(window_range[1], True)
    comparable = (
        start_family is None
        or end_family is None
        or start_family == end_family
        or (start_at > 0) != (end_at > 0)
    )
    if comparable and start_at > end_at:
        raise ValueError(f"Window range {list(window_range)!r} starts after it ends.")


@dataclass(frozen=True)
class WindowField:
    """Structured window function field spec.

    Produces a SQL window expression like::

        AVG(value) OVER (PARTITION BY category ORDER BY date ROWS BETWEEN 10 PRECEDING AND CURRENT ROW)

    The ``frame`` argument is a ``[start, end]`` pair of integers:
    - negative → preceding rows
    - 0 → current row
    - positive → following rows

    The ``range`` argument spans time over ``order_by``, a date or timestamp
    column, as a ``(start, end)`` pair signed like ``frame``: a duration with a
    minus is that far back, without one (or with a plus) that far ahead; ``0``
    is the current row, ``None`` unbounded.

    Examples::

        fj.window("avg", "value", order_by="date", frame=[-10, 0])   # trailing 10
        fj.window("sum", "value", order_by="ts", partition_by="grp", frame=[-5, 5])  # centered ±5
        fj.window("sum", "value", order_by="ts", range=("-7 days", 0))  # trailing week
    """

    window: AggregateType
    """Aggregate function to apply over the window (``'avg'``, ``'sum'``, etc.)."""
    field: str | None = None
    order_by: str | None = None
    partition_by: str | None = None
    frame: tuple[int, int] | list[int] | None = None
    """Row frame as ``[start, end]``. Negative = preceding, 0 = current row, positive = following."""
    range: tuple[RangeBound, RangeBound] | list[RangeBound] | None = None
    """Range frame over ``order_by`` as ``(start, end)``: signed durations, ``0``, or ``None``."""

    def __post_init__(self) -> None:
        if self.range is not None:
            _check_range(self.range, self.frame, self.order_by)

    def to_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {"window": self.window}
        if self.field is not None:
            result["field"] = self.field
        if self.order_by is not None:
            result["orderBy"] = self.order_by
        if self.partition_by is not None:
            result["partitionBy"] = self.partition_by
        if self.frame is not None:
            result["frame"] = list(self.frame)
        if self.range is not None:
            result["range"] = list(self.range)
        return result


@dataclass(frozen=True)
class RawSqlField:
    """Raw SQL expression used as a channel value.

    Allows arbitrary SQL like ``EXTRACT(HOUR FROM "ts")`` or
    ``CASE WHEN x > 0 THEN 'pos' ELSE 'neg' END`` to be used
    directly as a mark channel without pre-computing in Python.

    Example::

        fj.dot(x=fj.sql_expr('EXTRACT(HOUR FROM "ts")'), y="value")
    """

    sql: str

    def to_dict(self) -> dict[str, str]:
        return {"sql": self.sql}


# Type alias for field specs accepted by mark channels
FieldSpec = str | AggregateField | BinField | WindowField | RawSqlField


@dataclass(frozen=True)
class ColorField:
    """A colour channel with explicit ordinal colours. Build it with :func:`colors`."""

    field: str
    domain: tuple[Any, ...] | None = None
    range: tuple[str, ...] | None = None

    def to_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {"field": self.field}
        if self.domain is not None:
            result["domain"] = list(self.domain)
        if self.range is not None:
            result["range"] = list(self.range)
        return result


ColorChannel = FieldSpec | ColorField

# A tooltip entry: a channel or column name, an aggregate, or either with a
# display label, as ("Label", value) or {"Label": value}.
TipEntry = (
    str
    | AggregateField
    | tuple[str, str | AggregateField]
    | dict[str, str | AggregateField]
)


def colors(
    field: str,
    mapping: dict[Any, str] | list[str] | tuple[str, ...],
    domain: list[Any] | tuple[Any, ...] | None = None,
) -> ColorField:
    """Colour ``field``'s categories with explicit colours.

    A dict pins each value to its colour; values not in it draw the null colour.
    A list is a palette, assigned in sorted value order, or in ``domain`` order
    when given. Either makes the scale ordinal, so
    a 0/1 integer column works too::

        fj.bar_y(x="team", y=fj.count(), fill=fj.colors("won", {0: "#d62728", 1: "#2ca02c"}))
        fj.dot(x="a", y="b", fill=fj.colors("species", ["#1b9e77", "#d95f02", "#7570b3"]))
    """
    if isinstance(mapping, dict):
        if domain is not None:
            raise ValueError("colors(): pass domain only with a list of colours, not a dict")
        return ColorField(field, tuple(mapping.keys()), tuple(mapping.values()))
    return ColorField(field, tuple(domain) if domain is not None else None, tuple(mapping))


def count() -> AggregateField:
    """count() aggregate."""
    return AggregateField(aggregate="count")


def sum(field: str) -> AggregateField:  # noqa: A001
    return AggregateField(aggregate="sum", field=field)


def avg(field: str) -> AggregateField:
    return AggregateField(aggregate="avg", field=field)


def min_(field: str) -> AggregateField:
    """min aggregate. Trailing underscore avoids shadowing builtin."""
    return AggregateField(aggregate="min", field=field)


def max_(field: str) -> AggregateField:
    """max aggregate. Trailing underscore avoids shadowing builtin."""
    return AggregateField(aggregate="max", field=field)


def median(field: str) -> AggregateField:
    return AggregateField(aggregate="median", field=field)


def quantile(field: str, p: float) -> AggregateField:
    """The ``p`` quantile, 0 (the smallest value) to 1 (the largest).

    Interpolated between values: ``quantile(field, 0.5)`` is ``median(field)``.
    """
    if isinstance(p, bool) or not isinstance(p, (int, float)) or not 0 <= p <= 1:
        raise ValueError(f"quantile() takes a p from 0 to 1, as 0.25; got {p!r}")
    return AggregateField(aggregate="quantile", field=field, p=p)




def bin(field: str, *, steps: int | None = None) -> BinField:  # noqa: A001
    return BinField(bin=field, steps=steps)


def sql_expr(expression: str) -> RawSqlField:
    """Raw SQL expression as a field spec.

    Use this when you need a computed column that isn't a simple column name,
    aggregate, or bin — e.g. date extraction, conditional logic, casts.

    Args:
        expression: SQL expression string, e.g. ``'EXTRACT(HOUR FROM "ts")'``.

    Example::

        fj.dot(x=fj.sql_expr('EXTRACT(HOUR FROM "ts")'), y="temp")
    """
    return RawSqlField(sql=expression)


def window(
    aggregate: AggregateType,
    field: str | None = None,
    *,
    order_by: str | None = None,
    partition_by: str | None = None,
    frame: tuple[int, int] | list[int] | None = None,
    range: tuple[RangeBound, RangeBound] | list[RangeBound] | None = None,
) -> WindowField:
    """Window function field spec.

    Args:
        aggregate: Aggregate function (``'avg'``, ``'sum'``, ``'count'``, etc.).
        field: Column to aggregate (omit for ``'count'``).
        order_by: Column to order rows by within the window.
        partition_by: Column to partition (group) the window by.
        frame: Row frame as ``[start, end]``. Negative = preceding,
            0 = current row, positive = following.
            E.g. ``[-10, 0]`` = trailing 10 rows.
        range: Range frame over ``order_by``, a date or timestamp column, as
            ``(start, end)``, signed like ``frame``: ``"-7 days"`` is a week
            back, ``"3 days"`` (or ``"+3 days"``) three days ahead, ``0`` the
            current row, ``None`` unbounded. A duration is a whole number of
            second, minute, hour, day, week, month or year (plural allowed);
            months and years are calendar lengths. Both ends are included.
            E.g. ``("-7 days", 0)`` = the trailing week, ``("-3 days", "3 days")``
            = centred, ``("-14 days", "-7 days")`` = the week before last,
            ``(None, 0)`` = cumulative. Not with ``frame``; needs ``order_by``.

    Raises:
        ValueError: A ``range`` with ``frame``, without ``order_by``, with a
            bound that is not a duration, ``0`` or ``None``, or that starts
            after it ends.
    """
    return WindowField(
        window=aggregate, field=field,
        order_by=order_by, partition_by=partition_by, frame=frame, range=range,
    )
