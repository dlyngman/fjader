"""Themes: the session default, per-chart and per-layout themes, and the spec's ``theme``."""

import json

import pytest

import fjader as fj

PAIR = {"light": "#111111", "dark": "#eeeeee"}


@pytest.fixture(autouse=True)
def _no_session_theme():
    fj.reset_theme()
    yield
    fj.reset_theme()


def dot():
    return fj.dot(table="t", x="a", y="b", fill="species")


class TestSessionTheme:
    def test_no_theme_writes_no_key(self):
        assert "theme" not in dot().to_dict()
        assert "theme" not in (dot() + dot()).to_dict()
        assert "theme" not in fj.from_spec({"marks": []}).to_dict()

    def test_set_get_reset(self):
        fj.set_theme(ordinal=["#e76f51", "#2a9d8f"], font="Georgia, serif")
        assert fj.get_theme() == {"ordinal": ["#e76f51", "#2a9d8f"], "font": "Georgia, serif"}
        fj.reset_theme()
        assert fj.get_theme() is None

    def test_set_replaces_rather_than_merges(self):
        fj.set_theme(font="Georgia, serif")
        fj.set_theme(color="crimson")
        assert fj.get_theme() == {"color": "crimson"}

    def test_dict_and_keywords_keywords_win(self):
        fj.set_theme({"color": "red", "font": "serif"}, color="blue")
        assert fj.get_theme() == {"color": "blue", "font": "serif"}

    def test_every_chart_carries_it(self):
        fj.set_theme(color=PAIR)
        assert dot().to_dict()["theme"] == {"color": PAIR}
        assert (dot() * dot()).to_dict()["theme"] == {"color": PAIR}
        assert fj.plot(dot()).to_dict()["theme"] == {"color": PAIR}
        assert json.loads(dot().to_json())["theme"] == {"color": PAIR}

    def test_read_when_the_spec_is_made(self):
        chart = dot()
        fj.set_theme(font="serif")
        assert chart.to_dict()["theme"] == {"font": "serif"}


class TestChartTheme:
    def test_over_the_session_part_by_part(self):
        fj.set_theme(color="red", ordinal="dark2", schemes={"a": ["#000", "#fff"]})
        spec = fj.plot(
            dot(), theme={"color": "blue", "schemes": {"b": ["#123", "#456"]}}
        ).to_dict()
        assert spec["theme"] == {
            "color": "blue",
            "ordinal": "dark2",
            # Merged by name.
            "schemes": {"a": ["#000", "#fff"], "b": ["#123", "#456"]},
        }

    def test_is_the_specs_not_the_plots(self):
        spec = fj.plot(dot(), theme={"font": "serif"}).to_dict()
        assert spec["theme"] == {"font": "serif"}
        assert "theme" not in spec["plot"]

    def test_opts_and_overlay_keep_it(self):
        themed = fj.plot(dot(), theme={"font": "serif"})
        assert (themed * dot()).to_dict()["theme"] == {"font": "serif"}
        assert themed.opts(width=300).to_dict()["theme"] == {"font": "serif"}
        assert dot().opts(theme={"font": "serif"}).to_dict()["theme"] == {"font": "serif"}


