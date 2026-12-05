"""Tests for fj.from_spec() — rendering from raw JSON specs."""

import json

import pytest

import fjader as fj


def _frame(data):
    """A polars DataFrame if polars is installed, else pandas; skip without either."""
    try:
        import polars as pl

        return pl.DataFrame(data)
    except ImportError:
        pass
    try:
        import pandas as pd

        return pd.DataFrame(data)
    except ImportError:
        pytest.skip("needs polars or pandas")


class TestFromSpecBasic:
    def test_bare_plot_spec_wrapped(self):
        """A bare PlotSpec (no 'plot' key) gets wrapped automatically."""
        chart = fj.from_spec({
            "marks": [{"mark": "dot", "table": "t", "x": "a", "y": "b"}]
        })
        spec = chart.to_dict()
        assert "plot" in spec
        assert spec["plot"]["marks"][0]["mark"] == "dot"

    def test_full_spec_passthrough(self):
        """A full FjaderSpec passes through unchanged."""
        original = {
            "plot": {
                "marks": [{"mark": "barY", "table": "t", "x": "x", "y": "count()"}],
                "width": 600,
            }
        }
        chart = fj.from_spec(original)
        spec = chart.to_dict()
        assert spec["plot"]["width"] == 600
        assert spec["plot"]["marks"][0]["mark"] == "barY"

    def test_hconcat_passthrough(self):
        """hconcat specs pass through without wrapping."""
        original = {
            "hconcat": [
                {"marks": [{"mark": "dot", "table": "t", "x": "a", "y": "b"}]},
                {"marks": [{"mark": "line", "table": "t", "x": "a", "y": "b"}]},
            ]
        }
        chart = fj.from_spec(original)
        spec = chart.to_dict()
        assert "hconcat" in spec
        assert len(spec["hconcat"]) == 2

    def test_vconcat_passthrough(self):
        """vconcat specs pass through without wrapping."""
        original = {
            "vconcat": [
                {"marks": [{"mark": "dot", "table": "t", "x": "a", "y": "b"}]},
            ]
        }
        chart = fj.from_spec(original)
        assert "vconcat" in chart.to_dict()

    def test_json_string_input(self):
        """Accepts a JSON string instead of a dict."""
        raw = json.dumps({
            "marks": [{"mark": "dot", "table": "t", "x": "a", "y": "b"}]
        })
        chart = fj.from_spec(raw)
        spec = chart.to_dict()
        assert "plot" in spec
        assert spec["plot"]["marks"][0]["x"] == "a"

    def test_to_json(self):
        """to_json produces valid JSON."""
        chart = fj.from_spec({
            "marks": [{"mark": "dot", "table": "t", "x": "a", "y": "b"}]
        })
        result = json.loads(chart.to_json())
        assert "plot" in result


