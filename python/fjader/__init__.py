"""Fjader — GPU-accelerated data visualization for Python.

Phase 1: Spec generation. Produces JSON specs consumed by the Fjader
JavaScript renderer.

Usage:
    import fjader as fj

    chart = fj.dot(table='penguins', x='bill_length', y='bill_depth', fill='species')
    chart.to_dict()

    # Overlay (two marks, one chart)
    overlay = fj.dot(table='t', x='a', y='b') * fj.line(table='t', x='a', y='b')

    # Layout (two charts side by side)
    layout = fj.dot(table='t', x='a', y='b') + fj.bar_y(table='t', x='species', y='count()')

    # Chart-level config
    fj.plot(fj.dot(table='t', x='a', y='b'), width=600, x_label='X')
"""

from ._version import __version__

# Mark factory functions
from .marks import dot, bar_x, bar_y, line, area_y, area_x, rect, rect_x, rect_y, rule_x, rule_y, text, tick_x, tick_y, violin_x, violin_y, box_x, box_y

# Chart container
from .plot import plot

# Interactors
from .interactors import interval_x, interval_y, interval_2d, toggle, derived_interval

# Layout helpers
from .layout import hconcat, vconcat

# Transforms
from .transforms import (
    filter,
    having,
    limit,
    orderby,
    topN,
    stack_y,
    stack_x,
    normalize,
    kde,
)

# Field spec helpers
from .fields import count, sum, avg, min_, max_, median, quantile, bin, window, sql_expr, colors

# Data helpers
from .data import sql

# Display helpers
from ._display import show

# Spec import
from ._from_spec import from_spec

# Theme: data colours and font
from .theme import set_theme, get_theme, reset_theme, Theme

# Lazy submodule access — import only when accessed (avoids hard dep on streamlit)
import importlib as _importlib

def __getattr__(name: str):
    if name == "streamlit":
        return _importlib.import_module("._streamlit", __name__)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

# Types (for type annotations in user code)
from ._types import ColorScheme, CurveType, ScaleType, SortConfig, TextAnchor, LineAnchor
from .fields import FieldSpec

__all__ = [
    "__version__",
    # Marks
    "dot", "bar_x", "bar_y", "line", "area_y", "area_x",
    "rect", "rect_x", "rect_y", "rule_x", "rule_y", "text", "tick_x", "tick_y",
    "violin_x", "violin_y", "box_x", "box_y",
    # Chart
    "plot",
    # Interactors
    "interval_x", "interval_y", "interval_2d", "toggle", "derived_interval",
    # Layout
    "hconcat", "vconcat",
    # Transforms
    "filter", "having", "limit", "orderby",
    "topN", "stack_y", "stack_x", "normalize", "kde",
    # Fields
    "count", "sum", "avg", "min_", "max_", "median", "quantile", "bin", "window", "sql_expr", "colors",
    # Data
    "sql",
    # Display
    "show",
    # Spec import
    "from_spec",
    # Theme
    "set_theme", "get_theme", "reset_theme", "Theme",
    # Types
    "FieldSpec", "ColorScheme", "CurveType", "ScaleType",
    "SortConfig", "TextAnchor", "LineAnchor",
]
