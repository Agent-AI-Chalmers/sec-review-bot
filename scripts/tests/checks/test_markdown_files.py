import subprocess
from pathlib import Path
from textwrap import dedent

import pytest

from scripts.checks.markdown_links import markdown_links, missing_links
from scripts.checks.markdown_utils import iter_markdown_files
from scripts.checks.markdown_wrapping import Finding, wrapping_findings
from scripts.checks.translated_doc_consistency import main as check_translations
from scripts.checks.translated_doc_consistency import translated_doc_pairs


@pytest.fixture
def repo(tmp_path):
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    (tmp_path / "README.md").touch()
    subprocess.run(["git", "add", "README.md"], cwd=tmp_path, check=True)
    return tmp_path


def test_markdown_scans_preserve_git_paths_without_unquoting_by_hand(repo):
    tracked = repo / "项目\r简介.zh.md"
    draft = repo / "draft\nnotes.md"
    tracked.touch()
    draft.touch()
    subprocess.run(["git", "add", tracked.name], cwd=repo, check=True)

    assert iter_markdown_files(repo) == sorted([repo / "README.md", tracked])
    source = repo / "项目\r简介.md"
    source.touch()
    subprocess.run(["git", "add", source.name], cwd=repo, check=True)
    assert translated_doc_pairs(repo, []) == [(source.name, tracked.name)]


def test_checks_include_drafts_only_after_git_add(repo):
    draft = repo / "draft.md"
    draft.write_text("[missing](missing.md) is\ncontinued")
    assert missing_links(repo) == []
    assert wrapping_findings(repo, min_width=1, min_lines=2) == []

    subprocess.run(["git", "add", draft.name], cwd=repo, check=True)
    assert missing_links(repo) == ["draft.md -> missing.md"]
    assert wrapping_findings(repo, min_width=1, min_lines=2) == [
        Finding(Path("draft.md"), 1, "[missing](missing.md) is continued")
    ]


def test_link_and_wrapping_checks_respect_the_opening_fence(repo):
    lines = [
        "~~~~markdown",
        "```",
        "[example](fake.md)",
        "~~~",
        "[example]: missing.md",
        "~~~~~",
        "[guide](guide.md) continues",
        "here.",
    ]
    body = "\n".join(lines)
    assert markdown_links(body) == ["guide.md"]
    (repo / "README.md").write_text(body)
    assert wrapping_findings(repo, min_width=1, min_lines=2) == [
        Finding(Path("README.md"), 7, "[guide](guide.md) continues here.")
    ]


def test_inline_code_at_start_of_line_does_not_hide_subsequent_links():
    assert markdown_links("```sample```\n[guide](guide.md)") == ["guide.md"]


def test_quoted_fences_hide_only_their_own_examples():
    body = dedent("""\
        > [intro](intro.md)
        > ~~~md
        > > ~~~
        > [example](fake.md)
        > ~~~
        > [guide](guide.md)
        > > ~~~md
        > > [nested](nested.md)
        > [back](back.md)
        [outside](outside.md)
        """)
    assert markdown_links(body) == ["intro.md", "guide.md", "back.md", "outside.md"]


def test_leaving_a_list_fence_can_open_a_quoted_fence_on_the_same_line():
    body = dedent("""\
        - ~~~text
          > ~~~
          [literal](in-list.md)
        > ~~~md
        > [example](in-quote.md)
        > ~~~
        [outside](outside.md)
        """)
    assert markdown_links(body) == ["outside.md"]


def test_comment_examples_do_not_create_links_or_change_the_next_fence():
    example = dedent("""\
        [one](one.md) <!-- [hidden](bad.md) --> [two](two.md)
        <!--
        ```md
        [example]: also-bad.md
        -->
        [three](three.md)
        ```text
        <!--
        ```
        `<!--` [four](four.md)
        """)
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


def test_footnote_text_is_not_a_reference_destination():
    body = dedent("""\
        See the notes[^1] and [^source].

        [^1]: note
        [^source]: See [guide](guide.md).

        [example]: example.md
        """)
    assert markdown_links(body) == ["guide.md", "example.md"]


def test_reference_links_and_images_are_checked_once_at_the_definition():
    body = dedent("""\
        [first][ref] [ref][] ![ref]

        [ref]: doc.md
        [unused]:
            image.png "title"
        """)
    assert markdown_links(body) == ["doc.md", "image.png"]


