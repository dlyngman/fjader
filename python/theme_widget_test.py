# /// script
# requires-python = ">=3.13"
# dependencies = [
#     "anywidget>=0.9.21",
#     "fjader",
#     "marimo>=0.20.2",
#     "polars>=1.38.1",
#     "pyzmq>=27.1.0",
# ]
#
# [tool.uv.sources]
# fjader = { path = "." }
# ///

# Themes in a notebook: fj.set_theme, a chart's own theme, a layout's.
#
# Switch the notebook between light and dark (marimo: settings, Display, Theme;
# JupyterLab: Settings, Theme): every chart's colours follow, with no re-run.
#   1. Uncoloured bars: slate in light, light grey in dark (theme color).
#   2. Species: orange, teal, purple in light; the lighter pairs in dark.
#   3. Islands on scheme="brand": dark teal, red, sand in light.
#   4. Body mass on the theme's ramp: near white to teal in light, near black
#      to teal in dark.
#   5. This chart's own theme over the session's: magma ramp, Menlo text.
#   6. A layout with .opts(theme=...): both charts on the Set2 palette.
# Chart text is in Georgia (the session theme's font) except chart 5.

import marimo

__generated_with = "0.26.0"
app = marimo.App(width="full")


@app.cell
def _():
    from pathlib import Path

    import polars as pl

    import fjader.polars as fj

    penguins = pl.read_parquet(Path(__file__).parent / "../static/data/penguins.parquet")
    fj.set_theme(
        color={"light": "#475569", "dark": "#cbd5e1"},
        ordinal={
            "light": ["#e76f51", "#2a9d8f", "#7b2cbf", "#e9c46a"],
            "dark": ["#f4a261", "#8ad1c7", "#c77dff", "#f6e3a1"],
        },
        sequential=[{"light": "#f8fafc", "dark": "#0f172a"}, "#2a9d8f"],
        schemes={
            "brand": [
                {"light": "#264653", "dark": "#a8dadc"},
                {"light": "#e63946", "dark": "#ff8fa3"},
                "#f4a261",
            ]
        },
        # font="Georgia, serif",
        font="Helvetica",
    )
    return fj, penguins


@app.cell
def _(fj, penguins):
    penguins.fj.bar_y(x="island", y=fj.count())


@app.cell
def _(penguins):
    penguins.fj.dot(x="bill_length", y="bill_depth", fill="species")


@app.cell
def _(fj, penguins):
    penguins.fj.bar_y(x="species", y=fj.count(), fill="island", scheme="brand").opts(
        legend=True
    )


@app.cell
def _(penguins):
    penguins.fj.dot(x="bill_length", y="bill_depth", fill="body_mass")


@app.cell
def _(penguins):
    penguins.fj.dot(x="bill_length", y="bill_depth", fill="body_mass").opts(
        theme={"sequential": "magma", "font": "Menlo, monospace"}
    )


@app.cell
def _(fj, penguins):
    (
        penguins.fj.dot(x="bill_length", y="bill_depth", fill="sex")
        + penguins.fj.bar_y(x="island", y=fj.count(), fill="sex")
    ).opts(theme={"ordinal": "set2"})


@app.cell
def _():
    return


if __name__ == "__main__":
    app.run()
