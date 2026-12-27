"""Marks that are a recipe of others: violins and box plots.

They make no spec type of their own: a violin is an area mark over bins, a box
plot three marks in one chart.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Literal

from ..fields import BinField, ColorField, bin as _bin, max_, median, min_, quantile
from ..transforms import kde
from .area import AreaXMark, AreaYMark
from .bar import BarXMark, BarYMark
from .rule import RuleXMark, RuleYMark, TickXMark, TickYMark

if TYPE_CHECKING:
    from .._types import ColorScheme, DomainConfig
    from ..fields import ColorChannel, FieldSpec
    from ..layout import Overlay
    from ..transforms._base import TransformSpec

# A median's colour: apart from any box, on a light page and a dark one.
_MEDIAN = "light-dark(#111, #fff)"


def _binned(value: Any, name: str) -> Any:
    """``value`` in bins, unless it is: a column's name, or ``fj.bin(...)`` as given."""
    if isinstance(value, (BinField, dict)):
        return value
    if not isinstance(value, str):
        raise TypeError(f"{name}() takes a column's name or fj.bin(...) for its values; got {value!r}")
    return value if value.replace(" ", "").startswith("bin(") else _bin(value)


def violin_y(
    *,
    data: Any = None,
    table: str | None = None,
    x: FieldSpec | None = None,
    y: str | BinField | None = None,
    fill: ColorChannel | None = None,
    side: Literal["both", "split", "left", "right"] | None = None,
    group: bool | FieldSpec | None = None,
    spread: FieldSpec | None = None,
    transforms: list[TransformSpec] | None = None,
    **props: Any,
) -> AreaXMark:
    """Vertical violins: a smooth curve for each category of ``x``, across its band.

    ::

        fj.violin_y(data=df, x="species", y="body_mass", fill="species")
        fj.violin_y(data=df, x="species", y="body_mass", fill="sex", side="split", nulls="drop")

    It is ``fj.area_x`` over ``fj.bin(y)``, smoothed by ``fj.kde()``.

    Args:
        data: DataFrame.
        table: Table name in DuckDB, instead of ``data``.
        x: The category: a violin each.
        y: The values: a column, put in bins; or ``fj.bin(...)`` for bins of your own.
        fill: Fill color — column name for color scale; ``fj.colors()`` for explicit colours.
        side: ``'both'`` ways from the middle of the band (the default), one half (``'left'``,
            ``'right'``), or ``'split'``: two groups back to back, by ``group``, else ``fill``.
        group: Side by side in their band: ``True`` by the field of ``fill``, or another field.
        spread: How wide it is at each bin: a count unless this names another measure.
        transforms: In place of ``[fj.kde()]``; ``[]`` draws it unsmoothed.
        **props: Any other of ``fj.area_x``.
    """
    return AreaXMark(
        data=data, table=table, x=x, y=_binned(y, "violin_y"), fill=fill, side=side, group=group,
        spread=spread, transforms=[kde()] if transforms is None else transforms, **props,
    )


def violin_x(
    *,
    data: Any = None,
    table: str | None = None,
    x: str | BinField | None = None,
    y: FieldSpec | None = None,
    fill: ColorChannel | None = None,
    side: Literal["both", "split", "top", "bottom"] | None = None,
    group: bool | FieldSpec | None = None,
    spread: FieldSpec | None = None,
    transforms: list[TransformSpec] | None = None,
    **props: Any,
) -> AreaYMark:
    """Horizontal violins: a smooth curve for each category of ``y``, across its band.

    ``fj.violin_x(data=df, x="body_mass", y="species", fill="species")``. It is
    ``fj.area_y`` over ``fj.bin(x)``, smoothed by ``fj.kde()``; see ``fj.violin_y``.
    One half is ``side="top"`` or ``side="bottom"``.
    """
    return AreaYMark(
        data=data, table=table, x=_binned(x, "violin_x"), y=y, fill=fill, side=side, group=group,
        spread=spread, transforms=[kde()] if transforms is None else transforms, **props,
    )


def _box(
    value: Any, name: str, band: str, axis: str, marks: tuple[Any, Any, Any],
    category: Any, fill: Any, scheme: Any, group: Any, opacity: Any,
    paddings: dict[str, Any], shared: dict[str, Any],
) -> Overlay:
    from ..layout import Overlay

    if not isinstance(value, str):
        raise TypeError(f"{name}() takes a column's name for its values; got {value!r}")
    rule, bar, tick = marks
    # The median is of one colour, which names no field: it is told the box's.
    field = fill.field if isinstance(fill, ColorField) else fill
    median_group = field if group is True and field is not None else group
    colour = {"scheme": scheme, "group": group}
    return Overlay(marks=[
        rule(**shared, **{band: category, f"{axis}1": min_(value), f"{axis}2": max_(value)}, stroke=fill, **colour),
        bar(
            **shared,
            **{band: category, f"{axis}1": quantile(value, 0.25), f"{axis}2": quantile(value, 0.75)},
            fill=fill, opacity=opacity, **colour, **paddings,
        ),
        tick(**shared, **{band: category, axis: median(value)}, stroke=_MEDIAN, group=median_group),
    ])


