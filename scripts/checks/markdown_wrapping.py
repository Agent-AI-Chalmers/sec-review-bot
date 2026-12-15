#!/usr/bin/env python3
"""Check prose paragraphs and list items for likely hard wrapping."""

import argparse
import re
import sys
from collections.abc import Iterator
from dataclasses import dataclass
from itertools import pairwise
from pathlib import Path

from markdown_it.token import Token

from scripts.checks.markdown_utils import MARKDOWN, iter_markdown_files

PROSE_BREAK_RE = re.compile(r"[.!?。！？:：;；)]$")


@dataclass(frozen=True)
class Finding:
    path: Path
    line: int
    preview: str


def _soft_break_offsets(token: Token, base: int = 0) -> Iterator[int]:
    for child in token.children or ():
        if child.type == "softbreak":
            yield base + child.meta["source_offset"]
        elif child.type == "image":
            # markdown-it parses alt text separately, starting just after `![`.
            alt_start = base + child.meta["source_offset"] + len("![")
            yield from _soft_break_offsets(child, alt_start)


def likely_hard_wrapped(inline: Token, *, min_width: int, min_lines: int) -> bool:
    """Only soft breaks in the middle of a sentence suggest a fixed column width."""
    wrapped = 0
    for end in _soft_break_offsets(inline):
        start = inline.content.rfind("\n", 0, end) + 1
        line = inline.content[start:end].rstrip()
        if len(line) >= min_width and not PROSE_BREAK_RE.search(line):
            wrapped += 1
    return wrapped >= max(1, min_lines - 1)


def wrapping_findings(root: Path, *, min_width: int, min_lines: int) -> list[Finding]:
    """Scan maintained Markdown files under ``root`` for hard wrapping."""
    findings: list[Finding] = []
    for path in iter_markdown_files(root):
        if path.name == "LICENSE.md":
            continue
        tokens = MARKDOWN.parse(path.read_text(encoding="utf-8"))
        quote_depth = 0
        for block, inline in pairwise(tokens):
            if block.tag == "blockquote":
                quote_depth += block.nesting
            if block.type != "paragraph_open" or quote_depth:
                continue
            if likely_hard_wrapped(inline, min_width=min_width, min_lines=min_lines):
                assert block.map is not None
                preview = " ".join(line.strip() for line in inline.content.splitlines())
                findings.append(
                    Finding(path.relative_to(root), block.map[0] + 1, preview[:120])
                )
    return findings


def main() -> int:
    parser = argparse.ArgumentParser(description="Check Markdown hard wrapping.")
    parser.add_argument(
        "root",
        nargs="?",
        default=Path(__file__).resolve().parents[2],
        type=Path,
        help="repository root to scan",
    )
    parser.add_argument("--min-width", type=int, default=1)
    parser.add_argument("--min-lines", type=int, default=2)
    args = parser.parse_args()

    root = args.root.resolve()
    findings = wrapping_findings(
        root,
        min_width=args.min_width,
        min_lines=args.min_lines,
    )
    if findings:
        print("Likely hard-wrapped Markdown prose:", file=sys.stderr)
        for finding in findings:
            print(
                f"- {finding.path}:{finding.line}: {finding.preview}",
                file=sys.stderr,
            )
        return 1
    print("Markdown prose wrapping ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
