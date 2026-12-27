"""Violins and box plots: the marks they are made of."""

import pytest

import fjader as fj


def _marks(chart):
    return chart.to_dict()["plot"]["marks"]


def test_violins_are_areas_over_bins():
    assert fj.violin_y(table="t", x="a", y="v", fill="a").to_mark_dict() == fj.area_x(
        table="t", x="a", y=fj.bin("v"), fill="a", transforms=[fj.kde()]
    ).to_mark_dict()
    split = {"fill": "s", "side": "split", "nulls": "drop"}
    assert fj.violin_x(table="t", x="v", y="a", **split).to_mark_dict() == fj.area_y(
        table="t", x=fj.bin("v"), y="a", transforms=[fj.kde()], **split
    ).to_mark_dict()


def test_a_violin_takes_bins_and_transforms_of_its_own():
    own = fj.violin_y(table="t", x="a", y=fj.bin("v", steps=40), transforms=[], selection="s").to_mark_dict()
    assert own["y"] == {"bin": "v", "steps": 40}
    assert not own.get("transforms")
    assert own["selection"] == "s"
    assert fj.violin_y(table="t", x="a", y="bin(v)").to_mark_dict()["y"] == "bin(v)"
    with pytest.raises(TypeError, match="column's name or fj.bin"):
        fj.violin_y(table="t", x="a", y=fj.count())
    with pytest.raises(TypeError):
        fj.violin_y(table="t", x="a", y="v", colour="a")


@pytest.mark.parametrize("upright", [True, False])
def test_boxes_are_whiskers_a_box_and_a_median(upright):
    shared = {"table": "t", "selection": "s", "nulls": "drop"}
    low, high = fj.quantile("v", 0.25), fj.quantile("v", 0.75)
    median = {"stroke": "light-dark(#111, #fff)", "group": "s"}
    if upright:
        box = fj.box_y(x="a", y="v", fill="s", group=True, padding=0.2, **shared)
        parts = (
            fj.rule_x(x="a", y1=fj.min_("v"), y2=fj.max_("v"), stroke="s", group=True, **shared)
            * fj.bar_y(x="a", y1=low, y2=high, fill="s", group=True, padding=0.2, **shared)
            * fj.tick_y(x="a", y=fj.median("v"), **median, **shared)
        )
    else:
        box = fj.box_x(x="v", y="a", fill="s", group=True, padding=0.2, **shared)
        parts = (
            fj.rule_y(y="a", x1=fj.min_("v"), x2=fj.max_("v"), stroke="s", group=True, **shared)
            * fj.bar_x(y="a", x1=low, x2=high, fill="s", group=True, padding=0.2, **shared)
            * fj.tick_x(y="a", x=fj.median("v"), **median, **shared)
        )
    assert _marks(box) == _marks(parts)


def test_a_box_median_is_grouped_by_the_field_of_explicit_colours():
    box = fj.box_y(table="t", x="a", y="v", fill=fj.colors("s", ["red", "blue"]), group=True)
    assert _marks(box)[2]["group"] == "s"
    assert "group" not in _marks(fj.box_y(table="t", x="a", y="v", fill="s"))[2]
    with pytest.raises(TypeError, match="column's name"):
        fj.box_y(table="t", x="a", y=fj.count())


def test_they_combine_with_other_marks():
    chart = fj.box_y(table="t", x="a", y="v") * fj.dot(table="t", x="a", y="v", jitter=True)
    assert [m["mark"] for m in _marks(chart)] == ["ruleX", "barY", "tickY", "dot"]
    chart = fj.dot(table="t", x="a", y="v") * fj.violin_y(table="t", x="a", y="v", side="right")
    assert [m["mark"] for m in _marks(chart)] == ["dot", "areaX"]
