import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { expect, test } from 'vitest'

import { generateSuggestionCandidatesFromReviewRecord } from '../../../src/reviews/pull-requests/suggestion-service.ts'
import { parseReviewRecord } from '../../../src/reviews/review-record.ts'
import { contractFixture } from '../../contract-fixtures.ts'

const record = parseReviewRecord(contractFixture('review-record.json'))
const filename = 'notes.txt'
const header = ['diff --git a/notes.txt b/notes.txt', '--- a/notes.txt', '+++ b/notes.txt']

function suggestions(
  patch_diff: string | null,
  files: { filename: string; patch?: string | null }[]
) {
  return generateSuggestionCandidatesFromReviewRecord({
    files,
    review_record: { ...record, mitigation: { overview: null, file_changes: [], patch_diff } }
  })
}

test.each([false, true])(
  'minimal changed ranges use the PR head line numbers with insertion=%s',
  async (insert) => {
    const diff = [
      ...header,
      '@@ -14,3 +14,3 @@ heading',
      ' first',
      '-old',
      '+new',
      ' last',
      insert ? '@@ -149,14 +149,13 @@' : '@@ -149,14 +149,10 @@',
      ' first',
      ...(insert ? ['+intro', '+details'] : []),
      ' next',
      ' keep',
      '-remove',
      ' context',
      ' ',
      '-red',
      '-blue',
      insert ? ' green' : '-green',
      ' keep',
      ' more',
      ' keep',
      '-old end',
      '+new end',
      ' last'
    ].join('\n')
    const result = await suggestions(diff, [
      { filename, patch: '@@ -5,53 +1,53 @@\n@@ -77,55 +89,87 @@' }
    ])
    expect(result.skipped_reason).toBeNull()
    expect(result.unmapped_changes).toStrictEqual([])
    const edits = [
      [15, 15, 'new'],
      ...(insert ? [[150, 150, 'intro\ndetails\nnext']] : []),
      [152, 152, ''],
      [155, insert ? 156 : 157, ''],
      [161, 161, 'new end']
    ]
    expect(result.candidates).toStrictEqual(
      edits.map(([start_line, line, replacement]) => ({
        path: filename,
        side: 'RIGHT',
        start_line,
        line,
        replacement,
        body: ['```suggestion', replacement, '```'].join('\n')
      }))
    )
  }
)

test('a deletion can target the intersection with a visible right-side hunk', async () => {
  const diff = [
    ...header,
    '@@ -9,4 +9,0 @@',
    '-a',
    '-b',
    '-c',
    '-d',
    '@@ -24 +20 @@',
    '-e',
    '+f'
  ].join('\n')
  const result = await suggestions(diff, [
    { filename, patch: '@@ -24 +24,0 @@\n@@ -17,4 +10,2 @@' }
  ])
  expect(result.candidates).toMatchObject([
    { path: filename, start_line: 10, line: 11, replacement: '' }
  ])
  expect(result.skipped_reason).toBeNull()
  expect(result.unmapped_changes).toMatchObject([
    { path: filename, hunk: { new_start: 20, new_count: 1 } }
  ])
  expect.assert(result.unmapped_changes[0]?.reason)
})

test.each([
  ['@@ -9,3 +9,3 @@', ['+new']],
  ['@@ -10,3 +10,3 @@', ['+new']],
  ['@@ -10,2 +10,2 @@', ['+', '+']]
] as const)('a replacement cannot be clipped to the visible PR range %s', async (patch, added) => {
  const diff = [...header, `@@ -9,4 +9,${added.length} @@`, '-a', '-b', '-c', '-d', ...added].join(
    '\n'
  )
  const result = await suggestions(diff, [{ filename, patch }])
  expect(result.candidates).toStrictEqual([])
  expect(result.unmapped_changes).toMatchObject([
    { path: filename, hunk: { new_start: 9, new_count: added.length } }
  ])
  expect.assert(result.skipped_reason)
})

