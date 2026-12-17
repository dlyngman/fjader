"""JS transform specs: topN, stackY, stackX, normalize, dodge, kde."""

from __future__ import annotations

from dataclasses import dataclass
from typing import ClassVar, Literal

from .._types import StackOffset
from ._base import TransformSpec


@dataclass(frozen=True)
class TopNTransform(TransformSpec):
    _transform_type: ClassVar[str] = "topN"
    n: int = 0
    by: str | None = None
    include_others: bool | None = None


@dataclass(frozen=True)
class StackYTransform(TransformSpec):
    _transform_type: ClassVar[str] = "stackY"
    offset: StackOffset | None = None


@dataclass(frozen=True)
class StackXTransform(TransformSpec):
    _transform_type: ClassVar[str] = "stackX"
    offset: StackOffset | None = None


@dataclass(frozen=True)
class NormalizeTransform(TransformSpec):
    _transform_type: ClassVar[str] = "normalize"


@dataclass(frozen=True)
class DodgeTransform(TransformSpec):
    _transform_type: ClassVar[str] = "dodge"
    bandwidth: float | None = None


@dataclass(frozen=True)
class KdeTransform(TransformSpec):
    _transform_type: ClassVar[str] = "kde"
    bandwidth: float | None = None
    stat: Literal["density", "rate", "count"] | None = None
    common: bool | None = None
    boundary: Literal["reflect", "zero"] | None = None
    adjust: float | None = None
    binning: Literal["linear", "simple"] | None = None
