import subprocess

from scripts.checks.markdown_links import markdown_links, missing_links
from scripts.checks.markdown_utils import iter_markdown_files
from scripts.checks.markdown_wrapping import scannable_line_mask
from scripts.checks.translated_doc_headings import translated_doc_paths


def test_markdown_scans_preserve_git_paths_without_unquoting_by_hand(tmp_path):
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    tracked = tmp_path / "项目\r简介.zh.md"
    draft = tmp_path / "draft\nnotes.md"
    tracked.touch()
    draft.touch()
    subprocess.run(["git", "add", tracked.name], cwd=tmp_path, check=True)

    assert iter_markdown_files(tmp_path) == sorted([tracked, draft])
    assert translated_doc_paths(tmp_path) == [tracked]


def test_link_and_wrapping_checks_respect_the_opening_fence():
    lines = [
        "~~~~markdown",
        "```",
        "[example](fake.md)",
        "~~~",
        "[example]: missing.md",
        "~~~~~",
        "[guide](guide.md)",
    ]
    assert markdown_links("\n".join(lines)) == ["guide.md"]
    assert scannable_line_mask(lines) == [False] * 6 + [True]


def test_inline_code_at_start_of_line_does_not_hide_subsequent_links():
    assert markdown_links("```sample```\n[guide](guide.md)") == ["guide.md"]


def test_comment_examples_do_not_create_links_or_change_the_next_fence():
    example = """[one](one.md) <!-- [hidden](bad.md) --> [two](two.md)
<!--
```md
[example]: also-bad.md
-->
[three](three.md)
```text
<!--
```
`<!--` [four](four.md)"""
    assert markdown_links(example) == ["one.md", "two.md", "three.md", "four.md"]


def test_fence_indent_is_relative_to_list_content():
    lines = [
        "    ```",
        "",
        "[visible](one.md)",
        "",
        "- item",
        "",
        "    ```",
        "      ```",
        "    [hidden](fake.md)",
        "    ```",
        "[visible](two.md)",
    ]
    assert markdown_links("\n".join(lines)) == ["one.md", "two.md"]
    mask = scannable_line_mask(lines)
    assert mask[2] and mask[-1]
    assert mask[6:10] == [False] * 4


def test_links_inside_matching_code_spans_are_ignored():
    for delimiter in ("`", "``", "```", "````"):
        for example in ("[example](fake.md)", "sample\n[example](fake.md)"):
            code = f"{delimiter}{example}{delimiter}"
            assert markdown_links(f"[a](a.md) {code} [b](b.md)") == ["a.md", "b.md"]
    assert markdown_links("`unclosed [real](real.md)``") == ["real.md"]


def test_inline_examples_do_not_cross_block_boundaries():
    for boundary in (
        "\n\n",
        "\n## Title\n",
        "\n```\nsample\n```\n",
        "\n<!-- note -->\n",
    ):
        assert markdown_links(f"`unclosed{boundary}[real](real.md)`") == ["real.md"]
    assert markdown_links("a <!-- hidden\n[example](fake.md) --> [real](real.md)") == [
        "real.md"
    ]


def test_link_checks_use_complete_markdown_destinations(tmp_path):
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    (tmp_path / "README.md").write_text(
        r"""[nested](guide(v2(test)).md#start)
[escaped](guide\(v2\(test\)\).md 'Title')
![image](<image file.png> "Preview")
[reference]: <guide v2.md> "Guide"
[missing](<missing notes.md>)
[also missing](old(guide).md 'Earlier version')
"""
    )
    for name in ("guide(v2(test)).md", "guide v2.md", "image file.png"):
        (tmp_path / name).touch()

    assert missing_links(tmp_path) == [
        "README.md -> missing notes.md",
        "README.md -> old(guide).md",
    ]
