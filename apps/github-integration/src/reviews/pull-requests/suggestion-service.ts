import { TextDecoder } from 'node:util'

import type { Octokit } from 'octokit'

import type { PullRequestReviewEvent } from '../../github/comment-service.js'
import type { PersistedPullRequest } from '../../review-runs/publish-context.js'
import type { ReviewRecord } from '../review-record.js'
import { publishPullRequestSuggestionReview } from './suggestion-comments.js'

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

interface WorkspaceHunk extends HunkHeader {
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
  hunk?: {
    new_start: number
    new_count: number
  }
}

interface SuggestionManifest {
  generated_at: string
  strategy: 'multi-file-multi-hunk'
  candidates: SuggestionCandidate[]
  unmapped_changes: UnmappedSuggestionChange[]
  skipped_reason: string | null
}

interface SuggestionPublishedResult {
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
  const lines = patch_content.split('\n')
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

      if (current_file) {
        files.push(current_file)
      }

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
        ...header,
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

function decodeGitPatchPath(value: string): string {
  // Git terminates unquoted headers containing spaces with a tab. Literal
  // tabs in filenames are quoted and escaped instead.
  if (!value.startsWith('"')) {
    return value.split('\t', 1)[0]!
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
  if (typeof patch_content !== 'string' || patch_content.trim() === '') {
    return []
  }

  return patch_content
    .split('\n')
    .filter((line) => line.startsWith('@@ '))
    .map((line) => parseHunkHeader(line))
    .filter((item): item is HunkHeader => item !== null)
}

function buildSuggestionBody(replacement: string) {
  return ['```suggestion', replacement, '```'].join('\n')
}

function toLineRange(start: number, count: number): { start: number; end: number } | null {
  if (start <= 0 || count <= 0) {
    return null
  }
  return {
    start,
    end: start + count - 1
  }
}

function rangesOverlap(
  left: { start: number; end: number },
  right: { start: number; end: number }
) {
  return left.start <= right.end && right.start <= left.end
}

function findAnchoringHunkForBlock(
  block: WorkspaceSuggestionBlock,
  prHunks: HunkHeader[]
): HunkHeader | null {
  const blockRange = toLineRange(block.start_line, block.line - block.start_line + 1)
  if (!blockRange) {
    return null
  }

  for (const prHunk of prHunks) {
    const prRange = toLineRange(prHunk.new_start, prHunk.new_count)
    if (!prRange) {
      continue
    }
    if (rangesOverlap(blockRange, prRange)) {
      return prHunk
    }
  }

  return null
}

function splitWorkspaceHunkIntoSuggestionBlocks(
  workspaceHunk: WorkspaceHunk
): WorkspaceSuggestionBlock[] {
  const blocks: WorkspaceSuggestionBlock[] = []
  const lines = workspaceHunk.lines
  if (lines.length === 0) {
    return blocks
  }

  const old_line_at_index: number[] = []
  let oldLineCursor = workspaceHunk.old_start
  for (const line of lines) {
    old_line_at_index.push(oldLineCursor)
    const marker = line[0]
    if (marker === ' ' || marker === '-') {
      oldLineCursor += 1
    }
  }

  let index = 0
  while (index < lines.length) {
    const marker = lines[index]?.[0]
    if (marker !== '+' && marker !== '-') {
      index += 1
      continue
    }

    const runStart = index
    while (index < lines.length) {
      const runMarker = lines[index]?.[0]
      if (runMarker !== '+' && runMarker !== '-') {
        break
      }
      index += 1
    }
    const runEnd = index - 1

    const plus_lines: string[] = []
    const minus_line_numbers: number[] = []
    for (let i = runStart; i <= runEnd; i += 1) {
      const runLine = lines[i] ?? ''
      const runLineMarker = runLine[0]
      if (runLineMarker === '+') {
        plus_lines.push(runLine.slice(1))
      } else if (runLineMarker === '-') {
        minus_line_numbers.push(old_line_at_index[i] ?? 0)
      }
    }

    if (plus_lines.length === 0 && minus_line_numbers.length > 0) {
      const start_line = minus_line_numbers[0] ?? 0
      const line = minus_line_numbers.at(-1) ?? 0
      if (start_line > 0 && line >= start_line) {
        blocks.push({
          start_line,
          line,
          replacement: ''
        })
      }
      continue
    }

    if (plus_lines.length === 0) {
      continue
    }

    const replacementCore = plus_lines.join('\n').trimEnd()
    if (!replacementCore) {
      continue
    }

    if (minus_line_numbers.length > 0) {
      const start_line = minus_line_numbers[0] ?? 0
      const line = minus_line_numbers.at(-1) ?? 0
      if (start_line > 0 && line >= start_line) {
        blocks.push({
          start_line,
          line,
          replacement: replacementCore
        })
      }
      continue
    }

    const insertionLine = old_line_at_index[runStart] ?? 0
    if (insertionLine <= 0) {
      continue
    }

    let anchored_replacement: string | null = null
    for (let i = runEnd + 1; i < lines.length; i += 1) {
      const contextLine = lines[i] ?? ''
      if (contextLine[0] === ' ') {
        anchored_replacement = `${replacementCore}\n${contextLine.slice(1)}`
        break
      }
    }

    if (!anchored_replacement) {
      for (let i = runStart - 1; i >= 0; i -= 1) {
        const contextLine = lines[i] ?? ''
        if (contextLine[0] === ' ') {
          anchored_replacement = `${contextLine.slice(1)}\n${replacementCore}`
          break
        }
      }
    }

    if (!anchored_replacement) {
      continue
    }

    blocks.push({
      start_line: insertionLine,
      line: insertionLine,
      replacement: anchored_replacement
    })
  }

  return blocks
}

function buildSuggestionManifest({
  patch_content,
  files,
  review_record
}: {
  patch_content: string
  files: PullRequestFile[]
  review_record: ReviewRecord | null | undefined
}): SuggestionManifest {
  const mitigation = review_record?.mitigation
  const workspacePatchFiles = parseWorkspacePatch(patch_content)
  const manifest: SuggestionManifest = {
    generated_at: new Date().toISOString(),
    strategy: 'multi-file-multi-hunk',
    candidates: [],
    unmapped_changes: [],
    skipped_reason: null
  }
  const skipReasons = new Set<string>()

  if (!mitigation || workspacePatchFiles.length === 0) {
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
      const suggestionBlocks = splitWorkspaceHunkIntoSuggestionBlocks(workspaceHunk)
      if (suggestionBlocks.length === 0) {
        const reason = 'Workspace hunk produced an empty suggestion replacement.'
        skipReasons.add(`File ${workspacePatchFile.path} produced an empty suggestion replacement.`)
        manifest.unmapped_changes.push({
          path: workspacePatchFile.path,
          reason,
          hunk: {
            new_start: workspaceHunk.new_start,
            new_count: workspaceHunk.new_count
          }
        })
        continue
      }

      for (const block of suggestionBlocks) {
        const anchoringHunk = findAnchoringHunkForBlock(block, prHunks)
        if (!anchoringHunk) {
          const reason = 'Workspace hunk has no overlapping PR hunk.'
          skipReasons.add(
            `File ${workspacePatchFile.path} has no overlapping PR hunk for a workspace hunk.`
          )
          manifest.unmapped_changes.push({
            path: workspacePatchFile.path,
            reason,
            hunk: {
              new_start: workspaceHunk.new_start,
              new_count: workspaceHunk.new_count
            }
          })
          continue
        }

        const anchoringRange = toLineRange(anchoringHunk.new_start, anchoringHunk.new_count)
        if (!anchoringRange) {
          const reason =
            'Workspace hunk has no right-side line range for inline suggestion anchoring.'
          skipReasons.add(
            `File ${workspacePatchFile.path} has no right-side line range for inline suggestion anchoring.`
          )
          manifest.unmapped_changes.push({
            path: workspacePatchFile.path,
            reason,
            hunk: {
              new_start: workspaceHunk.new_start,
              new_count: workspaceHunk.new_count
            }
          })
          continue
        }

        const start_line = Math.max(block.start_line, anchoringRange.start)
        const line = Math.min(block.line, anchoringRange.end)
        if (start_line > line) {
          continue
        }

        manifest.candidates.push({
          path: workspacePatchFile.path,
          side: 'RIGHT',
          start_line,
          line,
          replacement: block.replacement,
          body: buildSuggestionBody(block.replacement)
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
  const manifest = buildSuggestionManifest({
    patch_content,
    files,
    review_record
  })

  return manifest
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