def test_only_standalone_reference_definitions_are_links():
    assert markdown_links("[^note]: text\n[example]: example.md") == []
    assert markdown_links("Paragraph\n[example]: example.md") == []


def test_links_in_front_matter_indented_code_and_unclosed_comments_are_ignored():
    body = dedent("""\
        ---
        example: "[link](meta.md)"
        ---

            [example](sample.md)

        [guide](guide.md)
        <!--
        [hidden](hidden.md)
        """)
    assert markdown_links(body) == ["guide.md"]


@pytest.mark.parametrize("example", ["    <!--", "\t<!--", r"\<!--", "Render <!--"])
def test_literal_comment_openers_leave_links_visible(example):
    assert markdown_links(f"{example}\n\n[guide](guide.md)") == ["guide.md"]


def test_linked_images_check_both_the_image_and_the_outer_destination(repo):
    (repo / "README.md").write_text(
        "[![License](https://example.org/badge.svg)](LICENSE)\n"
        '[![Preview](preview.png "Title [example](literal.md)")](<guide (en).md>)\n'
        "![Plain](logo.png) followed by [text](docs.md)\n"
        r"\[escaped](literal.md) and unmatched ](literal.md)"
    )
    (repo / "logo.png").touch()
    (repo / "docs.md").touch()
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    assert sorted(missing_links(repo)) == [
        "README.md -> LICENSE",
        "README.md -> guide (en).md",
        "README.md -> preview.png",
    ]


def test_link_checks_use_complete_markdown_destinations(repo):
    body = dedent(r"""
        [nested](guide(v2(test)).md#start)
        [escaped](guide\(v2\(test\)\).md 'Title')
        ![image](<image file.png> "Preview")

        [reference]: <guide v2.md> "Guide"

        [missing](<missing notes.md>)
        [also missing](old(guide).md 'Earlier version')
        """)
    (repo / "README.md").write_text(body)
    for name in ("guide(v2(test)).md", "guide v2.md", "image file.png"):
        (repo / name).touch()
    subprocess.run(["git", "add", "."], cwd=repo, check=True)

    assert missing_links(repo) == [
        "README.md -> missing notes.md",
        "README.md -> old(guide).md",
    ]


def test_local_paths_are_decoded_once_after_removing_query_and_fragment(repo):
    (repo / "README.md").write_text(
        "[doc](%23draft%2520%E4%B8%AD.md?raw=1#title) [anchor](#Title)\n"
        "[version](guide;v2.md#title)\n"
        "[web](https://example.org/guide) [remote](//example.org) [mail](mailto:x@y.org)"
    )
    (repo / "#draft%20中.md").touch()
    (repo / "guide;v2.md").touch()
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    assert missing_links(repo) == []


def test_resolved_links_cannot_escape_the_repository(repo):
    (repo / "README.md").write_text("[up](../) [alias](alias)")
    (repo / "alias").symlink_to(repo.parent, target_is_directory=True)
    assert missing_links(repo) == [
        "README.md -> ../ escapes repository",
        "README.md -> alias escapes repository",
    ]


@pytest.mark.parametrize(
    "body",
    [
        "---\ntitle: First\nother: Second\n---",
        "Title\nwith two lines\n===",
        "> Outer\n> > Inner\n> > wrapped",
        "- item\n\n    ~~~\n    example\n    text\n    ~~~",
        "    indented\n    code",
        "Table | Heading\n--- | ---\nFirst | Row",
        "<pre>\nraw\ntext\n</pre>",
        "First sentence.\nSecond sentence!\n第一句。\n第二句。",
        "Hard  \nbreak\\\nand another.",
        "A `code\nspan` and <!-- hidden\ncomment --> text.",
        "![First sentence.\nSecond sentence.](image.png)",
        "![Explicit  \nbreak](image.png)",
        "![A `code\nspan`](image.png)",
    ],
)
def test_wrapping_ignores_non_prose_and_intentional_breaks(repo, body):
    (repo / "README.md").write_text(body)
    assert wrapping_findings(repo, min_width=1, min_lines=2) == []


def test_multiline_inline_examples_do_not_hide_real_wraps_in_the_same_paragraph(repo):
    (repo / "README.md").write_text(
        "A `code\nspan` ends here.\nNew sentence.\n\n"
        "A `code\nspan` followed by\nwrapped prose."
    )
    assert wrapping_findings(repo, min_width=1, min_lines=2) == [
        Finding(Path("README.md"), 5, "A `code span` followed by wrapped prose.")
    ]