class TestLayoutTheme:
    def test_items_themes_in_order_then_its_own(self):
        a = fj.plot(dot(), theme={"color": "red", "font": "serif"})
        b = fj.plot(dot(), theme={"color": "blue"})
        spec = fj.hconcat(a, b, theme={"ordinal": "set2"}).to_dict()
        assert spec["theme"] == {"color": "blue", "font": "serif", "ordinal": "set2"}
        assert all("theme" not in item for item in spec["hconcat"])

    def test_a_themed_plot_composed_keeps_it(self):
        spec = (fj.plot(dot(), theme={"font": "serif"}) + dot()).to_dict()
        assert spec["theme"] == {"font": "serif"}

    def test_add_keeps_the_layouts_theme(self):
        layout = fj.hconcat(dot(), dot(), theme={"font": "serif"})
        assert (layout + dot()).to_dict()["theme"] == {"font": "serif"}
        # Flattened into another layout, on either side.
        assert (dot() + layout).to_dict()["theme"] == {"font": "serif"}
        assert (fj.plot(dot()) + layout).to_dict()["theme"] == {"font": "serif"}
        assert ((dot() * dot()) + layout).to_dict()["theme"] == {"font": "serif"}
        assert (layout + fj.hconcat(dot(), theme={"color": "red"})).to_dict()["theme"] == {
            "font": "serif",
            "color": "red",
        }

    def test_nested_layout_is_written_without_one(self):
        inner = fj.vconcat(dot(), dot(), theme={"font": "serif"})
        spec = fj.hconcat(dot(), inner).to_dict()
        assert spec["theme"] == {"font": "serif"}
        assert "theme" not in spec["hconcat"][1]

    def test_opts(self):
        layout = (dot() + dot()).opts(theme={"font": "serif"})
        assert layout.to_dict()["theme"] == {"font": "serif"}
        assert fj.vconcat(dot()).opts(theme={"color": "red"}).to_dict()["theme"] == {
            "color": "red"
        }
        with pytest.raises(TypeError):
            (dot() + dot()).opts(width=300)

    def test_over_the_session(self):
        fj.set_theme(color="red", font="serif")
        assert fj.vconcat(dot(), theme={"color": "blue"}).to_dict()["theme"] == {
            "color": "blue",
            "font": "serif",
        }


class TestFromSpec:
    def test_the_specs_theme_wins_over_the_session(self):
        fj.set_theme(color="red", font="serif")
        chart = fj.from_spec({"plot": {"marks": []}, "theme": {"color": "blue"}})
        assert chart.to_dict()["theme"] == {"color": "blue", "font": "serif"}
        # The spec given is left as it was.
        assert chart._spec["theme"] == {"color": "blue"}


class TestValidation:
    def test_normalizes_tuples_and_pairs(self):
        fj.set_theme(
            ordinal={"light": ("#a", "#b"), "dark": ("#c", "#d")},
            sequential=("#fff", PAIR),
            schemes={"brand": ("#1", "#2")},
        )
        assert fj.get_theme() == {
            "ordinal": {"light": ["#a", "#b"], "dark": ["#c", "#d"]},
            "sequential": ["#fff", PAIR],
            "schemes": {"brand": ["#1", "#2"]},
        }

    @pytest.mark.parametrize(
        "theme, message",
        [
            ({"colour": "red"}, "unknown key"),
            ({"color": {"light": "#fff"}}, "'light' and 'dark'"),
            ({"color": 3}, "colour string"),
            ({"ordinal": []}, "non-empty list"),
            ({"ordinal": {"light": ["#a"], "dark": "#b"}}, "['dark']"),
            ({"schemes": {"brand": "dark2"}}, "not a scheme name"),
            ({"font": ["serif"]}, "font-family"),
        ],
    )
    def test_says_what_is_wrong(self, theme, message):
        with pytest.raises(TypeError, match=None) as raised:
            fj.set_theme(theme)
        assert message in str(raised.value)

    def test_not_a_dict(self):
        with pytest.raises(TypeError, match="expected a dict, got str"):
            fj.set_theme("bad")  # type: ignore[arg-type]

    def test_checked_where_given(self):
        with pytest.raises(TypeError):
            fj.plot(dot(), theme={"colour": "red"})
        with pytest.raises(TypeError):
            fj.hconcat(dot(), theme={"font": 1})


class TestNullAndOtherColors:
    def test_python_names_become_the_spec_names(self):
        fj.set_theme(null_color="#aaaaaa", other_color=PAIR)
        assert fj.get_theme() == {"nullColor": "#aaaaaa", "otherColor": PAIR}
        assert dot().to_dict()["theme"] == {"nullColor": "#aaaaaa", "otherColor": PAIR}

    def test_spec_names_are_taken_too(self):
        fj.set_theme({"nullColor": "#aaaaaa"})
        assert fj.get_theme() == {"nullColor": "#aaaaaa"}

    def test_a_chart_theme_over_the_session_one(self):
        fj.set_theme(null_color="#aaaaaa", other_color="#bbbbbb")
        spec = fj.plot(dot(), theme={"other_color": "#cccccc"}).to_dict()
        assert spec["theme"] == {"nullColor": "#aaaaaa", "otherColor": "#cccccc"}

    def test_not_a_colour_is_refused(self):
        with pytest.raises(TypeError, match="other_color"):
            fj.set_theme(other_color=42)