test.each([null, '', '   ', 'binary', '@@ malformed @@', '@@ -20 +20,0 @@'])(
  'PR patch %j leaves the change in the summary',
  async (patch) => {
    const diff = [...header, '@@ -20 +20 @@', '-old', '+new'].join('\n')
    const result = await suggestions(diff, [{ filename, patch }])
    expect(result.candidates).toStrictEqual([])
    expect(result.unmapped_changes).toMatchObject([{ path: filename }])
    expect.assert(result.skipped_reason)
    expect.assert(result.unmapped_changes[0]?.reason)
  }
)

test('unmapped zero-context edits retain both Git ranges independently of missing files', async () => {
  const diff = [
    ...header,
    '@@ -0,0 +1 @@',
    '+first',
    '@@ -11,0 +13 @@',
    '+inserted',
    '@@ -20 +21,0 @@',
    '-removed',
    'diff --git a/other b/other',
    '--- a/other',
    '+++ b/other',
    '@@ -6 +6 @@',
    '-old',
    '+new'
  ].join('\n')
  // A zero-context diff gives us no neighboring text to preserve, even
  // when the PR shows lines on both sides of the insertion.
  const result = await suggestions(diff, [{ filename, patch: '@@ -1,16 +1,16 @@' }])
  expect(result.candidates).toStrictEqual([])
  expect(result.unmapped_changes).toMatchObject([
    { path: filename, hunk: { old_start: 0, old_count: 0, new_start: 1, new_count: 1 } },
    { path: filename, hunk: { old_start: 11, old_count: 0, new_start: 13, new_count: 1 } },
    { path: filename, hunk: { old_start: 20, old_count: 1, new_start: 21, new_count: 0 } },
    { path: 'other' }
  ])
  expect.assert(result.skipped_reason)
})

test('a header-like addition stays in the hunk and a later gap is reported', async () => {
  const diff = [...header, '@@ -1,3 +1,4 @@', '-old', '+++ new', ' two', ' three', '+end'].join(
    '\n'
  )
  const result = await suggestions(diff, [{ filename, patch: '@@ -1 +1 @@' }])
  expect(result.candidates).toMatchObject([
    { path: filename, line: 1, start_line: 1, replacement: '++ new' }
  ])
  expect(result.unmapped_changes).toMatchObject([
    { path: filename, hunk: { new_start: 4, new_count: 1 } }
  ])
  expect(result.skipped_reason).toBeNull()
})

test('missing patch input fails, while a patch with no file entries is skipped', async () => {
  for (const diff of [null, '  \n']) {
    await expect(suggestions(diff, [])).rejects.toThrow(/patch_diff/)
  }
  const skipped = await suggestions('@@ -1 +1 @@\n-old\n+new', [])
  expect.assert(skipped.skipped_reason)
  expect(skipped.candidates).toStrictEqual([])
})

test.each([
  {
    edit: 'at end of file',
    patch: '@@ -1,3 +1,3 @@',
    lines: [' one', ' two', ' three', '+end'],
    expected: [[3, 'three\nend']]
  },
  {
    edit: 'against the last visible line',
    patch: '@@ -1,2 +1,2 @@',
    lines: [' one', ' two', '+added', ' three'],
    expected: [[2, 'two\nadded']]
  },
  {
    edit: 'on both sides of one anchor',
    patch: '@@ -1,3 +1,3 @@',
    lines: [' one', ' two', '+before', ' three', '+after'],
    expected: [[3, 'before\nthree\nafter']]
  },
  {
    edit: 'with no visible neighbor',
    patch: '@@ -1 +1 @@',
    lines: [' one', ' two', ' three', '+end'],
    expected: []
  }
])(
  'insertion $edit preserves the neighboring PR line exactly once',
  async ({ patch, lines, expected }) => {
    const diff = [...header, '@@ -1,3 +1,' + String(lines.length) + ' @@', ...lines].join('\n')
    const result = await suggestions(diff, [{ filename, patch }])
    expect(
      result.candidates.map((item) => [item.start_line, item.line, item.replacement])
    ).toStrictEqual(expected.map(([line, text]) => [line, line, text]))
    expect(result.unmapped_changes).toHaveLength(expected.length ? 0 : 1)
  }
)

