"""Tests for the .fj DataFrame accessor."""

import inspect

import pytest

import fjader as fj
from fjader import marks
from fjader._accessor import FjaderAccessor

#: Every mark function the library has, from the library.
MARKS = sorted(
    name for name, value in vars(marks).items()
    if inspect.isfunction(value) and value.__module__ == marks.__name__ and name[0] != "_"
)


def test_every_mark_is_on_the_accessor():
    """Needs no DataFrame library, so it runs everywhere."""
    assert "tick_y" in MARKS
    assert [name for name in MARKS if not hasattr(FjaderAccessor, name)] == []


class TestAccessorPolars:
    @pytest.fixture()
    def df(self):
        pl = pytest.importorskip("polars")
        import fjader.polars  # noqa: F401 — registers accessor

        return pl.DataFrame({"a": [1, 2, 3], "b": [4, 5, 6], "c": ["x", "y", "z"]})

    def test_returns_widget(self, df):
        w = df.fj.dot(x="a", y="b", fill="c")
        from fjader._widget import FjaderWidget

        assert isinstance(w, FjaderWidget)

    def test_widget_has_source(self, df):
        w = df.fj.dot(x="a", y="b")
        assert w._source is not None

    def test_all_mark_types(self, df):
        from fjader._widget import FjaderWidget

        for method in MARKS:
            kwargs = {"x": "a", "y": "b"}
            if method == "text":
                kwargs["text"] = "c"
            w = getattr(df.fj, method)(**kwargs)
            assert isinstance(w, FjaderWidget), f"{method} didn't return widget"

    def test_rejects_data_kwarg(self, df):
        with pytest.raises(TypeError, match="Cannot pass 'data'"):
            df.fj.dot(data=df, x="a", y="b")

    def test_rejects_table_kwarg(self, df):
        with pytest.raises(TypeError, match="Cannot pass 'table'"):
            df.fj.dot(table="foo", x="a", y="b")

    def test_box_plot_with_a_reference_line(self, df):
        w = (
            df.fj.rule_x(x="c", y1=fj.min_("a"), y2=fj.max_("a"))
            * df.fj.bar_y(x="c", y1=fj.quantile("a", 0.25), y2=fj.quantile("a", 0.75))
            * df.fj.tick_y(x="c", y=fj.median("a"))
            * df.fj.rule_y(y=2)
        )
        whiskers, box, tick, line = w._source.to_dict()["plot"]["marks"]
        assert whiskers["table"] == box["table"] == tick["table"]
        # One line at 2, not one for each row of the DataFrame.
        assert line == {"mark": "ruleY", "y": 2}

    def test_a_rule_rejects_data_too(self, df):
        with pytest.raises(TypeError, match="Cannot pass 'data'"):
            df.fj.rule_y(data=df, y=0)

    def test_composition_overlay(self, df):
        from fjader._widget import FjaderWidget

        w = df.fj.dot(x="a", y="b") * df.fj.line(x="a", y="b")
        assert isinstance(w, FjaderWidget)

    def test_composition_layout(self, df):
        from fjader._widget import FjaderWidget

        w = df.fj.dot(x="a", y="b") + df.fj.bar_y(x="c", y=fj.count())
        assert isinstance(w, FjaderWidget)

    def test_opts(self, df):
        from fjader._widget import FjaderWidget

        w = df.fj.dot(x="a", y="b").opts(width=800)
        assert isinstance(w, FjaderWidget)

    def test_same_df_deduplicates(self, df):
        """Two accessor calls on the same df share the same table name."""
        w1 = df.fj.dot(x="a", y="b")
        w2 = df.fj.line(x="a", y="b")
        assert w1._source.table == w2._source.table


class TestAccessorPandas:
    @pytest.fixture()
    def df(self):
        pd = pytest.importorskip("pandas")
        pytest.importorskip("pyarrow")
        import fjader.pandas  # noqa: F401 — registers accessor

        return pd.DataFrame({"a": [1, 2, 3], "b": [4, 5, 6], "c": ["x", "y", "z"]})

    def test_returns_widget(self, df):
        from fjader._widget import FjaderWidget

        w = df.fj.dot(x="a", y="b", fill="c")
        assert isinstance(w, FjaderWidget)

    def test_rejects_data_kwarg(self, df):
        with pytest.raises(TypeError, match="Cannot pass 'data'"):
            df.fj.dot(data=df, x="a", y="b")

    def test_composition(self, df):
        from fjader._widget import FjaderWidget

        w = df.fj.dot(x="a", y="b") * df.fj.line(x="a", y="b")
        assert isinstance(w, FjaderWidget)
