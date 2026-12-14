"""Markdown parsing and file discovery shared by the documentation checks."""

import os
import subprocess
from pathlib import Path

from markdown_it import MarkdownIt
from markdown_it.parser_inline import RuleFuncInlineType
from markdown_it.rules_inline import StateInline, image, newline
from mdit_py_plugins.footnote import footnote_plugin
from mdit_py_plugins.front_matter import front_matter_plugin


def _with_source_offset(rule: RuleFuncInlineType) -> RuleFuncInlineType:
    """Keep the source position for wrapping checks before inline markup is lost."""

    def parse(state: StateInline, silent: bool) -> bool:
        start = state.pos
        if not rule(state, silent):
            return False
        if not silent:
            state.tokens[-1].meta["source_offset"] = start
        return True

    return parse


# Keep definitions in source order so each check sees them in their own section.
MARKDOWN = (
    MarkdownIt("commonmark", {"inline_definitions": True, "store_labels": True})
    .enable("table")
    .use(front_matter_plugin)
    .use(footnote_plugin, inline=False, move_to_end=False)
)
MARKDOWN.inline.ruler.at("newline", _with_source_offset(newline))
MARKDOWN.inline.ruler.at("image", _with_source_offset(image))


def iter_markdown_files(root: Path) -> list[Path]:
    """Return existing tracked and unignored Markdown files in a git worktree."""

    result = subprocess.run(
        [
            "git",
            "-C",
            str(root),
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
            "--",
            "*.md",
        ],
        check=True,
        capture_output=True,
    )
    candidates = (
        root / path for path in os.fsdecode(result.stdout).split("\0") if path
    )
    return sorted(path for path in candidates if path.is_file())
