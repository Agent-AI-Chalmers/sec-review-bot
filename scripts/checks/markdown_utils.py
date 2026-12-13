import os
import re
import subprocess
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

FENCE_RE = re.compile(r"^ {0,3}(`{3,}(?=[^`]*$)|~{3,})")
LIST_PREFIX = re.compile(r"^ {0,3}(?:[-+*]|\d+[.)]) {1,4}(?! )")
BLOCK_COMMENT = re.compile(r"^ {0,3}<!--")
ATX_HEADING = re.compile(r"^ {0,3}#{1,6}(?:\s|$)")
INLINE_MARKUP = re.compile(r"\\.|(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|<!--.*?-->", re.DOTALL)


@dataclass
class Fence:
    delimiter: str = ""
    indent: int = 0
    info: str = ""

    def consume(self, line: str) -> bool:
        """Measure the three-space fence allowance relative to list content."""
        line = line.expandtabs(4)
        if line.strip() and not line.startswith(" " * self.indent):
            self.indent = 0
            self.delimiter = ""
        content = line[self.indent :]
        if self.delimiter:
            if re.fullmatch(
                r" {0,3}" + self.delimiter + self.delimiter[0] + r"* *", content
            ):
                self.delimiter = ""
            return True
        if item := LIST_PREFIX.match(content):
            self.indent += item.end()
            content = content[item.end() :]
        if match := FENCE_RE.match(content):
            self.delimiter = match[1]
            self.info = content[match.end() :].strip()
            return True
        return False


def _visible_inline(match: re.Match[str]) -> str:
    if match[0].startswith("\\"):
        return match[0]
    # Code counts as content in a PR summary, but its examples are not markup.
    return "`…`" if match[1] else " "


def markdown_lines(
    markdown: str, *, require_closed_comments: bool = False
) -> Iterator[str]:
    """Skip fenced examples and HTML comments in links and PR descriptions."""
    fence = Fence()
    comment_line = None
    paragraph: list[str] = []

    def flush_paragraph() -> Iterator[str]:
        if paragraph:
            text = "\n".join(paragraph)
            paragraph.clear()
            yield from INLINE_MARKUP.sub(_visible_inline, text).splitlines()

    for number, line in enumerate(markdown.splitlines(), 1):
        if comment_line is None:
            if fence.consume(line):
                yield from flush_paragraph()
                continue
            # Only a block opener can hide subsequent paragraphs without a closer.
            if BLOCK_COMMENT.match(line):
                yield from flush_paragraph()
                comment_line = number
        if comment_line is not None:
            _, end, line = line.partition("-->")
            if not end:
                continue
            comment_line = None
        # A code span can cross a soft line break, but never another block.
        if not line.strip() or ATX_HEADING.match(line):
            yield from flush_paragraph()
            yield INLINE_MARKUP.sub(_visible_inline, line)
        else:
            if LIST_PREFIX.match(line):
                yield from flush_paragraph()
            paragraph.append(line)
    yield from flush_paragraph()
    if require_closed_comments and comment_line is not None:
        raise ValueError(f"Unclosed HTML comment starting on line {comment_line}.")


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
