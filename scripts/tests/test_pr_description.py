"""Keep PR metadata checks focused on a useful summary, not CI duplication."""

import runpy
from pathlib import Path

import pytest
from scripts.checks.markdown_links import markdown_links

_VALIDATOR = runpy.run_path(
    str(Path(__file__).resolve().parents[2] / ".github/ci/validate-pr-description.py")
)["validate_pull_request_description"]


_BODY = """## Summary

Reject invalid credentials.

## Compatibility

- [x] No compatibility impact
- [ ] Backward-compatible behavior change
- [ ] Breaking change
"""


@pytest.mark.parametrize(
    "suffix", ["", "\n## Validation\n\nManual reproduction passed."]
)
def test_validation_is_optional(suffix):
    _VALIDATOR(_BODY + suffix)


@pytest.mark.parametrize(
    ("opening", "closing"), [("<!--", "-->"), ("````md", "````"), ("~~~md", "~~~")]
)
def test_template_examples_do_not_supply_or_duplicate_sections(opening, closing):
    example = f"{opening}\n{_BODY}{closing}\n"
    with pytest.raises(ValueError):
        _VALIDATOR(example)
    _VALIDATOR(_BODY + "\n## Review Notes\n\n" + example)


def test_compatibility_choices_must_be_outside_code_examples():
    preamble, choices = _BODY.split("- [x]", 1)
    with pytest.raises(ValueError):
        _VALIDATOR(preamble + "```md\n- [x]" + choices + "```\n")
    _VALIDATOR(_BODY + "\n````md\n```\n- [x] Breaking change\n````\n")


@pytest.mark.parametrize(
    "body",
    [
        "## Summary\nReject invalid credentials.",
        _BODY.replace("[x]", "[ ]"),
        _BODY.replace("[ ] Backward", "[x] Backward"),
        _BODY.replace("[x] No", "[ ] No").replace("[ ] Breaking", "[x] Breaking"),
    ],
)
def test_compatibility_requires_one_classification_and_breaking_explanation(body):
    with pytest.raises(ValueError):
        _VALIDATOR(body)


def test_literal_comment_delimiters_in_inline_code_leave_later_sections_visible():
    _VALIDATOR(_BODY.replace("Reject invalid credentials.", "Render `<!--` literally."))


@pytest.mark.parametrize("example", ["    <!--", "\t<!--", r"\<!--", "Render <!--"])
def test_literal_openers_leave_links_and_required_sections_visible(example):
    text = f"{example}\n\n[guide](guide.md)"
    _VALIDATOR(_BODY.replace("Reject invalid credentials.", text))
    assert markdown_links(text) == ["guide.md"]


def test_unclosed_comment_reports_its_start_instead_of_a_missing_section():
    body = _BODY.replace("Reject invalid credentials.", "<!-- incomplete")
    with pytest.raises(ValueError, match="Unclosed HTML comment.*line 3"):
        _VALIDATOR(body)
    assert not markdown_links(body + "\n[hidden](hidden.md)")


def test_checkboxes_cannot_span_lines_or_be_indented_code():
    for option in ["- [x]\nNo", "    - [x] No"]:
        with pytest.raises(ValueError):
            _VALIDATOR(_BODY.replace("- [x] No", option))


def test_breaking_change_with_migration_is_accepted():
    body = _BODY.replace("[x] No", "[ ] No").replace("[ ] Breaking", "[x] Breaking")
    _VALIDATOR(
        body + "\nOld tokens are rejected; operators must issue replacement tokens."
    )


@pytest.mark.parametrize(
    "body",
    ["", "## Summary\n<!-- Fill me in -->", "## Summary\nA\n## Summary\nB"],
)
def test_missing_empty_or_duplicate_summary_is_rejected(body):
    with pytest.raises(ValueError):
        _VALIDATOR(body)


def test_dependabot_can_use_its_own_nonempty_description():
    _VALIDATOR("Bumps a dependency.", "dependabot[bot]")
    with pytest.raises(ValueError):
        _VALIDATOR("", "dependabot[bot]")
