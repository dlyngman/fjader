from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, ClassVar, Literal

from ._base import Mark

if TYPE_CHECKING:
    from ..fields import ColorChannel, FieldSpec
    from .._types import CurveType, ScaleType


@dataclass
class AreaYMark(Mark):
    _mark_type: ClassVar[str] = "areaY"

    x: FieldSpec | None = None
    y: FieldSpec | None = None
    y1: FieldSpec | None = None
    y2: FieldSpec | None = None
    fill: ColorChannel | None = None
    stack: bool | None = None
    spread: FieldSpec | None = None
    """How wide a violin is at each bin, with a category on the value axis (default a count)."""
    mirror: bool | Literal["split"] | None = None
    side: Literal["top", "bottom"] | None = None
    # A violin's curves side by side in the band: by the fill's field (True), or another.
    group: bool | FieldSpec | None = None
    by: FieldSpec | None = None
    """One path per value of this column or expression (overrides the implicit grouping by fill)."""
    fill_opacity: float | None = None
    stroke: str | None = None
    """CSS color for area outline (e.g. ``'#333'``, ``'steelblue'``). Not data-driven."""
    stroke_width: float | None = None
    dot_radius: float | None = None
    auto_dots: bool | None = None
    curve: CurveType | None = None
    preferred_x_scale_type: ScaleType | None = None
    preferred_y_scale_type: ScaleType | None = None


@dataclass
class AreaXMark(Mark):
    _mark_type: ClassVar[str] = "areaX"

    y: FieldSpec | None = None
    x: FieldSpec | None = None
    x1: FieldSpec | None = None
    x2: FieldSpec | None = None
    fill: ColorChannel | None = None
    stack: bool | None = None
    spread: FieldSpec | None = None
    """How wide a violin is at each bin, with a category on the value axis (default a count)."""
    mirror: bool | Literal["split"] | None = None
    side: Literal["left", "right"] | None = None
    # A violin's curves side by side in the band: by the fill's field (True), or another.
    group: bool | FieldSpec | None = None
    by: FieldSpec | None = None
    """One path per value of this column or expression (overrides the implicit grouping by fill)."""
    fill_opacity: float | None = None
    stroke: str | None = None
    """CSS color for area outline (e.g. ``'#333'``, ``'steelblue'``). Not data-driven."""
    stroke_width: float | None = None
    dot_radius: float | None = None
    auto_dots: bool | None = None
    curve: CurveType | None = None
    preferred_x_scale_type: ScaleType | None = None
    preferred_y_scale_type: ScaleType | None = None
