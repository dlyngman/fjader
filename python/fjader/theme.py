"""Data colours and font for charts: a session-wide default and per-chart themes.

A theme sets the colour of marks given none, the palette of categorical fields
and the ramps of numeric ones given no scheme, named schemes usable wherever a
scheme is (``scheme="brand"``), the colours of the NULL category and of the
Other buckets (``null_color``, ``other_color``), and the font of chart text. A
mark's own colour, scheme or range wins over it.

Any colour may be a CSS colour string, ``light-dark()`` and ``var()`` included,
or a ``{"light": ..., "dark": ...}`` pair. Pairs follow the notebook's light or
dark theme (marimo, JupyterLab, Streamlit) with no re-run::

    fj.set_theme(
        color={"light": "#475569", "dark": "#cbd5e1"},
        ordinal={"light": ["#e76f51", "#2a9d8f"], "dark": ["#f4a261", "#8ad1c7"]},
        schemes={"brand": ["#264653", "#e63946", "#f4a261"]},
        font="Georgia, serif",
    )
    fj.plot(fj.dot(...), theme={"sequential": "magma"})  # over the session's

The theme is read when a chart is made into a widget: a chart already shown
keeps the theme it was shown with.
"""

from __future__ import annotations

from typing import Any, TypedDict, Union


class LightDark(TypedDict):
    """A colour for light pages and one for dark pages."""

    light: str
    dark: str


class LightDarkLists(TypedDict):
    """A palette for light pages and one for dark pages, paired by position."""

    light: list[str]
    dark: list[str]


ThemeColor = Union[str, LightDark]
"""A CSS colour, or a light and dark pair."""

ThemePalette = Union[str, list[ThemeColor], LightDarkLists]
"""A scheme's name, a list of colours, or light and dark lists."""


class Theme(TypedDict, total=False):
    """Charts' data colours and font; every part optional.

    Attributes:
        color: Colour of marks given none. Defaults to the first colour of a
            custom ``ordinal`` palette, else fjader's blue.
        ordinal: Palette of categorical fields given no scheme: a scheme's name,
            a list of colours, or ``{"light": [...], "dark": [...]}``.
            Defaults to tableau10.
        sequential: Ramp of numeric fields given no scheme: a scheme's name or
            a list of colour stops. Defaults to viridis.
        diverging: Ramp of diverging fields given no scheme, as ``sequential``.
        schemes: Named palettes, usable as ``scheme="name"``: a categorical
            field takes their colours in turn, a numeric one a ramp through them.
        font: CSS font-family of chart text. Defaults to the page's font.
        nullColor: Colour of the NULL category (missing data). Defaults to the
            page's ``--fjader-null-color``, else fjader's grey. Given as
            ``null_color`` too.
        otherColor: Colour of the Other buckets (a topN's rest) and of
            categories a pinned colour domain leaves out. Defaults to the page's
            ``--fjader-other-color``, else fjader's grey. Given as
            ``other_color`` too.
    """

    color: ThemeColor
    ordinal: ThemePalette
    sequential: Union[str, list[ThemeColor]]
    diverging: Union[str, list[ThemeColor]]
    schemes: dict[str, Union[list[ThemeColor], LightDarkLists]]
    font: str
    nullColor: ThemeColor
    otherColor: ThemeColor


_KEYS = (
    "color", "ordinal", "sequential", "diverging", "schemes", "font", "nullColor", "otherColor",
)
# Python-style names for keys the spec spells in camelCase: read as those.
_ALIASES = {"null_color": "nullColor", "other_color": "otherColor"}

_default: Theme | None = None


def _check_color(value: Any, where: str) -> ThemeColor:
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        if set(value) != {"light", "dark"}:
            raise TypeError(
                f"{where}: a light and dark pair needs exactly the keys 'light' and 'dark', "
                f"got {sorted(value)}"
            )
        light, dark = value["light"], value["dark"]
        if not isinstance(light, str) or not isinstance(dark, str):
            raise TypeError(f"{where}: 'light' and 'dark' must be colour strings")
        return {"light": light, "dark": dark}
    raise TypeError(
        f"{where}: expected a colour string or {{'light': ..., 'dark': ...}}, "
        f"got {type(value).__name__}"
    )


def _check_colors(value: Any, where: str) -> list[ThemeColor]:
    if not isinstance(value, (list, tuple)) or not value:
        raise TypeError(f"{where}: expected a non-empty list of colours")
    return [_check_color(c, f"{where}[{i}]") for i, c in enumerate(value)]


