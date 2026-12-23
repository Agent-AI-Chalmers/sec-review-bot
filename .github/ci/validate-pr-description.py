import os
import re
import sys
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

REQUIRED_SECTIONS = ("Summary", "Compatibility")
COMPATIBILITY_CLASSIFICATIONS = (
    "No compatibility impact",
    "Backward-compatible behavior change",
    "Breaking change",
)
OPTION_PATTERN = re.compile(
    r"^ {0,3}[-*][ \t]+\[([ xX])\][ \t]+(.+?)[ \t]*\.?[ \t]*$", re.MULTILINE
)

FENCE_RE = re.compile(r"^ {0,3}(`{3,}(?=[^`]*$)|~{3,})")
LIST_PREFIX = re.compile(r"^ {0,3}(?:[-+*]|\d+[.)]) {1,4}(?! )")
QUOTE_PREFIX = re.compile(r" {0,3}>[ \t]?")
BLOCK_COMMENT = re.compile(r"^ {0,3}<!--")
ATX_HEADING = re.compile(r"^ {0,3}#{1,6}(?:\s|$)")
INLINE_MARKUP = re.compile(r"\\.|(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|<!--.*?-->", re.DOTALL)


@dataclass
class Fence:
    delimiter: str = ""
    indent: int = 0
    quote_depth: int = 0

    def consume(self, line: str) -> bool:
        """Measure indentation inside the current quote and list item."""
        depth = offset = 0
        while prefix := QUOTE_PREFIX.match(line, offset):
            # An extra '>' is literal code unless the line left the list item.
            if (
                self.delimiter
                and depth == self.quote_depth
                and line.startswith(" " * self.indent, offset)
            ):
                break
            offset = prefix.end()
            depth += 1
        line = line[offset:].expandtabs(4)
        if depth != self.quote_depth or (
            line.strip() and not line.startswith(" " * self.indent)
        ):
            self.quote_depth = depth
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
            return True
        return False


def _visible_inline(match: re.Match[str]) -> str:
    if match[0].startswith("\\"):
        return match[0]
    # Code counts as content in a PR summary, but its examples are not markup.
    return "`…`" if match[1] else " "


def visible_lines(markdown: str) -> Iterator[str]:
    """Ignore template comments and example markup without installing dependencies."""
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
    if comment_line is not None:
        raise ValueError(f"Unclosed HTML comment starting on line {comment_line}.")


def required_sections(body: str) -> dict[str, list[str]]:
    sections: dict[str, list[str]] = {}
    current_section: str | None = None

    for line in visible_lines(body):
        heading = re.fullmatch(r" {0,3}##\s+(.+?)\s*", line)
        if heading:
            current_section = heading.group(1)
            if current_section in REQUIRED_SECTIONS:
                if current_section in sections:
                    raise ValueError(
                        f"Duplicate required section: ## {current_section}"
                    )
                sections[current_section] = []
            continue
        if current_section in sections:
            sections[current_section].append(line)

    for section in REQUIRED_SECTIONS:
        if section not in sections:
            raise ValueError(f"Missing required section: ## {section}")
        if not any(line.strip() for line in sections[section]):
            raise ValueError(f"Required section is empty: ## {section}")
    return sections


def validate_compatibility(lines: list[str]) -> None:
    compatibility = "\n".join(lines)
    options = [
        (marker.lower() == "x", classification)
        for marker, classification in OPTION_PATTERN.findall(compatibility)
    ]
    seen = [
        classification
        for _, classification in options
        if classification in COMPATIBILITY_CLASSIFICATIONS
    ]
    missing = [
        classification
        for classification in COMPATIBILITY_CLASSIFICATIONS
        if classification not in seen
    ]
    duplicates = [
        classification
        for classification in COMPATIBILITY_CLASSIFICATIONS
        if seen.count(classification) > 1
    ]
    unknown = [
        classification
        for _, classification in options
        if classification not in COMPATIBILITY_CLASSIFICATIONS
    ]
    if missing or duplicates or unknown:
        supported = ", ".join(COMPATIBILITY_CLASSIFICATIONS)
        raise ValueError(
            "## Compatibility must contain each supported checkbox exactly once: "
            f"{supported}"
        )

    selected = [classification for checked, classification in options if checked]
    if not selected:
        raise ValueError("No compatibility classification is selected.")
    if len(selected) > 1:
        raise ValueError(
            "Multiple compatibility classifications are selected: "
            + ", ".join(selected)
        )

    if selected[0] == "Breaking change":
        explanation = OPTION_PATTERN.sub("", compatibility).strip()
        if not explanation:
            raise ValueError(
                "Breaking change must describe what breaks and how callers or "
                "operators migrate."
            )


def validate_pull_request_description(body: str, author: str = "") -> None:
    if author == "dependabot[bot]":
        if not body.strip():
            raise ValueError("Dependabot pull request description is empty.")
        return

    sections = required_sections(body)
    validate_compatibility(sections["Compatibility"])


def main() -> int:
    body = (
        Path(sys.argv[1]).read_text(encoding="utf-8")
        if len(sys.argv) > 1
        else os.environ.get("PR_BODY", "")
    )
    try:
        validate_pull_request_description(body, os.environ.get("PR_AUTHOR", ""))
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
