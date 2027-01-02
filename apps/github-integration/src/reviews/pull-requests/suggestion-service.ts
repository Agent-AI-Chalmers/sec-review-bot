import { TextDecoder } from 'node:util'

import type { Octokit } from 'octokit'

import type { PullRequestReviewEvent } from '../../github/comment-service.ts'
import type { PersistedPullRequest } from '../../review-runs/publish-context.ts'
import type { ReviewRecord } from '../review-record.ts'
import { codeBlock } from '../view-utils.ts'
import { publishPullRequestSuggestionReview } from './suggestion-comments.ts'

// This file is the pull-request suggestion pipeline.
// It owns local suggestion artifacts and the policy that decides whether a
// mitigation patch can be promoted into GitHub inline suggestions.
// Patch parsing and candidate shaping stay here, while the GitHub review
// comment publication adapter stays next to the suggestion pipeline.

interface HunkHeader {
  old_start: number
  old_count: number
  new_start: number
  new_count: number
}

interface WorkspaceHunk {
  header: HunkHeader
  lines: string[]
}

interface WorkspacePatchFile {
  path: string
  hunks: WorkspaceHunk[]
  path_error: string | null
}

interface PullRequestFile {
  filename: string
  patch?: string | null
}

interface SuggestionCandidate {
  path: string
  side: 'RIGHT'
  start_line: number
  line: number
  replacement: string
  body: string
}

interface UnmappedSuggestionChange {
  path: string
  reason: string
  hunk?: HunkHeader
}

export interface SuggestionManifest {
  generated_at: string
  strategy: 'multi-file-multi-hunk'
  candidates: SuggestionCandidate[]
  unmapped_changes: UnmappedSuggestionChange[]
  skipped_reason: string | null
}

export interface SuggestionPublishedResult {
  published_at: string
  review_id: number | string
  html_url: string
  state: string
  count: number
  reused: boolean
  comments: Array<{
    path: string
    line: number
    start_line: number
  }>
}

interface WorkspaceSuggestionBlock {
  start_line: number
  line: number
  replacement: string
}

function parseHunkHeader(headerLine: string): HunkHeader | null {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(headerLine)

  if (!match) {
    return null
  }

  return {
    old_start: Number(match[1]),
    old_count: Number(match[2] ?? '1'),
    new_start: Number(match[3]),
    new_count: Number(match[4] ?? '1')
  }
}

function parseWorkspacePatch(patch_content: string): WorkspacePatchFile[] {
  // Git keeps CRLF from file contents. Markdown treats the CR as part of the
  // line ending, so it cannot distinguish a blank replacement from deletion.
  const lines = patch_content.split(/\r?\n/)
  const files: WorkspacePatchFile[] = []
  let current_file: WorkspacePatchFile | null = null
  let current_hunk: WorkspaceHunk | null = null

  for (const line of lines) {
    if (line.startsWith('diff --git ') || line.startsWith('diff -ruN ')) {
      // File headers below identify paths unambiguously even when names contain
      // spaces or " b/". Keep the diff header as a diagnostic if parsing fails.
      current_file = {
        path: line,
        hunks: [],
        path_error: 'Patch entry has no readable destination path.'
      }

      current_hunk = null

      files.push(current_file)

      continue
    }

    if (!current_file) {
      continue
    }

    if (!current_hunk && line.startsWith('+++ ')) {
      try {
        const path = decodeGitPatchPath(line.slice(4))
        if (!path.startsWith('b/')) {
          throw new Error('Patch destination is not a repository file.')
        }
        current_file.path = path.slice(2)
        current_file.path_error = null
      } catch (error) {
        current_file.path_error = String(error)
      }
      continue
    }

    if (line.startsWith('@@ ')) {
      const header = parseHunkHeader(line)

      if (!header) {
        current_hunk = null
        continue
      }

      current_hunk = {
        header,
        lines: []
      }
      current_file.hunks.push(current_hunk)
      continue
    }

    if (current_hunk && /^[ +-]/.test(line)) {
      current_hunk.lines.push(line)
    }
  }

  return files
}

// Sticky, so each escape is matched in place rather than on a fresh copy of the path tail.
// The closing quote is not an octal digit, so a match never reaches past the quoted body.
const OCTAL_ESCAPE = /[0-3][0-7]{2}/y

