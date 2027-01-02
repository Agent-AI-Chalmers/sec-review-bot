# Suggestion Comment Design

Language: English | [中文](SUGGESTION_COMMENT_DESIGN.zh.md)

## Goal

Map the patch diff into GitHub PR review suggestions so reviewers can apply a focused fix directly from the PR UI. For example:

![Suggestion](../../../assets/screenshots/suggestion.png)

These comments provide an apply-suggestion action anchored to changed lines. Summary comments explain issues and patches describe edits; neither provides the same inline action.

Sources:

- [GitHub REST API - Create a review for a pull request](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request)
- [GitHub REST API - Create a review comment for a pull request](https://docs.github.com/en/rest/pulls/comments)
- [GitHub Docs - Reviewing proposed changes in a pull request](https://docs.github.com/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/reviewing-proposed-changes-in-a-pull-request)

## Inline Suggestion Scope

GitHub suggestions are review comments anchored to the PR diff, so they cannot carry an arbitrary patch. GitHub requires each inline suggestion to:

- target a file already present in the PR changed-file set.
- anchor to a line interval visible in the PR diff.

This workflow emits suggestions only for the part of a mitigation patch that maps to those PR-visible lines. Mitigation edits outside the PR diff may remain in the mitigation diff, but they fall back to the standard summary path instead of being forced into inline suggestions.

## Implementation

### Eligibility Rules

Emit suggestion candidates when a mitigation patch exists and at least one patch hunk can be anchored to a PR-visible diff hunk. Each candidate must meet these conditions:

1. Patch file exists in PR changed-file set and has PR patch content.
2. Patch hunk produces a suggestion block; deletion allows empty replacement content.
3. Patch hunk can be anchored to a right-side (current-version) PR diff interval.

This is a partial-admission pipeline:

- Each edit is evaluated independently, even when several edits share a hunk.
- Skipped entries are reported in the suggestion manifest under `unmapped_changes`.

### Mapping Pipeline

#### 1. Parse the mitigation diff

Parse the unified diff into per-file hunks.

#### 2. Restrict to PR-visible files

Keep only patch files that are in the run's review window: the whole pull request, or for an incremental review only the files changed since the previously reviewed head. These entries carry the changed-file metadata and patch hunks that step 4 anchors against.

#### 3. Build suggestion replacements and bodies

Split each patch hunk into suggestion blocks of consecutive added and removed lines:

- Replacements use the added lines as replacement text.
- Deletions use empty replacement text.
- Pure insertions and replacements with a single blank line include a neighboring context line. Preserving that line distinguishes a blank line from a deletion in both LF and CRLF files.
- Put the replacement text in a `suggestion` code block. Use a fence longer than any run of backticks in the text.

#### 4. Build review anchors from overlapping PR patch hunks

<!-- doc-default: github-integration.suggestion-anchor; source=apps/github-integration/src/reviews/pull-requests/suggestion-service.ts -->

Use the right side of the PR diff, which represents the current file. A replacement must fit entirely within one visible hunk, including any required context. Applying the full replacement to only the visible lines would leave part of the original text behind. An insertion needs a visible neighbor. A pure deletion can target just the intersection with the first overlapping hunk. Report edits without a valid anchor in `unmapped_changes`.

#### 5. Publish one review with all inline suggestions

Create one PR review containing:

- inline suggestion comments (`path`, `body`, `line`, `side`, optional `start_line`, `start_side`)
- `commit_id = head_sha`

### Fallback Behavior

When no candidate is emitted:

1. Do not publish inline suggestions.
2. Publish the standard top-level PR summary comment.

This keeps behavior deterministic and avoids weakly anchored or misleading inline edits.

<!-- doc-default: github-integration.unmapped-ranges; source=apps/github-integration/src/reviews/pull-requests/publish.ts -->

When only some edits can be anchored, publish those suggestions inline. The `Unmapped Mitigation Changes` section of the review body lists the first 10 missed edits and gives the number of any remaining edits.

Each range covers just the missed edit, excluding surrounding context. `new` refers to the proposed file after applying the patch. For a pure deletion, `old` points to the removed lines in the PR head.
