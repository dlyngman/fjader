from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, ClassVar

from ._base import Mark

if TYPE_CHECKING:
    from ..fields import ColorChannel, FieldSpec
    from .._types import ScaleType


@dataclass
class DotMark(Mark):
    _mark_type: ClassVar[str] = "dot"

    x: FieldSpec | None = None
    y: FieldSpec | None = None
    fill: ColorChannel | None = None
    opacity: float | None = None
    r: float | FieldSpec | None = None
    radius_range: list[float] | tuple[float, float] | None = None
    # One dot an entity (a country), travelling as the filter changes.
    by: str | None = None
    # Spread over their band: 0.6 of it, or the part given.
    jitter: bool | float | None = None
    # In their group's part of the band: by the fill's field (True), or another.
    group: bool | FieldSpec | None = None
    preferred_x_scale_type: ScaleType | None = None
    preferred_y_scale_type: ScaleType | None = None