function decodeGitPatchPath(header: string): string {
  // Git can append a tab even after a closing quote. Tabs inside a filename
  // are escaped, so only an actual tab separates the path from the suffix.
  const value = header.split('\t', 1)[0]!
  if (!value.startsWith('"')) {
    return value
  }
  if (!value.endsWith('"')) {
    throw new Error('Unterminated quoted Git path.')
  }
  const bytes: number[] = []
  const escapes: Record<string, number> = {
    a: 7,
    b: 8,
    t: 9,
    n: 10,
    v: 11,
    f: 12,
    r: 13,
    '"': 34,
    '\\': 92
  }
  for (let index = 1; index < value.length - 1; index++) {
    const char = value[index]!
    if (char === '\\') {
      OCTAL_ESCAPE.lastIndex = index + 1
      const octal = OCTAL_ESCAPE.exec(value)
      if (octal) {
        bytes.push(Number.parseInt(octal[0], 8))
        index += 3
      } else {
        const escaped = value[++index]
        if (index >= value.length - 1 || escaped === undefined || !(escaped in escapes)) {
          throw new Error('Invalid escape in quoted Git path.')
        }
        bytes.push(escapes[escaped]!)
      }
    } else {
      if (char === '"') {
        throw new Error('Unexpected quote in Git path.')
      }
      const codepoint = value.codePointAt(index)!
      bytes.push(...Buffer.from(String.fromCodePoint(codepoint), 'utf8'))
      if (codepoint > 0xffff) {
        index++
      }
    }
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes))
}

function parsePatchHunks(patch_content: string): HunkHeader[] {
  return patch_content
    .split('\n')
    .filter((line) => line.startsWith('@@ '))
    .map((line) => parseHunkHeader(line))
    .filter((item): item is HunkHeader => item !== null)
}

function visibleAnchor(
  first: number,
  last: number,
  hunks: HunkHeader[],
  range: 'complete' | 'overlap' = 'complete'
) {
  if (first <= 0) {
    return null
  }
  for (const { new_start, new_count } of hunks) {
    if (new_start <= 0 || new_count <= 0) {
      continue
    }
    const start_line = Math.max(first, new_start)
    const line = Math.min(last, new_start + new_count - 1)
    if (start_line <= line && (range === 'overlap' || (start_line === first && line === last))) {
      return { start_line, line }
    }
  }
  return null
}

function anchorWorkspaceHunk(
  { lines, header }: WorkspaceHunk,
  prHunks: HunkHeader[]
): (WorkspaceSuggestionBlock | HunkHeader)[] {
  // Each unanchorable block must still appear in the summary, even if a
  // different edit in this same hunk was eligible for an inline suggestion.
  const blocks: (WorkspaceSuggestionBlock | HunkHeader)[] = []
  // Track the PR head and the proposed file separately. A zero-length range
  // in a unified diff names the line before the edit.
  let oldCursor = header.old_start + (header.old_count === 0 ? 1 : 0)
  let newCursor = header.new_start + (header.new_count === 0 ? 1 : 0)
  let index = 0
  while (index < lines.length) {
    if (lines[index]!.startsWith(' ')) {
      index++
      oldCursor++
      newCursor++
      continue
    }

    const first = index
    const start_line = oldCursor
    const additions: string[] = []
    while (index < lines.length && !lines[index]!.startsWith(' ')) {
      const change = lines[index++]!
      if (change.startsWith('-')) {
        oldCursor++
      } else {
        additions.push(change.slice(1))
      }
    }
    const edit = {
      old_start: oldCursor === start_line ? start_line - 1 : start_line,
      old_count: oldCursor - start_line,
      new_start: additions.length === 0 ? newCursor - 1 : newCursor,
      new_count: additions.length
    }
    newCursor += additions.length
    const replacement = additions.join('\n')
    const singleBlank = additions.length === 1 && replacement === ''
    if (oldCursor > start_line && !singleBlank) {
      // Only deletions can be clipped. Replacing a subset with all added lines
      // would leave part of the original text in the file.
      const range = additions.length === 0 ? 'overlap' : 'complete'
      const anchor = visibleAnchor(start_line, oldCursor - 1, prHunks, range)
      blocks.push(anchor ? { ...anchor, replacement } : edit)
      continue
    }

    // Inserting text requires an existing line. Replacing text with one blank
    // line needs context too, since an empty replacement denotes deletion.
    // Only include that context when the entire edit fits the same PR hunk.
    const next = lines[index]
    const following = visibleAnchor(start_line, oldCursor, prHunks)
    if (next !== undefined && following) {
      blocks.push({ ...following, replacement: replacement + '\n' + next.slice(1) })
      continue
    }
    const previous = lines[first - 1]
    const preceding = visibleAnchor(start_line - 1, oldCursor - 1, prHunks)
    if (previous === undefined || !preceding) {
      blocks.push(edit)
      continue
    }
    const last = blocks.at(-1)
    // Edits on both sides of a shared context line must not replace it twice.
    if (last && 'line' in last && last.line === preceding.start_line) {
      last.replacement += '\n' + replacement
      last.line = preceding.line
    } else {
      blocks.push({ ...preceding, replacement: previous.slice(1) + '\n' + replacement })
    }
  }
  return blocks
}