test.each(['\n', '\r\n'])(
  'a blank %j line needs visible context to distinguish it from deletion',
  async (eol) => {
    const diff = [...header, '@@ -1,3 +1,3 @@', [' one', '-two', '+', ' three', ''].join(eol)].join(
      '\n'
    )
    const hidden = await suggestions(diff, [{ filename, patch: '@@ -2 +2 @@' }])
    expect(hidden.candidates).toStrictEqual([])
    expect(hidden.unmapped_changes).toMatchObject([
      { path: filename, hunk: { new_start: 2, new_count: 1 } }
    ])

    const visible = await suggestions(diff, [{ filename, patch: '@@ -2,2 +2,2 @@' }])
    expect(visible.candidates).toMatchObject([{ start_line: 2, line: 3, replacement: '\nthree' }])
    expect(visible.unmapped_changes).toStrictEqual([])
  }
)

test('applying each suggestion to the PR head restores the edited file across Git path encodings', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'suggestion-path-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir.path, encoding: 'utf8' })
  const original = ['one', 'two', 'three']
  const revisions = new Map([
    ['workspace/src/app.ts', ['one', 'two', 'three', 'four']],
    ['中.txt', ['one', 'new', 'three']],
    ['中 name.txt', ['one', 'new', 'three']],
    ['a b.txt', ['one', 'two  ', 'three']],
    ['nested.md', ['```text', 'sample', '```', '````', 'after the example']],
    ['empty-middle.txt', ['one', '', 'three']],
    ['two-empty-lines.txt', ['', '', 'three']],
    ['empty-last.txt', ['one', 'two', '']],
    ['only-context.txt', ['before', 'one', '']],
    ['dir b/name.txt', ['one', 'three']],
    ['quote"name.txt', ['one', 'two', 'new', '']],
    ['field\tname.txt', ['one', '', 'two', 'three']],
    ['back\\slash.txt', ['one', 'before', 'two', 'after', 'three', 'last']],
    ['emoji-😀.txt', ['first', 'one', 'two', 'three', '']],
    ['quoted-\t😀.txt', ['one', 'middle', 'line', 'three']]
  ])
  git('init', '-q')
  for (const path of revisions.keys()) {
    const file = join(dir.path, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, original.join('\n') + '\n')
  }
  git('add', '.')
  for (const [path, after] of revisions) {
    writeFileSync(join(dir.path, path), after.join('\n') + '\n')
  }
  const files = [...revisions.keys(), 'src/app.ts'].map((path) => ({
    filename: path,
    patch: '@@ -1,3 +1,3 @@'
  }))
  for (const quote of ['true', 'false']) {
    const diff = git(
      '-c',
      'core.quotePath=' + quote,
      'diff',
      '--no-ext-diff',
      '--no-color',
      '--src-prefix=a/',
      '--dst-prefix=b/'
    )
    const result = await suggestions(diff, files)
    expect(result.candidates.some((c) => c.path === 'src/app.ts')).toBe(false)
    for (const [path, after] of revisions) {
      const applied = [...original]
      let next = original.length + 1
      // The coordinates refer to the same PR head, so apply edits from bottom to top.
      for (const edit of result.candidates.filter((c) => c.path === path).reverse()) {
        expect(edit.line).toBeLessThan(next)
        expect(edit.start_line).toBeGreaterThan(0)
        const fence = path === 'nested.md' ? '`````' : '```'
        expect(edit.body).toBe([fence + 'suggestion', edit.replacement, fence].join('\n'))
        const lines = edit.replacement === '' ? [] : edit.replacement.split('\n')
        applied.splice(edit.start_line - 1, edit.line - edit.start_line + 1, ...lines)
        next = edit.start_line
      }
      expect(applied, path).toStrictEqual(after)
    }
    expect(result.unmapped_changes).toStrictEqual([])
  }
})

test.each(['"b/bad\\q"', '"b/unterminated', '"b/\\377"', '"b/bad"quote"', '/dev/null'])(
  'unreadable Git path %s is reported',
  async (destination) => {
    const patch = [
      header[0],
      header[1],
      '+++ ' + destination,
      '@@ -1 +1 @@',
      '-old',
      '+fixed'
    ].join('\n')
    const result = await suggestions(patch, [])
    expect(result.candidates).toStrictEqual([])
    expect(result.unmapped_changes).toHaveLength(1)
    expect.assert(result.unmapped_changes[0]?.reason)
    expect.assert(result.skipped_reason)
  }
)
