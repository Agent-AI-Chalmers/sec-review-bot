#!/usr/bin/env python3
"""Check translated structure, fact markers, and shell command examples.

Prose and non-shell examples may be localized. Compare machine-readable content
within corresponding heading sections, allowing translated shell comments and
formatting differences. This is a structural check, not a semantic translation
review or a full Markdown/shell parser.
"""

import argparse
import os
import re
import shlex
import subprocess
import sys
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

from scripts.checks.markdown_utils import MARKDOWN

SHELL_LANGUAGES = {"bash", "sh", "shell", "zsh"}
FACT_MARKER_RE = re.compile(
    r"<!--\s*(doc-(?:default|time-sensitive):.*?)\s*-->\s*", re.DOTALL
)
NUMBERED_HEADING_RE = re.compile(r"^(\d+(?:\.\d+)*)\.\s+")


@dataclass(frozen=True)
class Heading:
    line: int
    level: int
    number: str | None
    text: str

    @property
    def signature(self) -> tuple[int, str | None]:
        """Return the heading structure that must survive translation."""
        return (self.level, self.number)


def translated_doc_pairs(root: Path) -> list[tuple[str, str]]:
    """Return root-relative source/translation pairs outside generated directories."""
    pairs: list[tuple[str, str]] = []
    for translated_path in translated_doc_paths(root):
        if any(
            part in {".git", "dist", "node_modules"} for part in translated_path.parts
        ):
            continue
        english_path = translated_path.with_name(
            translated_path.name.removesuffix(".zh.md") + ".md"
        )
        pairs.append(
            (
                str(english_path.relative_to(root)),
                str(translated_path.relative_to(root)),
            )
        )
    return pairs