class TestFromSpecWithData:
    def test_dataframe_table_rewriting(self):
        """DataFrames get hashed names and mark table refs are rewritten."""
        pytest.importorskip("pyarrow")

        df = _frame({"x": [1, 2, 3], "y": [4, 5, 6]})

        chart = fj.from_spec(
            {"marks": [{"mark": "dot", "table": "mydata", "x": "x", "y": "y"}]},
            data={"mydata": df},
        )
        spec = chart.to_dict()
        # Table ref should be rewritten to hashed name
        table_name = spec["plot"]["marks"][0]["table"]
        assert table_name.startswith("_df_")
        assert table_name != "mydata"

    def test_nested_layout_table_rewriting(self):
        """A plot inside a nested layout has its table refs rewritten too."""
        pytest.importorskip("pyarrow")

        df = _frame({"x": [1, 2, 3], "y": [4, 5, 6]})
        dot = {"marks": [{"mark": "dot", "table": "mydata", "x": "x", "y": "y"}]}
        chart = fj.from_spec(
            {"vconcat": [dict(dot), {"hconcat": [dict(dot), dict(dot)]}]},
            data={"mydata": df},
        )
        spec = chart.to_dict()
        tables = [spec["vconcat"][0]["marks"][0]["table"]] + [
            plot["marks"][0]["table"] for plot in spec["vconcat"][1]["hconcat"]
        ]
        assert all(name.startswith("_df_") for name in tables)

    def test_caller_spec_is_not_mutated(self):
        """The dict passed in keeps its table names: it can be rendered again."""
        pytest.importorskip("pyarrow")

        df = _frame({"x": [1, 2, 3], "y": [4, 5, 6]})
        source = {"marks": [{"mark": "dot", "table": "mydata", "x": "x", "y": "y"}]}
        first = fj.from_spec(source, data={"mydata": df})
        assert source["marks"][0]["table"] == "mydata"
        second = fj.from_spec(source, data={"mydata": df})
        assert (
            second.to_dict()["plot"]["marks"][0]["table"]
            == first.to_dict()["plot"]["marks"][0]["table"]
        )

    def test_to_full_spec_returns_snapshots(self):
        """_to_full_spec returns each table's snapshot, keyed by its hashed name."""
        pytest.importorskip("pyarrow")

        df = _frame({"a": [1]})

        chart = fj.from_spec(
            {"marks": [{"mark": "dot", "table": "t", "x": "a", "y": "a"}]},
            data={"t": df},
        )
        _spec_dict, tables = chart._to_full_spec()
        assert len(tables) == 1
        key, table = next(iter(tables.items()))
        assert key.startswith("_df_")
        assert key == table.name
        assert table.ipc

    def test_no_data_empty_dataframes(self):
        """Without data kwarg, dataframes dict is empty."""
        chart = fj.from_spec({
            "marks": [{"mark": "dot", "table": "t", "x": "a", "y": "b"}]
        })
        _, dataframes = chart._to_full_spec()
        assert dataframes == {}

    def test_file_data_in_spec_preserved(self):
        """File-based data sources in spec.data are preserved as-is."""
        chart = fj.from_spec({
            "data": {"flights": {"url": "flights.parquet", "type": "parquet"}},
            "plot": {
                "marks": [{"mark": "barY", "table": "flights", "x": "carrier", "y": "count()"}]
            }
        })
        spec = chart.to_dict()
        assert spec["data"]["flights"]["url"] == "flights.parquet"
        # Table ref unchanged since no DataFrame was provided for "flights"
        assert spec["plot"]["marks"][0]["table"] == "flights"


class TestFromSpecDisplayProtocol:
    def test_implements_displayable(self):
        """SpecPlot satisfies the Displayable protocol."""
        from fjader._display import Displayable

        chart = fj.from_spec({"marks": [{"mark": "dot", "table": "t", "x": "a", "y": "b"}]})
        assert isinstance(chart, Displayable)


class TestDefaultHeights:
    """The heights a widget gives its plots, and its own (``_inject_default_height``)."""

    def _inject(self, spec):
        from fjader._display import _LAYOUT_GAP, _inject_default_height

        _inject_default_height(spec, 400)
        return spec, _LAYOUT_GAP

    def test_plot(self):
        spec, _ = self._inject({"plot": {"marks": []}})
        assert spec["plot"]["height"] == 400
        assert spec["_containerHeight"] == 400

    def test_vconcat_sums_with_gaps(self):
        spec, gap = self._inject({"vconcat": [{"marks": []}, {"marks": [], "height": 200}]})
        assert spec["_containerHeight"] == 600 + gap

    def test_nested_layout(self):
        """A row of two under a plot: each plot gets a height, the row is its tallest."""
        spec, gap = self._inject(
            {"vconcat": [{"marks": []}, {"hconcat": [{"marks": []}, {"marks": [], "height": 250}]}]}
        )
        row = spec["vconcat"][1]
        assert "height" not in row
        assert [plot["height"] for plot in row["hconcat"]] == [400, 250]
        assert spec["_containerHeight"] == 400 + 400 + gap
