"""Layout classes: Overlay, HConcat, VConcat."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from .marks._base import Mark, _get_marks, _layout_theme, _to_plots

if TYPE_CHECKING:
    from .theme import Theme


@dataclass
class Overlay:
    """Multiple marks sharing one chart. Intermediate before Plot resolution.

    Created by `mark * mark`. Call `.opts()` or `.to_dict()` to resolve.
    """

    marks: list[Mark] = field(default_factory=list)
    _opts: dict[str, Any] = field(default_factory=dict, repr=False, compare=False)

    def opts(self, **kwargs: Any) -> Any:
        from .plot import Plot

        return Plot(*self.marks, **kwargs)

    def to_dict(self) -> dict[str, Any]:
        from .plot import Plot

        return Plot(*self.marks, **self._opts).to_dict()

    def to_json(self, **kwargs: Any) -> str:
        return json.dumps(self.to_dict(), **kwargs)

    def _collect_data(self) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for m in self.marks:
            result.update(m._collect_data())
        return result

    def _to_full_spec(self) -> tuple[dict[str, Any], dict[str, Any]]:
        return self.to_dict(), self._collect_data()

    def _repr_mimebundle_(self, **kwargs: Any) -> Any:
        from ._display import make_widget

        return make_widget(self)._repr_mimebundle_(**kwargs)

    def __mul__(self, other: Any) -> Overlay:
        return Overlay(marks=self.marks + _get_marks(other))

    def __add__(self, other: Any) -> HConcat:
        from .plot import Plot

        left = Plot(*self.marks, **self._opts)
        return HConcat(items=[left] + _to_plots(other), theme=_layout_theme(other))


def _item_to_spec(item: Any) -> dict[str, Any]:
    """Serialize a layout item (Plot, HConcat, or VConcat) to a spec dict."""
    if isinstance(item, (HConcat, VConcat)):
        return item._layout_dict()
    return item._to_plot_spec()


def _item_themes(item: Any) -> list[Any]:
    """The themes a layout item brings, in order: a plot's, a nested layout's items' then its own."""
    if isinstance(item, (HConcat, VConcat)):
        return [t for i in item.items for t in _item_themes(i)] + [item.theme]
    return [getattr(item, "theme", None)]


class _Layout:
    """What HConcat and VConcat share: a theme for the whole widget.

    A widget draws with one theme, so a layout's is the session default, then
    its items' themes in order, then its own (``theme=`` or ``.opts(theme=)``).
    Nested layouts are written without one: the theme is the whole spec's.
    """

    items: list[Any]
    theme: Theme | None

    def _layout_dict(self) -> dict[str, Any]:
        raise NotImplementedError

    def _check_theme(self) -> None:
        if self.theme is not None:
            from .theme import validate_theme

            self.theme = validate_theme(self.theme)

    def to_dict(self) -> dict[str, Any]:
        from .theme import with_theme

        return with_theme(self._layout_dict(), *_item_themes(self))

    def opts(self, *, theme: Theme | None = None) -> Any:
        """A copy with ``theme`` merged over this layout's own (the only layout-level option)."""
        from .theme import merge_themes, validate_theme

        layout: Any = type(self)  # HConcat or VConcat, both dataclasses of these two fields
        new = layout(items=list(self.items), theme=self.theme)
        if theme is not None:
            new.theme = merge_themes(self.theme, validate_theme(theme))
        return new


@dataclass
class HConcat(_Layout):
    """Horizontal layout of independent charts. Created by `mark + mark`."""

    items: list[Any] = field(default_factory=list)  # list[Plot | HConcat | VConcat]
    theme: Theme | None = None

    def __post_init__(self) -> None:
        self._check_theme()

    def _layout_dict(self) -> dict[str, Any]:
        return {"hconcat": [_item_to_spec(p) for p in self.items]}

    def to_json(self, **kwargs: Any) -> str:
        return json.dumps(self.to_dict(), **kwargs)

    def _collect_data(self) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for p in self.items:
            result.update(p._collect_data())
        return result

    def _to_full_spec(self) -> tuple[dict[str, Any], dict[str, Any]]:
        return self.to_dict(), self._collect_data()

    def _repr_mimebundle_(self, **kwargs: Any) -> Any:
        from ._display import make_widget

        return make_widget(self)._repr_mimebundle_(**kwargs)

    def __add__(self, other: Any) -> HConcat:
        from .theme import merge_themes

        return HConcat(
            items=self.items + _to_items(other),
            theme=merge_themes(self.theme, _layout_theme(other)),
        )


@dataclass
class VConcat(_Layout):
    """Vertical layout of independent charts."""

    items: list[Any] = field(default_factory=list)  # list[Plot | HConcat | VConcat]
    theme: Theme | None = None

    def __post_init__(self) -> None:
        self._check_theme()

    def _layout_dict(self) -> dict[str, Any]:
        return {"vconcat": [_item_to_spec(p) for p in self.items]}

    def _all_marks(self) -> list[Any]:
        marks: list[Any] = []
        for p in self.items:
            if hasattr(p, '_marks'):
                marks.extend(p._marks)
            elif hasattr(p, '_all_marks'):
                marks.extend(p._all_marks())
        return marks

    def to_json(self, **kwargs: Any) -> str:
        return json.dumps(self.to_dict(), **kwargs)

    def _collect_data(self) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for p in self.items:
            result.update(p._collect_data())
        return result

    def _to_full_spec(self) -> tuple[dict[str, Any], dict[str, Any]]:
        return self.to_dict(), self._collect_data()

    def _repr_mimebundle_(self, **kwargs: Any) -> Any:
        from ._display import make_widget

        return make_widget(self)._repr_mimebundle_(**kwargs)

    def __add__(self, other: Any) -> VConcat:
        from .theme import merge_themes

        return VConcat(
            items=self.items + _to_items(other),
            theme=merge_themes(self.theme, _layout_theme(other)),
        )


def _to_items(obj: Any) -> list[Any]:
    """Convert to list of layout items, preserving nested layouts."""
    from .plot import Plot

    if isinstance(obj, Mark):
        return [Plot(obj)]
    if isinstance(obj, Overlay):
        return [Plot(*obj.marks, **obj._opts)]
    if isinstance(obj, Plot):
        return [obj]
    if isinstance(obj, (HConcat, VConcat)):
        return [obj]
    raise TypeError(f"Cannot convert {type(obj).__name__} to layout item")


def hconcat(*items: Any, theme: Theme | None = None) -> HConcat:
    """Create a horizontal layout from plots, marks, or nested layouts.

    ``theme``: the layout's data colours and font (see ``fj.set_theme``),
    merged over the session's and its charts' themes.
    """
    result: list[Any] = []
    for item in items:
        result.extend(_to_items(item))
    return HConcat(items=result, theme=theme)


def vconcat(*items: Any, theme: Theme | None = None) -> VConcat:
    """Create a vertical layout from plots, marks, or nested layouts.

    ``theme``: as for ``hconcat``.
    """
    result: list[Any] = []
    for item in items:
        result.extend(_to_items(item))
    return VConcat(items=result, theme=theme)