function buildSuggestionManifest(
  patch_content: string,
  files: PullRequestFile[]
): SuggestionManifest {
  const workspacePatchFiles = parseWorkspacePatch(patch_content)
  const manifest: SuggestionManifest = {
    generated_at: new Date().toISOString(),
    strategy: 'multi-file-multi-hunk',
    candidates: [],
    unmapped_changes: [],
    skipped_reason: null
  }
  const skipReasons = new Set<string>()

  if (workspacePatchFiles.length === 0) {
    manifest.skipped_reason = 'Workspace patch contains no suggestible file entries.'
    return manifest
  }

  // GitHub lists each PR file once, so a filename identifies one entry.
  const prFilesByName = new Map(files.map((file) => [file.filename, file]))
  for (const workspacePatchFile of workspacePatchFiles) {
    if (workspacePatchFile.path_error) {
      const reason = workspacePatchFile.path_error
      skipReasons.add(reason)
      manifest.unmapped_changes.push({ path: workspacePatchFile.path, reason })
      continue
    }
    const prFile = prFilesByName.get(workspacePatchFile.path)
    if (!prFile || typeof prFile.patch !== 'string' || prFile.patch.trim() === '') {
      const reason = 'File is not visible as a patchable PR diff file.'
      skipReasons.add(`File ${workspacePatchFile.path} is not visible as a patchable PR diff file.`)
      manifest.unmapped_changes.push({
        path: workspacePatchFile.path,
        reason
      })
      continue
    }

    const prHunks = parsePatchHunks(prFile.patch)
    if (prHunks.length === 0) {
      const reason = 'File has no anchorable PR patch hunks.'
      skipReasons.add(`File ${workspacePatchFile.path} has no anchorable PR patch hunks.`)
      manifest.unmapped_changes.push({
        path: workspacePatchFile.path,
        reason
      })
      continue
    }

    for (const workspaceHunk of workspacePatchFile.hunks) {
      const suggestionBlocks = anchorWorkspaceHunk(workspaceHunk, prHunks)
      if (suggestionBlocks.length === 0) {
        const reason = 'Workspace hunk produced an empty suggestion replacement.'
        skipReasons.add(`File ${workspacePatchFile.path} produced an empty suggestion replacement.`)
        manifest.unmapped_changes.push({
          path: workspacePatchFile.path,
          reason,
          hunk: workspaceHunk.header
        })
        continue
      }

      for (const block of suggestionBlocks) {
        if ('new_start' in block) {
          const reason = 'No visible PR range can anchor this edit.'
          skipReasons.add('File ' + workspacePatchFile.path + ': ' + reason)
          manifest.unmapped_changes.push({
            path: workspacePatchFile.path,
            reason,
            hunk: block
          })
          continue
        }

        manifest.candidates.push({
          path: workspacePatchFile.path,
          side: 'RIGHT',
          ...block,
          body: codeBlock('suggestion', block.replacement)
        })
      }
    }
  }

  if (manifest.candidates.length === 0) {
    manifest.skipped_reason =
      skipReasons.size > 0
        ? (Array.from(skipReasons)[0] ?? 'No eligible patch candidate.')
        : 'No eligible patch candidate.'
  }

  return manifest
}

export async function generateSuggestionCandidatesFromReviewRecord({
  files,
  review_record
}: {
  files: PullRequestFile[]
  review_record: ReviewRecord | null | undefined
}): Promise<SuggestionManifest> {
  const patch_content =
    typeof review_record?.mitigation?.patch_diff === 'string'
      ? review_record.mitigation.patch_diff
      : ''
  if (patch_content.trim() === '') {
    throw new Error(
      'Pull request suggestion generation requires review_record.mitigation.patch_diff.'
    )
  }
  return buildSuggestionManifest(patch_content, files)
}

export async function publishSuggestionReview(
  octokit: Octokit,
  {
    pr,
    review_body,
    event,
    candidates,
    marker,
    assert_publication_claim
  }: {
    pr: PersistedPullRequest
    review_body: string
    event: PullRequestReviewEvent
    candidates: SuggestionCandidate[]
    marker: string
    assert_publication_claim: () => Promise<void>
  }
): Promise<SuggestionPublishedResult> {
  const published: SuggestionPublishedResult = {
    published_at: new Date().toISOString(),
    ...(await publishPullRequestSuggestionReview(octokit, {
      pr,
      review_body,
      event,
      candidates,
      marker,
      assert_publication_claim
    }))
  }

  return published
}