@pytest.mark.parametrize(
    "image",
    [
        "![alt\nwrapped](image.png)",
        "[![alt\nwrapped](image.png)](guide.md)",
        "![alt\nwrapped][preview]",
        "![outer ![alt\nwrapped](image.png)](thumbnail.png)",
    ],
)
def test_wrapping_checks_image_alt_text(repo, image):
    (repo / "README.md").write_text(f"# Title\n\n{image}\n\n[preview]: image.png\n")
    assert wrapping_findings(repo, min_width=1, min_lines=2) == [
        Finding(Path("README.md"), 3, image.replace("\n", " "))
    ]


def test_alt_text_wraps_share_the_paragraph_width_and_line_thresholds(repo):
    first_line = "See ![alt"
    (repo / "README.md").write_text(f"{first_line}\ntext](image.png) and\nmore.")
    assert len(wrapping_findings(repo, min_width=len(first_line), min_lines=3)) == 1
    assert wrapping_findings(repo, min_width=len(first_line) + 1, min_lines=3) == []


def test_wrapping_uses_paragraph_thresholds_including_nested_lists(repo):
    (repo / "README.md").write_text(
        "*Prose* continues\nhere.\n\n"
        "- Parent\n  - Wrapped\n    across\n    lines.\n\n"
        "Intentional  \nhard break.\nMore prose\non the next line.\n"
    )
    assert [
        item.line for item in wrapping_findings(repo, min_width=1, min_lines=2)
    ] == [1, 5, 9]
    assert wrapping_findings(repo, min_width=6, min_lines=3) == [
        Finding(Path("README.md"), 5, "Wrapped across lines.")
    ]
    assert wrapping_findings(repo, min_width=7, min_lines=3) == []


def test_html_images_are_checked_in_blocks_and_inline_but_not_examples(repo):
    (repo / "README.md").write_text(
        """<div>
<img src="preview%20one.png" width="300">
<!-- <img src="hidden.png"> -->
</div>

Preview <IMG SRC='inline.png'/> and <img src="https://example.org/external.png">

`<img src="example.png">`

```html
<img src="example.png">
```
"""
    )
    assert missing_links(repo) == [
        "README.md -> preview one.png",
        "README.md -> inline.png",
    ]
    (repo / "preview one.png").touch()
    (repo / "inline.png").touch()
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    assert missing_links(repo) == []


def test_local_links_require_tracked_files_and_directories(repo):
    (repo / "README.md").write_text("[docs](docs/) [draft](docs/draft.md)")
    docs = repo / "docs"
    docs.mkdir()
    (docs / "draft.md").touch()
    assert missing_links(repo) == [
        "README.md -> docs/ not tracked by Git",
        "README.md -> docs/draft.md not tracked by Git",
    ]
    subprocess.run(["git", "add", "docs/draft.md"], cwd=repo, check=True)
    assert missing_links(repo) == []


def test_untracked_alias_cannot_stand_in_for_a_tracked_file(repo):
    (repo / "README.md").write_text("[alias](alias.md)")
    (repo / "alias.md").symlink_to("README.md")
    assert missing_links(repo) == ["README.md -> alias.md not tracked by Git"]


@pytest.mark.parametrize(
    "body",
    [
        "[local](file:///tmp/notes.md)",
        "[notes]: file:///tmp/notes.md",
        "<file:///tmp/notes.md>",
        '<img src="file:///tmp/notes.md">',
        '<a href="file:///tmp/notes.md">local</a>',
    ],
)
def test_file_urls_in_links_are_reported_but_examples_are_ignored(repo, body):
    (repo / "README.md").write_text(f"{body}\n\n`{body}`\n")
    assert missing_links(repo) == ["README.md -> file:///tmp/notes.md local file URL"]


def test_absolute_checkout_paths_are_machine_specific(repo):
    readme = repo / "README.md"
    readme.write_text(f"[local]({readme})")
    assert missing_links(repo) == [f"README.md -> {readme} absolute filesystem path"]


@pytest.mark.parametrize("target", ["C:/Users/me/file.md", r"d:\Users\me\file.md"])
def test_windows_drive_paths_are_rejected_on_any_platform(repo, target):
    (repo / "README.md").write_text(f"[local]({target})")
    assert missing_links(repo) == [f"README.md -> {target} absolute filesystem path"]


