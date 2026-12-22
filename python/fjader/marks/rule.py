from __future__ import annotations

import math
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, ClassVar

from ._base import Mark

if TYPE_CHECKING:
    from ..fields import ColorChannel, FieldSpec


class _RuleMark(Mark):
    """A rule at a number needs no data; one a row does."""

    _position: ClassVar[str]

    def __post_init__(self) -> None:
        super().__post_init__()
        position: Any = getattr(self, self._position)
        constant = (
            isinstance(position, (int, float))
            and not isinstance(position, bool)
            and math.isfinite(position)
        )
        if self.table is None and not constant:
            raise ValueError(
                f"rule_{self._position}() without data takes a number for {self._position}, "
                f"as {self._position}=0; got {position!r}. For one rule a row, pass data= or table=."
            )


@dataclass
class RuleXMark(_RuleMark):
    _mark_type: ClassVar[str] = "ruleX"
    _position: ClassVar[str] = "x"

    x: FieldSpec | float | None = None
    y: FieldSpec | None = None
    y1: FieldSpec | float | None = None
    y2: FieldSpec | float | None = None
    stroke: ColorChannel | None = None
    group: bool | FieldSpec | None = None
    stroke_width: float | None = None
    opacity: float | None = None


@dataclass
class RuleYMark(_RuleMark):
    _mark_type: ClassVar[str] = "ruleY"
    _position: ClassVar[str] = "y"

    y: FieldSpec | float | None = None
    x: FieldSpec | None = None
    x1: FieldSpec | float | None = None
    x2: FieldSpec | float | None = None
    stroke: ColorChannel | None = None
    group: bool | FieldSpec | None = None
    stroke_width: float | None = None
    opacity: float | None = None


@dataclass
class TickXMark(Mark):
    _mark_type: ClassVar[str] = "tickX"

    x: FieldSpec | None = None
    y: FieldSpec | None = None
    width: float | None = None
    stroke: ColorChannel | None = None
    group: bool | FieldSpec | None = None
    stroke_width: float | None = None
    opacity: float | None = None


@dataclass
class TickYMark(Mark):
    _mark_type: ClassVar[str] = "tickY"

    x: FieldSpec | None = None
    y: FieldSpec | None = None
    width: float | None = None
    stroke: ColorChannel | None = None
    group: bool | FieldSpec | None = None
    stroke_width: float | None = None
    opacity: float | None = None
