#!/usr/bin/env python3
"""Check repository-local Markdown links.

This intentionally ignores external URLs, pure anchor links, generated output,
virtual environments, and dependency directories. It is meant to catch broken
relative links after documentation moves such as `docs/contracts` -> `contracts`.
"""

import argparse
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlparse

from scripts.checks.markdown_utils import iter_markdown_files, markdown_lines

INLINE_LINK_RE = re.compile(r"!?\[[^\]]*]\(\s*")
LINK_END_RE = re.compile(r"""(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)""")
REFERENCE_DEF_RE = re.compile(
    r"^ {0,3}\[[^\]]+]:\s+(?:<([^<>\n]+)>|(\S+))", re.MULTILINE
)


def local_target(link: str) -> str | None:
    parsed = urlparse(link)
    if parsed.scheme or parsed.netloc:
        return None
    if link.startswith(("#", "mailto:")):
        return None
    return unquote(parsed.path)


def inline_destination(body: str, start: int) -> str | None:
    """A closing parenthesis can belong to the path or to the surrounding link."""
    if body.startswith("<", start):
        end = body.find(">", start + 1)
        if end < 0 or "\n" in body[start:end]:
            return None
        target = body[start + 1 : end]
        end += 1
    else:
        end = start
        depth = 0
        while end < len(body) and not body[end].isspace():
            if body[end] == "\\" and end + 1 < len(body) and body[end + 1] in "()\\":
                end += 2
                continue
            if body[end] == "(":
                depth += 1
            elif body[end] == ")":
                if not depth:
                    break
                depth -= 1
            end += 1
        if depth:
            return None
        target = body[start:end]
    if target and LINK_END_RE.match(body, end):
        return re.sub(r"\\([()\\])", r"\1", target)
    return None


def markdown_links(markdown: str) -> list[str]:
    body = "\n".join(markdown_lines(markdown))
    links = [
        target
        for match in INLINE_LINK_RE.finditer(body)
        if (target := inline_destination(body, match.end()))
    ]
    links.extend(match[1] or match[2] for match in REFERENCE_DEF_RE.finditer(body))
    return links


def missing_links(root: Path) -> list[str]:
    failures: list[str] = []
    for markdown_file in iter_markdown_files(root):
        markdown = markdown_file.read_text(encoding="utf-8")
        for link in markdown_links(markdown):
            target = local_target(link)
            if target is None:
                continue
            target_path = (markdown_file.parent / target).resolve()
            try:
                target_path.relative_to(root)
            except ValueError:
                failures.append(
                    f"{markdown_file.relative_to(root)} -> {link} escapes repository"
                )
                continue
            if not target_path.exists():
                failures.append(f"{markdown_file.relative_to(root)} -> {link}")
    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description="Check local Markdown links.")
    parser.add_argument(
        "root",
        nargs="?",
        default=Path(__file__).resolve().parents[2],
        type=Path,
        help="repository root to scan",
    )
    args = parser.parse_args()

    root = args.root.resolve()
    failures = missing_links(root)
    if failures:
        print("Broken local Markdown links:", file=sys.stderr)
        for failure in failures:
            print(f"- {failure}", file=sys.stderr)
        return 1
    print("Markdown local links ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
