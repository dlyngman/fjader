"""Tests for FieldSpec helpers."""

import re

import pytest

import fjader as fj
from fjader.fields import WindowField


class TestAggregateFields:
    def test_count(self):
        assert fj.count().to_dict() == {"aggregate": "count"}

    def test_sum(self):
        assert fj.sum("revenue").to_dict() == {"aggregate": "sum", "field": "revenue"}

    def test_avg(self):
        assert fj.avg("score").to_dict() == {"aggregate": "avg", "field": "score"}

    def test_min(self):
        assert fj.min_("price").to_dict() == {"aggregate": "min", "field": "price"}

    def test_max(self):
        assert fj.max_("price").to_dict() == {"aggregate": "max", "field": "price"}

    def test_median(self):
        assert fj.median("age").to_dict() == {"aggregate": "median", "field": "age"}

    def test_quantile(self):
        assert fj.quantile("age", 0.25).to_dict() == {
            "aggregate": "quantile", "field": "age", "p": 0.25,
        }
        assert fj.quantile("age", 0).to_dict()["p"] == 0

    @pytest.mark.parametrize("p", [-0.1, 1.5, 25, "0.5", True, float("nan")])
    def test_quantile_out_of_range(self, p):
        with pytest.raises(ValueError, match="0 to 1"):
            fj.quantile("age", p)


class TestBinField:
    def test_bin_no_steps(self):
        assert fj.bin("bill_length").to_dict() == {"bin": "bill_length"}

    def test_bin_with_steps(self):
        assert fj.bin("bill_length", steps=30).to_dict() == {"bin": "bill_length", "steps": 30}


class TestWindowField:
    def test_window_basic(self):
        w = fj.window("avg", "value", order_by="date", frame=[-10, 0])
        assert w.to_dict() == {
            "window": "avg",
            "field": "value",
            "orderBy": "date",
            "frame": [-10, 0],
        }

    def test_window_with_partition(self):
        w = fj.window("sum", "revenue", order_by="ts", partition_by="region", frame=[-5, 5])
        assert w.to_dict() == {
            "window": "sum",
            "field": "revenue",
            "orderBy": "ts",
            "partitionBy": "region",
            "frame": [-5, 5],
        }

    def test_window_count_no_field(self):
        w = fj.window("count", order_by="date", frame=[-3, 0])
        assert w.to_dict() == {
            "window": "count",
            "orderBy": "date",
            "frame": [-3, 0],
        }

    def test_window_minimal(self):
        """Window with only aggregate + field, no order/partition/frame."""
        w = fj.window("avg", "value")
        assert w.to_dict() == {"window": "avg", "field": "value"}

    def test_window_serialized_via_to_dict(self):
        from fjader._convert import serialize_value

        result = serialize_value(fj.window("avg", "x", order_by="t", frame=[-10, 0]))
        assert result == {
            "window": "avg",
            "field": "x",
            "orderBy": "t",
            "frame": [-10, 0],
        }

    def test_window_in_mark(self):
        """Window field used as a channel value on a mark."""
        m = fj.line(
            table="t",
            x="date",
            y=fj.window("avg", "value", order_by="date", frame=[-10, 0]),
        )
        d = m.to_mark_dict()
        assert d["y"] == {
            "window": "avg",
            "field": "value",
            "orderBy": "date",
            "frame": [-10, 0],
        }