def _check_palette(value: Any, where: str, *, named: bool) -> Any:
    """A palette: a name (if `named`), a list of colours, or light and dark lists."""
    if isinstance(value, str):
        if named:
            return value
        raise TypeError(f"{where}: expected a list of colours, not a scheme name")
    if isinstance(value, dict):
        if set(value) != {"light", "dark"}:
            raise TypeError(
                f"{where}: light and dark lists need exactly the keys 'light' and 'dark', "
                f"got {sorted(value)}"
            )
        lists = {}
        for side in ("light", "dark"):
            colors = value[side]
            if not isinstance(colors, (list, tuple)) or not colors:
                raise TypeError(f"{where}['{side}']: expected a non-empty list of colours")
            if not all(isinstance(c, str) for c in colors):
                raise TypeError(f"{where}['{side}']: colours must be strings")
            lists[side] = list(colors)
        return lists
    return _check_colors(value, where)


def _check_ramp(value: Any, where: str) -> Any:
    return value if isinstance(value, str) else _check_colors(value, where)


def validate_theme(theme: Any, where: str = "theme") -> Theme:
    """`theme` checked and normalized (tuples as lists), or a TypeError naming what is wrong."""
    if not isinstance(theme, dict):
        raise TypeError(f"{where}: expected a dict, got {type(theme).__name__}")
    unknown = set(theme) - set(_KEYS) - set(_ALIASES)
    if unknown:
        raise TypeError(
            f"{where}: unknown key(s) {', '.join(sorted(unknown))}; expected {', '.join(_KEYS)}"
        )
    out: dict[str, Any] = {}
    for given, value in theme.items():
        if value is None:
            continue
        at = f"{where}['{given}']"
        key = _ALIASES.get(given, given)
        if key in ("color", "nullColor", "otherColor"):
            out[key] = _check_color(value, at)
        elif key == "ordinal":
            out[key] = _check_palette(value, at, named=True)
        elif key in ("sequential", "diverging"):
            out[key] = _check_ramp(value, at)
        elif key == "schemes":
            if not isinstance(value, dict):
                raise TypeError(f"{at}: expected a dict of named palettes")
            schemes = {}
            for name, palette in value.items():
                if not isinstance(name, str):
                    raise TypeError(f"{at}: scheme names must be strings")
                schemes[name] = _check_palette(palette, f"{at}['{name}']", named=False)
            out[key] = schemes
        elif key == "font":
            if not isinstance(value, str):
                raise TypeError(f"{at}: expected a CSS font-family string")
            out[key] = value
    return out  # type: ignore[return-value]


def merge_themes(*themes: Theme | None) -> Theme | None:
    """Later themes over earlier ones, part by part; `schemes` merged by name. None if all empty."""
    out: dict[str, Any] = {}
    for theme in themes:
        if not theme:
            continue
        parts: dict[str, Any] = dict(theme)
        for key, value in parts.items():
            if key == "schemes":
                out["schemes"] = {**out.get("schemes", {}), **value}
            else:
                out[key] = value
    return out or None  # type: ignore[return-value]


def set_theme(theme: Theme | None = None, /, **parts: Any) -> None:
    """Set the session's default theme, replacing any earlier one.

    Pass a theme dict, its parts as keywords, or both (keywords win)::

        fj.set_theme(ordinal=["#e76f51", "#2a9d8f", "#7b2cbf"], font="Georgia, serif")

    Charts' own themes (``fj.plot(..., theme=...)``) are merged over it.
    """
    global _default
    if theme is not None and not isinstance(theme, dict):
        raise TypeError(f"theme: expected a dict, got {type(theme).__name__}")
    combined: dict[str, Any] = dict(theme) if theme else {}
    combined.update(parts)
    _default = validate_theme(combined) or None


def get_theme() -> Theme | None:
    """The session's default theme, or None."""
    return _default


def reset_theme() -> None:
    """Clear the session's default theme: charts draw with fjader's defaults."""
    global _default
    _default = None


def with_theme(spec: dict[str, Any], *own: Theme | None) -> dict[str, Any]:
    """`spec` with the session theme and `own` (later wins) as its ``theme``, if any."""
    theme = merge_themes(_default, *own)
    if theme:
        spec["theme"] = theme
    return spec