def translated_doc_paths(root: Path) -> list[Path]:
    """List tracked translations, falling back to a filesystem scan if Git fails.

    The Git listing excludes TEMP_ files; the fallback includes all *.zh.md files.
    """
    try:
        completed = subprocess.run(
            ["git", "-C", str(root), "ls-files", "-z", "*.zh.md"],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
    except OSError, subprocess.CalledProcessError:
        return sorted(root.rglob("*.zh.md"))

    return sorted(
        root / path
        for path in os.fsdecode(completed.stdout).split("\0")
        if path and not Path(path).name.startswith("TEMP_")
    )


@dataclass
class Section:
    heading: Heading | None = None
    markers: list[str] = field(default_factory=list)
    shell_tokens: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    blocks: Counter[str] = field(default_factory=Counter)

    @property
    def line(self) -> int:
        """Return the heading line, or line one for the document preamble."""
        return self.heading.line if self.heading else 1


def shell_tokens(code: str) -> list[str]:
    """Normalize examples without discarding quoted data or URL fragments."""
    cleaned: list[str] = []
    quote: str | None = None
    word_start = True
    index = 0
    while index < len(code):
        char = code[index]
        if char == "\\" and quote != "'" and index + 1 < len(code):
            following = code[index + 1]
            if following != "\n":
                cleaned.extend((char, following))
                word_start = False
            index += 2
            continue
        if quote is not None:
            cleaned.append(char)
            if char == quote:
                quote = None
        elif char in {"'", '"'}:
            quote = char
            cleaned.append(char)
            word_start = False
        elif char == "#" and word_start:
            end = code.find("\n", index)
            index = end if end >= 0 else len(code)
            continue
        else:
            cleaned.append(char)
            word_start = char.isspace() or char in ";&|()<>"
        index += 1

    lexer = shlex.shlex("".join(cleaned), posix=True, punctuation_chars=";&|()\n")
    lexer.whitespace = " \t\r"
    lexer.whitespace_split = True
    lexer.commenters = ""
    tokens: list[str] = []
    for token in lexer:
        if token == "":
            tokens.append(token)
            continue
        # shlex groups adjacent punctuation, including blank lines. Preserve
        # command boundaries but ignore extra blank lines around comments.
        parts = re.split(r"(\n+)", token) if set(token) <= set(";&|()\n") else [token]
        for part in parts:
            if not part:
                continue
            if set(part) == {"\n"}:
                if tokens and tokens[-1] != "\n":
                    tokens.append("\n")
            else:
                tokens.append(part)
    if tokens and tokens[-1] == "\n":
        tokens.pop()
    return tokens


def _collect_shell_example(section: Section, code: str, path: Path, start: int) -> None:
    """Append normalized commands with a block boundary, or record a parse error."""
    try:
        tokens = shell_tokens(code)
    except ValueError as error:
        section.errors.append(f"{path}:{start}: invalid shell example: {error}")
    else:
        if tokens:
            if section.shell_tokens:
                section.shell_tokens.append("\n")
            section.shell_tokens.extend(tokens)


def sections(path: Path) -> list[Section]:
    """Group markers, examples, and advisory block counts by top-level heading."""
    text = path.read_text(encoding="utf-8")
    # Count only Markdown line endings. Terminate the last line so the parser
    # includes it even when it contains only spaces or tabs.
    if not text.endswith("\n"):
        text += "\n"
    line_count = text.count("\n")
    tokens = MARKDOWN.parse(text)
    result = [Section()]
    parents: list[str] = []
    for index, token in enumerate(tokens):
        section = result[-1]
        if token.type == "heading_open" and not parents:
            assert token.map is not None
            title = tokens[index + 1].content
            number = NUMBERED_HEADING_RE.match(title)
            heading = Heading(
                token.map[0] + 1,
                int(token.tag[1]),
                number[1] if number else None,
                title,
            )
            result.append(Section(heading=heading))
        elif token.type == "html_block":
            if marker := FACT_MARKER_RE.fullmatch(token.content):
                section.markers.append(" ".join(marker[1].split()))
        elif token.type == "fence":
            assert token.map is not None
            start, end = token.map
            # CommonMark implicitly closes a fence at EOF or at the end of a
            # container. Only the former is a documentation error here.
            if end == line_count and end - start == token.content.count("\n") + 1:
                section.errors.append(f"{path}:{start + 1}: unclosed code fence")
            info = token.info.split(maxsplit=1)
            if info and info[0].lower() in SHELL_LANGUAGES:
                # The newline before the closing fence cannot continue a command.
                code = token.content.removesuffix("\n")
                _collect_shell_example(section, code, path, start + 1)
            else:
                section.blocks["example"] += 1
        elif token.type == "list_item_open":
            section.blocks["list item"] += 1
        elif token.type == "tr_open":
            section.blocks["table row"] += 1
        elif token.type == "paragraph_open" and "list_item_open" not in parents:
            content = tokens[index + 1].content
            # The standard translation disclaimer has no English counterpart.
            if not (content.startswith("本文为 ") and "的中文译文" in content):
                kind = (
                    "blockquote paragraph"
                    if "blockquote_open" in parents
                    else "paragraph"
                )
                section.blocks[kind] += 1

        if token.nesting == 1:
            parents.append(token.type)
        elif token.nesting == -1:
            parents.pop()
    return result


def _shell_difference(expected: list[str], actual: list[str]) -> str | None:
    """Describe the first token mismatch with nearby context, or return None."""
    if expected == actual:
        return None
    index = next(
        (i for i, (x, y) in enumerate(zip(expected, actual)) if x != y),
        min(len(expected), len(actual)),
    )
    return (
        f"shell examples differ near token {index + 1}: "
        f"{expected[index : index + 5]!r} != {actual[index : index + 5]!r}"
    )


def _section_structure_failures(
    english: str,
    translated: str,
    english_sections: list[Section],
    translated_sections: list[Section],
) -> list[str]:
    """Collect parse and heading errors that prevent reliable content comparison.

    Unequal section counts stop positional heading checks; otherwise both parse
    errors and heading signature mismatches are reported before content checks.
    """
    failures = [
        error
        for section in english_sections + translated_sections
        for error in section.errors
    ]
    if len(english_sections) != len(translated_sections):
        return failures + [
            f"{english} and {translated} have different heading counts: {len(english_sections) - 1} != {len(translated_sections) - 1}"
        ]
    for english_section, translated_section in zip(
        english_sections, translated_sections
    ):
        if (
            english_section.heading
            and translated_section.heading
            and english_section.heading.signature
            != translated_section.heading.signature
        ):
            failures.append(
                f"{english}:{english_section.line} and {translated}:{translated_section.line} heading structures differ: {english_section.heading.signature} {english_section.heading.text!r} != {translated_section.heading.signature} {translated_section.heading.text!r}"
            )
    return failures


def pair_failures(
    root: Path, english: str, translated: str, warnings: list[str] | None = None
) -> list[str]:
    """Return hard failures and optionally append advisory block-count warnings.

    Missing sources, parse errors, or heading mismatches stop content comparison
    so markers and commands are compared only between reliably aligned sections.
    The supplied warnings list is mutated; advisory differences never fail a pair.
    """
    english_path = root / english
    translated_path = root / translated
    if not english_path.is_file():
        return [f"{translated} has no English source pair: {english}"]
    english_sections = sections(english_path)
    translated_sections = sections(translated_path)
    failures = _section_structure_failures(
        english, translated, english_sections, translated_sections
    )
    if failures:
        return failures
    for english_section, translated_section in zip(
        english_sections, translated_sections
    ):
        location = f"{english}:{english_section.line} and {translated}:{translated_section.line}"
        if warnings is not None and english_section.blocks != translated_section.blocks:
            warnings.append(
                f"{location} content block counts differ: {dict(english_section.blocks)} != {dict(translated_section.blocks)}"
            )
        missing = Counter(english_section.markers) - Counter(translated_section.markers)
        extra = Counter(translated_section.markers) - Counter(english_section.markers)
        if missing or extra:
            failures.append(
                f"{location} fact markers differ: missing {dict(missing)}, extra {dict(extra)}"
            )
        shell_difference = _shell_difference(
            english_section.shell_tokens, translated_section.shell_tokens
        )
        if shell_difference is not None:
            failures.append(f"{location} {shell_difference}")
    return failures


def main() -> int:
    """Report repository drift and return a failing exit code for hard errors only."""
    parser = argparse.ArgumentParser(
        description="Check translated Markdown headings, fact markers, and shell examples."
    )
    parser.add_argument(
        "root",
        nargs="?",
        default=Path(__file__).resolve().parents[2],
        type=Path,
        help="repository root to scan",
    )
    args = parser.parse_args()

    root = args.root.resolve()
    failures: list[str] = []
    warnings: list[str] = []
    for english, translated in translated_doc_pairs(root):
        failures.extend(pair_failures(root, english, translated, warnings))

    for warning in warnings:
        print(
            f"Possible translation omission (review only): {warning}", file=sys.stderr
        )

    if failures:
        print("Translated document structure or example drift:", file=sys.stderr)
        for failure in failures:
            print(f"- {failure}", file=sys.stderr)
        return 1

    print("Translated document headings, fact markers, and shell examples ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
