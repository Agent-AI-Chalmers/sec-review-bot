#!/usr/bin/env python3
"""Check that local Markdown links work in a fresh checkout."""

import argparse
import os
import sys
from copy import copy
from html.parser import HTMLParser
from pathlib import Path, PureWindowsPath
from urllib.parse import unquote, urlsplit

from scripts.checks.markdown_utils import MARKDOWN, tracked_files

# markdown-it normally discards file URLs before they reach the token stream.
# Only the link checker needs to see them. It never renders Markdown.
_LINK_PARSER = copy(MARKDOWN)
_LINK_PARSER.validateLink = lambda url: (
    url.lower().startswith("file:") or MARKDOWN.validateLink(url)
)


class _HtmlLinks(HTMLParser):
    def __init__(self, links: list[str]) -> None:
        super().__init__()
        self.links = links

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in {"img", "a"}:
            target = dict(attrs).get("src" if tag == "img" else "href")
            if target:
                self.links.append(target)


def markdown_links(markdown: str) -> list[str]:
    """Check reference destinations once, including unused definitions."""
    links: list[str] = []
    for token in _LINK_PARSER.parse(markdown):
        if token.type == "definition":
            links.append(token.meta["url"])
        elif token.type == "html_block":
            _HtmlLinks(links).feed(token.content)
        elif token.type == "inline":
            for child in token.children or ():
                if "label" in child.meta:
                    continue
                if child.type == "link_open":
                    links.append(str(child.attrs["href"]))
                elif child.type == "html_inline":
                    _HtmlLinks(links).feed(child.content)
                elif child.type == "image":
                    links.append(str(child.attrs["src"]))
    return links


def missing_links(root: Path) -> list[str]:
    failures: list[str] = []
    files = tracked_files(root)
    tracked = set(files)
    for path in files:
        tracked.update(path.parents)
    for markdown_file in files:
        if markdown_file.suffix != ".md" or not markdown_file.is_file():
            continue
        markdown = markdown_file.read_text(encoding="utf-8")
        for link in markdown_links(markdown):
            parsed = urlsplit(link)
            message = f"{markdown_file.relative_to(root)} -> {MARKDOWN.normalizeLinkText(link)}"
            if parsed.scheme:
                if parsed.scheme == "file":
                    failures.append(f"{message} local file URL")
                # urlsplit treats a Windows drive letter as a URL scheme.
                elif (
                    len(parsed.scheme) == 1
                    and PureWindowsPath(unquote(link)).is_absolute()
                ):
                    failures.append(f"{message} absolute filesystem path")
                continue
            if parsed.netloc or not parsed.path:
                continue
            decoded = unquote(parsed.path)
            path = Path(decoded)
            if path.is_absolute():
                failures.append(f"{message} absolute filesystem path")
                continue
            target = markdown_file.parent / path
            resolved = target.resolve()
            if not resolved.is_relative_to(root):
                failures.append(f"{message} escapes repository")
            # Check the original spelling before Path drops trailing slashes or folds "..".
            elif not os.path.exists(os.path.join(markdown_file.parent, decoded)):
                failures.append(message)
            # Both the link itself and its resolved destination must survive checkout.
            elif (
                Path(os.path.abspath(target)) not in tracked or resolved not in tracked
            ):
                failures.append(f"{message} not tracked by Git")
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