def box_y(
    *,
    data: Any = None,
    table: str | None = None,
    x: FieldSpec | None = None,
    y: str | None = None,
    fill: ColorChannel | None = None,
    scheme: ColorScheme | str | None = None,
    group: bool | FieldSpec | None = None,
    opacity: float | None = None,
    padding: float | None = None,
    padding_inner: float | None = None,
    padding_outer: float | None = None,
    selection: str | None = None,
    selection_response: Literal["auto", "filter", "ignore"] | None = None,
    nulls: Literal["keep", "drop"] | None = None,
    holds_entrance: bool | None = None,
    transforms: list[TransformSpec] | None = None,
    domain: DomainConfig | None = None,
    tooltip: bool | dict[str, bool] | None = None,
) -> Overlay:
    """Vertical box plots: for each category of ``x``, the quartiles of ``y``.

    A box from the first quartile to the third, a line at the median, and whiskers
    to the smallest and largest value::

        fj.box_y(data=df, x="species", y="body_mass", fill="species")
        fj.box_y(data=df, x="species", y="body_mass", fill="sex", group=True)

    It is three marks in one chart, and combines with others by ``*``:
    ``fj.rule_x``, ``fj.bar_y`` and ``fj.tick_y``. Write those for other whiskers, a
    median in another colour, a sort, or a tooltip of your own.

    Args:
        data: DataFrame.
        table: Table name in DuckDB, instead of ``data``.
        x: The category: a box each.
        y: The values: a column's name.
        fill: The box's colour and its whiskers' — column name for color scale; ``fj.colors()``
            for explicit colours.
        scheme: Color scheme name, or one of the theme's ``schemes``.
        group: Side by side in their band: ``True`` by the field of ``fill``, or another field.
        opacity: The box's opacity (0–1).
        padding: Space between bands and at their ends, as a part of a step.
        padding_inner: Between bands alone.
        padding_outer: At the ends alone.
        selection: Selection parameter name for linked interactors.
        selection_response: "filter", "auto" (default) or "ignore"; see ``fj.bar_y``.
        nulls: "drop" leaves out rows whose category is NULL; "keep" (default) draws them.
        holds_entrance: Whether the chart's entrance waits for its first data.
        transforms: List of transforms, for each of the three.
        domain: Explicit category order for band scales.
        tooltip: Enable tooltip on hover.
    """
    return _box(
        y, "box_y", "x", "y", (RuleXMark, BarYMark, TickYMark), x, fill, scheme, group, opacity,
        {"padding": padding, "padding_inner": padding_inner, "padding_outer": padding_outer},
        {
            "data": data, "table": table, "selection": selection,
            "selection_response": selection_response, "nulls": nulls,
            "holds_entrance": holds_entrance, "transforms": transforms, "domain": domain,
            "tooltip": tooltip,
        },
    )


def box_x(
    *,
    data: Any = None,
    table: str | None = None,
    x: str | None = None,
    y: FieldSpec | None = None,
    fill: ColorChannel | None = None,
    scheme: ColorScheme | str | None = None,
    group: bool | FieldSpec | None = None,
    opacity: float | None = None,
    padding: float | None = None,
    padding_inner: float | None = None,
    padding_outer: float | None = None,
    selection: str | None = None,
    selection_response: Literal["auto", "filter", "ignore"] | None = None,
    nulls: Literal["keep", "drop"] | None = None,
    holds_entrance: bool | None = None,
    transforms: list[TransformSpec] | None = None,
    domain: DomainConfig | None = None,
    tooltip: bool | dict[str, bool] | None = None,
) -> Overlay:
    """Horizontal box plots: for each category of ``y``, the quartiles of ``x``.

    ``fj.box_x(data=df, x="body_mass", y="species", fill="species")``: ``fj.rule_y``,
    ``fj.bar_x`` and ``fj.tick_x`` in one chart. See ``fj.box_y`` for its parameters.
    """
    return _box(
        x, "box_x", "y", "x", (RuleYMark, BarXMark, TickXMark), y, fill, scheme, group, opacity,
        {"padding": padding, "padding_inner": padding_inner, "padding_outer": padding_outer},
        {
            "data": data, "table": table, "selection": selection,
            "selection_response": selection_response, "nulls": nulls,
            "holds_entrance": holds_entrance, "transforms": transforms, "domain": domain,
            "tooltip": tooltip,
        },
    )