class TestWindowRange:
    """A window's ``range``: checked as the Spec's parser checks it (ExpressionParser.test.ts)."""

    @pytest.mark.parametrize(
        "window_range",
        [
            ("-7 days", 0),
            ("-3 days", "3 days"),
            ("-14 days", "-7 days"),
            (0, "+1 month"),
            (None, 0),
            ("-1 year", None),
            ("-2 weeks", "0 days"),
            ("-90 Minutes", "-1 second"),
            ("-6 hour", 0),
            ("-1 month", "-30 days"),
        ],
    )
    def test_accepted_and_serialized(self, window_range):
        w = fj.window("sum", "v", order_by="t", range=window_range)
        assert w.to_dict() == {
            "window": "sum",
            "field": "v",
            "orderBy": "t",
            "range": list(window_range),
        }

    def test_with_partition(self):
        w = fj.window("sum", "v", order_by="t", partition_by="g", range=["-7 days", 0])
        assert w.to_dict()["range"] == ["-7 days", 0]
        assert w.to_dict()["partitionBy"] == "g"

    @pytest.mark.parametrize(
        ("kwargs", "message"),
        [
            ({"order_by": "t", "range": ("-7 days", 0), "frame": [-6, 0]}, "one of frame"),
            ({"range": ("-7 days", 0)}, "needs order_by"),
            ({"order_by": "t", "range": ("-7 days",)}, "(start, end)"),
            ({"order_by": "t", "range": "-7 days"}, "(start, end)"),
            ({"order_by": "t", "range": (-7, 0)}, "use frame"),
            ({"order_by": "t", "range": (True, 0)}, "is not a duration"),
            ({"order_by": "t", "range": ("-7", 0)}, '"-7" is not a duration'),
            ({"order_by": "t", "range": ("seven days", 0)}, "is not a duration"),
            ({"order_by": "t", "range": ("-1.5 days", 0)}, "is not a duration"),
            ({"order_by": "t", "range": ("-7 fortnights", 0)}, 'unknown unit "fortnights"'),
            ({"order_by": "t", "range": ("3 days", 0)}, "starts after it ends"),
            ({"order_by": "t", "range": ("-3 days", "-7 days")}, "starts after it ends"),
            ({"order_by": "t", "range": ("-1 hour", "-2 days")}, "starts after it ends"),
            ({"order_by": "t", "range": ("1 month", "-1 day")}, "starts after it ends"),
            ({"order_by": "t", "range": (0, "-1 year")}, "starts after it ends"),
        ],
    )
    def test_refused(self, kwargs, message):
        with pytest.raises(ValueError, match=re.escape(message)):
            fj.window("sum", "v", **kwargs)

    def test_refused_for_any_other_object(self):
        """Not a TypeError from formatting the message: a ValueError, as for any bound."""
        from datetime import timedelta

        with pytest.raises(ValueError, match="is not a duration"):
            fj.window("sum", "v", order_by="t", range=(timedelta(days=-7), 0))

    def test_refused_when_built_directly(self):
        with pytest.raises(ValueError, match="needs order_by"):
            WindowField(window="sum", field="v", range=("-7 days", 0))

    def test_in_mark(self):
        m = fj.line(
            table="t", x="t", y=fj.window("sum", "v", order_by="t", range=("-7 days", 0))
        )
        assert m.to_mark_dict()["y"]["range"] == ["-7 days", 0]


class TestRawSqlField:
    def test_sql_expr_basic(self):
        f = fj.sql_expr('EXTRACT(HOUR FROM "ts")')
        assert f.to_dict() == {"sql": 'EXTRACT(HOUR FROM "ts")'}

    def test_sql_expr_case(self):
        f = fj.sql_expr("CASE WHEN x > 0 THEN 'pos' ELSE 'neg' END")
        assert f.to_dict() == {"sql": "CASE WHEN x > 0 THEN 'pos' ELSE 'neg' END"}

    def test_sql_expr_in_mark(self):
        m = fj.dot(
            table="t",
            x=fj.sql_expr('EXTRACT(HOUR FROM "ts")'),
            y="value",
        )
        d = m.to_mark_dict()
        assert d["x"] == {"sql": 'EXTRACT(HOUR FROM "ts")'}

    def test_sql_expr_serialized_via_to_dict(self):
        from fjader._convert import serialize_value

        result = serialize_value(fj.sql_expr("x + y"))
        assert result == {"sql": "x + y"}


class TestFieldSpecSerialization:
    def test_string_passes_through(self):
        """Plain strings are serialized as-is by serialize_value."""
        from fjader._convert import serialize_value

        assert serialize_value("bill_length") == "bill_length"
        assert serialize_value("count()") == "count()"

    def test_aggregate_serialized_via_to_dict(self):
        from fjader._convert import serialize_value

        result = serialize_value(fj.count())
        assert result == {"aggregate": "count"}

    def test_bin_serialized_via_to_dict(self):
        from fjader._convert import serialize_value

        result = serialize_value(fj.bin("x", steps=20))
        assert result == {"bin": "x", "steps": 20}


class TestColors:
    def test_dict_pins_values_to_colours(self):
        assert fj.colors("won", {0: "#d62728", 1: "#2ca02c"}).to_dict() == {
            "field": "won",
            "domain": [0, 1],
            "range": ["#d62728", "#2ca02c"],
        }

    def test_list_is_a_palette(self):
        assert fj.colors("species", ["red", "blue"]).to_dict() == {
            "field": "species",
            "range": ["red", "blue"],
        }

    def test_list_with_domain(self):
        assert fj.colors("s", ["red", "blue"], domain=["b", "a"]).to_dict() == {
            "field": "s",
            "domain": ["b", "a"],
            "range": ["red", "blue"],
        }

    def test_dict_with_domain_is_an_error(self):
        import pytest

        with pytest.raises(ValueError):
            fj.colors("s", {"a": "red"}, domain=["a"])

    def test_serializes_as_a_mark_fill(self):
        mark = fj.bar_y(table="t", x="team", y=fj.count(), fill=fj.colors("won", {0: "red", 1: "green"}))
        assert mark.to_mark_dict()["fill"] == {"field": "won", "domain": [0, 1], "range": ["red", "green"]}
