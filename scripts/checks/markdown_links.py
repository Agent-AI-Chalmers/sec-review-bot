#!/usr/bin/env python3
"""Check repository-local Markdown links.

This intentionally ignores external URLs, pure anchor links, generated output,
virtual environments, and dependency directories. It is meant to catch broken
relative links after documentation moves such as `docs/contracts` -> `contracts`.
"""

import argparse
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

from scripts.checks.markdown_utils import MARKDOWN, iter_markdown_files


def local_target(link: str) -> str | None:
    parsed = urlsplit(link)
    if parsed.scheme or parsed.netloc or not parsed.path:
        return None
    return unquote(parsed.path)


def markdown_links(markdown: str) -> list[str]:
    """Check reference destinations once, including unused definitions."""
    links: list[str] = []
    for token in MARKDOWN.parse(markdown):
        if token.type == "definition":
            links.append(token.meta["url"])
        elif token.type == "inline":
            for child in token.children or ():
                if "label" in child.meta:
                    continue
                if child.type == "link_open":
                    links.append(str(child.attrs["href"]))
                elif child.type == "image":
                    links.append(str(child.attrs["src"]))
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
            inside = target_path.is_relative_to(root)
            if inside and target_path.exists():
                continue
            display = MARKDOWN.normalizeLinkText(link)
            message = f"{markdown_file.relative_to(root)} -> {display}"
            if not inside:
                message += " escapes repository"
            failures.append(message)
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
