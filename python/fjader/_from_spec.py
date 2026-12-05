"""Render a Fjader chart from a raw JSON spec (e.g. exported from the palette)."""

from __future__ import annotations

import copy
import json
from typing import Any


class SpecPlot:
    """Wraps a raw FjaderSpec dict for rendering in Jupyter or Streamlit.

    Created by :func:`from_spec`. Implements the ``Displayable`` protocol
    so it can be passed to ``fj.show()``, ``fj.streamlit.render()``, or
    displayed directly in Jupyter/Marimo.
    """

    def __init__(
        self,
        spec: dict[str, Any],
        data: dict[str, Any] | None = None,
    ) -> None:
        self._spec = spec
        # {table name: TableSnapshot}, as from_spec builds it.
        self._dataframes = data or {}

    def _to_full_spec(self) -> tuple[dict[str, Any], dict[str, Any]]:
        return self.to_dict(), self._dataframes

    def to_dict(self) -> dict[str, Any]:
        """The spec, with the session theme under its own ``theme`` (the spec's wins)."""
        from .theme import with_theme

        return with_theme(dict(self._spec), self._spec.get("theme"))

    def to_json(self, **kwargs: Any) -> str:
        return json.dumps(self.to_dict(), **kwargs)

    def _repr_mimebundle_(self, **kwargs: Any) -> Any:
        from ._display import make_widget

        return make_widget(self)._repr_mimebundle_(**kwargs)


def _normalize_spec(spec: dict[str, Any]) -> dict[str, Any]:
    """Wrap a bare PlotSpec in a FjaderSpec if needed.

    The palette exports bare PlotSpec (``{"marks": [...]}``) without
    the outer ``{"plot": ...}`` wrapper. The renderer expects the full form.
    """
    if "plot" in spec or "hconcat" in spec or "vconcat" in spec:
        return spec
    # Bare PlotSpec — wrap it
    return {"plot": spec}


def from_spec(
    spec: dict[str, Any] | str,
    data: dict[str, Any] | None = None,
) -> SpecPlot:
    """Create a renderable chart from a raw JSON spec.

    Use this to render specs exported from the Fjader command palette
    (Cmd+E), or any hand-written spec dict.

    Args:
        spec: A FjaderSpec dict or JSON string. Accepts both the full form
            (``{"plot": {"marks": [...]}}``) and the bare PlotSpec form
            (``{"marks": [...]}``) exported by the palette.
        data: Optional dict mapping table names to DataFrames. Required when
            the spec references tables backed by in-memory data rather than
            file URLs. Example: ``{"flights": df}``.

    Returns:
        A ``SpecPlot`` object that can be displayed in Jupyter, passed to
        ``fj.show()``, or rendered with ``fj.streamlit.render()``.

    Examples::

        # Paste a spec exported from the palette
        chart = fj.from_spec({
            "marks": [{
                "mark": "dot",
                "table": "penguins",
                "x": "bill_length",
                "y": "bill_depth",
                "fill": "species"
            }]
        }, data={"penguins": df})

        # Full FjaderSpec with file-based data sources
        chart = fj.from_spec({
            "data": {"flights": {"url": "flights.parquet", "type": "parquet"}},
            "plot": {
                "marks": [{"mark": "barY", "table": "flights", "x": "carrier", "y": "count()"}]
            }
        })
    """
    if isinstance(spec, str):
        spec = json.loads(spec)
    else:
        # The caller's dict stays as it was: the table names below are
        # rewritten in a copy, so the same dict can be rendered again.
        spec = copy.deepcopy(spec)

    spec = _normalize_spec(spec)

    # Wire up DataFrames: snapshot each one and name it by its content, the name
    # the widget data-loading pipeline expects (see TableSnapshot).
    tables: dict[str, Any] = {}
    if data:
        from ._data import snapshot

        for table_name, df in data.items():
            taken = snapshot(df)
            # Rewrite table references in the spec so marks point to it.
            _rewrite_table_refs(spec, table_name, taken.name)
            tables[taken.name] = taken

    return SpecPlot(spec, tables)


def _rewrite_table_refs(spec: dict[str, Any], old: str, new: str) -> None:
    """Replace ``table: old`` with ``table: new`` in all marks."""
    for plot_spec in _iter_plot_specs(spec):
        for mark in plot_spec.get("marks", []):
            if mark.get("table") == old:
                mark["table"] = new


def _iter_plot_specs(spec: dict[str, Any]):
    """Yield all PlotSpec dicts from a FjaderSpec, those of nested layouts included."""
    if "plot" in spec:
        yield spec["plot"]
    for key in ("hconcat", "vconcat"):
        for item in spec.get(key, []):
            if "hconcat" in item or "vconcat" in item:
                yield from _iter_plot_specs(item)
            else:
                yield item
