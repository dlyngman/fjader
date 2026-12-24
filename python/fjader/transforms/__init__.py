"""Transform factory functions matching the JS transform API."""

from __future__ import annotations

from typing import TYPE_CHECKING, Literal

from .js import (
    KdeTransform,
    NormalizeTransform,
    StackXTransform,
    StackYTransform,
    TopNTransform,
)
from .sql import FilterTransform, HavingTransform, LimitTransform, OrderByTransform

if TYPE_CHECKING:
    from .._types import StackOffset
    from ._base import TransformSpec  # noqa: F401


def filter(condition: str) -> FilterTransform:
    """SQL WHERE filter. Condition is raw SQL."""
    return FilterTransform(condition=condition)


def having(condition: str) -> HavingTransform:
    """SQL HAVING filter. Condition is raw SQL."""
    return HavingTransform(condition=condition)


def limit(n: int) -> LimitTransform:
    return LimitTransform(value=n)


def orderby(*fields: str) -> OrderByTransform:
    return OrderByTransform(_fields=fields)


def topN(n: int, *, by: str | None = None, include_others: bool | None = None) -> TopNTransform:
    return TopNTransform(n=n, by=by, include_others=include_others)


def stack_y(*, offset: StackOffset | None = None) -> StackYTransform:
    return StackYTransform(offset=offset)


def stack_x(*, offset: StackOffset | None = None) -> StackXTransform:
    return StackXTransform(offset=offset)


def normalize() -> NormalizeTransform:
    return NormalizeTransform()


def kde(
    *,
    bandwidth: float | None = None,
    stat: Literal["density", "rate", "count"] | None = None,
    common: bool | None = None,
    boundary: Literal["reflect", "zero"] | None = None,
    adjust: float | None = None,
    binning: Literal["linear", "simple"] | None = None,
) -> KdeTransform:
    """A kernel density estimate along a binned axis (a binned line or area).

    Args:
        bandwidth: The kernel's standard deviation, in the binned axis's data
            units. Default: Silverman's rule, per series; over a
            ``sum(w)`` by how many rows the weights are worth, whatever w's unit.
        stat: ``"density"`` (default, area 1), ``"rate"`` (per unit of the
            axis) or ``"count"`` (per bin, for a curve on a histogram's axis).
        common: For a density: ``True``, one total for a facet's series, so
            they add up to 1; ``False``, each series area 1. Default: ``True``
            where a stack or a normalize follows, ``False`` where the series
            overlay.
        boundary: ``"reflect"`` (default) or ``"zero"`` past the grid's ends.
        adjust: A factor on the bandwidth (default 1); the chart's command
            palette and Shift+scroll scrub it.
        binning: ``"linear"`` (default, where the value is a count or a sum)
            or ``"simple"``.
    """
    return KdeTransform(
        bandwidth=bandwidth,
        stat=stat,
        common=common,
        boundary=boundary,
        adjust=adjust,
        binning=binning,
    )
