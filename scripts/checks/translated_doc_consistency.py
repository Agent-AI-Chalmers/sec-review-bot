#!/usr/bin/env python3
"""Check translated structure, fact markers, and shell command examples.

Compare shell examples as text within corresponding sections. Prose and
non-shell examples may be localized and still need human review.
"""

import argparse
import re
import subprocess
import sys
from collections import Counter
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from pathlib import Path

from scripts.checks.markdown_utils import MARKDOWN, tracked_files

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


def translated_doc_pairs(root: Path, failures: list[str]) -> list[tuple[str, str]]:
    """Use the same Git listing for translations and their English sources."""
    try:
        tracked = set(tracked_files(root, "*.md"))
    except OSError, subprocess.CalledProcessError:
        tracked = None
        translations = sorted(root.rglob("*.zh.md"))
    else:
        translations = sorted(
            path
            for path in tracked
            if path.name.endswith(".zh.md") and not path.name.startswith("TEMP_")
        )

    pairs: list[tuple[str, str]] = []
    for path in translations:
        translated = path.relative_to(root)
        if any(part in {".git", "dist", "node_modules"} for part in translated.parts):
            continue
        english = translated.with_name(translated.name.removesuffix(".zh.md") + ".md")
        if tracked is not None and root / english not in tracked:
            failures.append(
                f"{translated} has no tracked English source pair: {english}"
            )
            continue
        pairs.append((str(english), str(translated)))
    return pairs


@dataclass
class Section:
    heading: Heading | None = None
    markers: list[str] = field(default_factory=list)
    shell_blocks: list[list[tuple[int, str]]] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    blocks: Counter[str] = field(default_factory=Counter)

    @property
    def line(self) -> int:
        """Return the heading line, or line one for the document preamble."""
        return self.heading.line if self.heading else 1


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
        elif token.type == "inline":
            for child in token.children or []:
                if child.type != "link_open":
                    continue
                title = child.attrGet("title")
                if isinstance(title, str) and re.fullmatch(
                    r"checked=[0-9]{4}-[0-9]{2}-[0-9]{2}", title
                ):
                    section.markers.append(f"{title}; source={child.attrGet('href')}")
        elif token.type == "fence":
            assert token.map is not None
            start, end = token.map
            # CommonMark implicitly closes a fence at EOF or at the end of a
            # container. Only the former is a documentation error here.
            if end == line_count and end - start == token.content.count("\n") + 1:
                section.errors.append(f"{path}:{start + 1}: unclosed code fence")
            info = token.info.split(maxsplit=1)
            if info and info[0].lower() in SHELL_LANGUAGES:
                # Only standalone comments can be translated. A # on a command
                # line may be part of an argument, so keep the entire line.
                commands = [
                    (number, line)
                    for number, line in enumerate(token.content.split("\n"), start + 2)
                    if line.strip(" \t") and not line.lstrip(" \t").startswith("# ")
                ]
                if commands:
                    section.shell_blocks.append(commands)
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


def _shell_differences(
    english: str, translated: str, source: Section, translation: Section
) -> list[str]:
    """Align commands by text and keep the original line numbers for diagnostics."""
    left, right = source.shell_blocks, translation.shell_blocks
    expected = [tuple(text for _, text in block) for block in left]
    actual = [tuple(text for _, text in block) for block in right]
    differences = []
    if len(left) != len(right):
        differences.append(f"shell block counts differ: {len(left)} != {len(right)}")
        # A missing example can shift every later block. Match whole examples
        # first so repeated setup commands stay with the right example.
        blocks = SequenceMatcher(None, expected, actual, autojunk=False)
        for change, i1, i2, j1, j2 in blocks.get_opcodes():
            if change == "equal":
                continue
            for block in left[i1:i2]:
                differences.extend(f"- {english}:{n} {text!r}" for n, text in block)
            for block in right[j1:j2]:
                differences.extend(f"+ {translated}:{n} {text!r}" for n, text in block)
        return differences

    for index, (before, after) in enumerate(zip(expected, actual, strict=True)):
        if before == after:
            continue
        commands = SequenceMatcher(None, before, after, autojunk=False)
        for change, i1, i2, j1, j2 in commands.get_opcodes():
            if change == "equal":
                continue
            differences.extend(
                f"- {english}:{n} {text!r}" for n, text in left[index][i1:i2]
            )
            differences.extend(
                f"+ {translated}:{n} {text!r}" for n, text in right[index][j1:j2]
            )
    return differences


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
    if not translated_path.is_file():
        return [f"Missing translation: {translated}"]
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
        differences = _shell_differences(
            english, translated, english_section, translated_section
        )
        if differences:
            failures.append(
                f"shell examples differ in {english} and {translated}:\n  "
                + "\n  ".join(differences)
            )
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
    for english, translated in translated_doc_pairs(root, failures):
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