def test_file_cannot_be_used_as_a_directory_in_a_link(repo):
    (repo / "README.md").write_text(
        "[file](README.md) [dir](./) [slash](README.md/) [parent](README.md/../README.md)"
    )
    assert missing_links(repo) == [
        "README.md -> README.md/",
        "README.md -> README.md/../README.md",
    ]


def test_parent_traversal_requires_a_tracked_directory(repo):
    (repo / "README.md").write_text("[doc](scratch/../README.md)")
    scratch = repo / "scratch"
    scratch.mkdir()
    [failure] = missing_links(repo)
    assert "scratch/../README.md" in failure
    assert "not tracked" in failure

    (scratch / "note.md").touch()
    subprocess.run(["git", "add", "scratch/note.md"], cwd=repo, check=True)
    assert missing_links(repo) == []


def test_translation_exclusions_are_relative_to_checkout(repo, monkeypatch):
    root = repo / "dist" / "checkout"
    root.mkdir(parents=True)
    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    (root / "guide.zh.md").write_text("## 中文")
    (root / "guide.md").write_text("# English")
    (root / "dist").mkdir()
    (root / "dist/ignored.zh.md").touch()
    subprocess.run(["git", "add", "."], cwd=root, check=True)
    monkeypatch.setattr("sys.argv", ["check", str(root)])
    assert check_translations() == 1
    (root / "guide.zh.md").write_text("# 中文")
    assert check_translations() == 0


def test_translation_requires_tracked_source_when_git_available(repo, monkeypatch):
    (repo / "guide.zh.md").touch()
    (repo / "guide.md").touch()
    subprocess.run(["git", "add", "guide.zh.md"], cwd=repo, check=True)
    monkeypatch.setattr("sys.argv", ["check", str(repo)])
    assert check_translations() == 1
    with monkeypatch.context() as context:
        context.setenv("PATH", "")
        assert check_translations() == 0
        (repo / "guide.md").write_text("# English")
        assert check_translations() == 1
    (repo / "guide.md").write_text("")
    subprocess.run(["git", "add", "guide.md"], cwd=repo, check=True)
    assert check_translations() == 0


def test_malformed_link_does_not_hide_later_failures(repo):
    (repo / "README.md").write_text(
        '<a href="https://[broken">invalid</a> [bad](bad%00.md) [next](missing.md)'
    )
    failures = missing_links(repo)
    assert len(failures) == 3
    assert "https://[broken" in failures[0]
    assert "bad%00.md" in failures[1]
    assert "missing.md" in failures[2]


def test_deleted_indexed_translation_reports_the_missing_file(
    repo, monkeypatch, capsys
):
    translation = repo / "README.zh.md"
    translation.touch()
    subprocess.run(["git", "add", translation.name], cwd=repo, check=True)
    translation.unlink()
    monkeypatch.setattr("sys.argv", ["check", str(repo)])
    assert check_translations() == 1
    assert translation.name in capsys.readouterr().err


def test_tracked_alias_cannot_hide_untracked_parent_traversal(repo):
    (repo / "README.md").write_text("[doc](alias/../README.md)")
    (repo / "local").mkdir()
    (repo / "alias").symlink_to("local", target_is_directory=True)
    subprocess.run(["git", "add", "alias"], cwd=repo, check=True)

    [failure] = missing_links(repo)
    assert "alias/../README.md" in failure
    assert "not tracked" in failure


@pytest.mark.parametrize("target", ["alias/sub/../../README.md", "alias/sub/file"])
def test_tracked_directory_alias_resolves_children_before_parent_steps(repo, target):
    (repo / "README.md").write_text(f"[doc]({target})")
    (repo / "docs/sub").mkdir(parents=True)
    (repo / "docs/sub/file").touch()
    (repo / "alias").symlink_to("docs", target_is_directory=True)
    subprocess.run(["git", "add", "alias", "docs"], cwd=repo, check=True)

    assert missing_links(repo) == []


def test_absolute_symlink_depends_on_the_local_checkout(repo):
    (repo / "README.md").write_text("[doc](alias)")
    (repo / "alias").symlink_to(repo / "README.md")
    subprocess.run(["git", "add", "alias"], cwd=repo, check=True)
    [failure] = missing_links(repo)
    assert "alias" in failure and "absolute" in failure
