"""Type aliases matching the TypeScript spec contract in src/lib/spec/types.ts."""

from __future__ import annotations

from typing import Literal, TypedDict

AggregateType = Literal["count", "sum", "avg", "min", "max", "median"]

ScaleType = Literal["linear", "log", "symlog", "pow", "identity", "band", "point", "time"]

ColorScheme = Literal[
    # Category
    "category10", "accent", "dark2", "paired", "pastel1", "pastel2",
    "set1", "set2", "set3", "tableau10",
    # Sequential
    "blues", "greens", "greys", "oranges", "purples", "reds",
    "viridis", "inferno", "magma", "plasma", "cividis", "turbo",
    "warm", "cool", "cubehelixdefault",
    "bugn", "bupu", "gnbu", "orrd", "pubugn", "pubu", "purd", "rdpu",
    "ylgnbu", "ylgn", "ylorbr", "ylorrd",
    # Diverging
    "brbg", "prgn", "piyg", "puor", "rdbu", "rdgy", "rdylbu", "rdylgn", "spectral", "burd", "buylrd",
    # Cyclical
    "rainbow", "sinebow",
]

CurveType = Literal[
    "linear", "step", "step-before", "step-after",
    "catmull-rom", "monotone", "monotone-x", "monotone-y",
    "bump", "bump-x", "bump-y",
]

SortOrder = Literal["asc", "desc"]

StackOffset = Literal["expand", "center"]

TextAnchor = Literal["start", "middle", "end"]

LineAnchor = Literal["top", "middle", "bottom"]


class SortConfig(TypedDict, total=False):
    """Sort configuration for a mark's axis.

    Specify either ``x`` or ``y`` (not both) with what to sort that axis by,
    and optionally ``order`` for direction (defaults to ``'asc'``). The value
    is a column the mark reads (``'importance'``) or one of its channels
    (``'x'``); either way the axis is ordered by that channel's values.

    Examples::

        sort={'y': 'count', 'order': 'desc'}   # sort y-axis by count, descending
        sort={'x': 'date'}                      # sort x-axis by date, ascending
        sort={'x': 'name', 'order': 'asc'}      # sort x-axis alphabetically
    """

    x: str
    """Column or channel to sort the x-axis by."""

    y: str
    """Column or channel to sort the y-axis by."""

    order: SortOrder
    """Sort direction: ``'asc'`` (default) or ``'desc'``."""


FitDomainMode = Literal["settle", "live"]
"""When a fitted axis refits after the data changes: once it settles, or on every result."""


class FitDomainConfig(TypedDict, total=False):
    """``fit_domain`` as an object: either part, the other defaulted.

    Examples::

        fit_domain={'mode': 'live'}
        fit_domain={'axis': 'x', 'mode': 'live'}
    """

    axis: Literal["x", "y"]
    """The axis that follows what is in view; the mark's value axis if unset."""

    mode: FitDomainMode
    """``'settle'`` (default): refit once the data settles; ``'live'``: on every result."""


FitDomain = Literal["x", "y", "settle", "live"] | bool | FitDomainConfig
"""Whether, which axis and when a mark's axis follows what is in view.

``False`` or unset: the axis keeps the domain of its first result. ``True`` or
``'settle'``: the mark's value axis, refitted once the data settles. ``'live'``:
on every result. ``'x'`` or ``'y'``: that axis, settling. Or a
:class:`FitDomainConfig`.
"""


class DomainConfig(TypedDict, total=False):
    """Explicit category domain for band/point scales.

    Specifies the exact categories and their order for the axis.
    Values not in the domain are excluded; domain values with no data
    get an empty slot.

    Examples::

        domain={'x': ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']}
        domain={'y': ['low', 'medium', 'high']}
    """

    x: list[str]
    """Explicit category order for the x-axis."""

    y: list[str]
    """Explicit category order for the y-axis."""
