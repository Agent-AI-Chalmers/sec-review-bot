"""Bounded reading context; the stage still applies the original complete patch."""

from sec_review_agents.review_stages.mitigation.result import MitigationStageResult
from sec_review_agents.utils.markdown import code_block

MAX_INLINE_PATCH_BYTES = 64 * 1024
MAX_INLINE_PATCH_LINES = 2000
MAX_INLINE_PATCH_FILES = 100


def mitigation_summary(result: MitigationStageResult | None) -> dict[str, object]:
    changes = result.file_changes if result is not None else []
    return {
        "overview": result.overview if result is not None else None,
        "changed_files": [
            {"path": change["path"], "status": change["status"]}
            for change in changes[:MAX_INLINE_PATCH_FILES]
        ],
        "omitted_file_count": max(0, len(changes) - MAX_INLINE_PATCH_FILES),
    }


def render_patch_context(patch: str) -> str:
    # Only an unprefixed marker is Git metadata. Added/context lines in a text
    # hunk have a prefix, even if their content mentions a binary patch marker.
    lines: list[str] = []
    in_binary_payload = False
    file_count = 0
    for line in patch.splitlines(keepends=True):
        if line.startswith("diff --git "):
            in_binary_payload = False
            file_count += 1
        if line.rstrip("\r\n") == "GIT binary patch":
            in_binary_payload = True
            lines.append(
                "[Binary payload omitted; inspect the applied workspace file.]\n"
            )
        elif not in_binary_payload:
            lines.append(line)
    reading_diff = "".join(lines)
    oversized = (
        len(reading_diff.encode("utf-8")) > MAX_INLINE_PATCH_BYTES
        or len(reading_diff.splitlines()) > MAX_INLINE_PATCH_LINES
        or file_count > MAX_INLINE_PATCH_FILES
    )
    notice = (
        "The complete patch has already been applied to your workspace. "
        "Binary payloads are omitted from this reading view; file paths and Git "
        "change metadata are retained when the diff fits the inline budget. "
        "Inspect affected files and their references in the workspace as needed."
    )
    if oversized:
        body = (
            f"Inline diff omitted because it exceeds the reading budget "
            f"({MAX_INLINE_PATCH_BYTES} UTF-8 bytes, {MAX_INLINE_PATCH_LINES} lines, "
            f"or {MAX_INLINE_PATCH_FILES} files). "
            "Use the mitigation file list and inspect the applied workspace; "
            "the file list may also be incomplete as indicated by omitted_file_count."
        )
    else:
        body = code_block("diff", reading_diff)
    return "\n\n".join(["# Workspace Patch", notice, body])
