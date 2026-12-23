import { readFileSync } from 'node:fs'

import { expect, test } from 'vitest'

import { parsePatch, parseUnifiedDiff } from '../../browser/features/trajectory/diff-parse.js'

function fixture(name: string): string {
  return readFileSync(new URL('../fixtures/diffs/' + name, import.meta.url), 'utf8')
}

function rowsOf(text: string): Array<[string, string]> {
  const files = parseUnifiedDiff(text)
  expect(files).toHaveLength(1)
  return files
    .flatMap((file) => file.hunks)
    .flatMap((hunk) => hunk.rows.map((row) => [row.kind, row.text] as [string, string]))
}

test('unified diff keeps changes whose content starts with -- or ++', () => {
  // The markers "---"/"+++" also appear inside a hunk for "-- old"/"++ new".
  // The @@ line counts are what distinguish them from file headers.
  const rows = rowsOf(
    [
      'Index: /workspace/src/sample.txt',
      '--- a/src/sample.txt',
      '+++ b/src/sample.txt',
      '@@ -1,2 +1,2 @@',
      ' keep',
      '--- old',
      '+++ new'
    ].join('\n')
  )
  expect(rows).toStrictEqual([
    ['context', 'keep'],
    ['remove', '-- old'],
    ['add', '++ new']
  ])
})

test('a deleted file keeps the old path and is marked deleted', () => {
  const files = parseUnifiedDiff(
    [
      'Index: /workspace/keep.txt',
      '--- /workspace/keep.txt',
      '+++ /workspace/keep.txt',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      'Index: /workspace/gone.txt',
      '--- /workspace/gone.txt',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-line one',
      '-line two'
    ].join('\n')
  )
  expect(files.map((file) => [file.path, file.status])).toStrictEqual([
    ['/workspace/keep.txt', undefined],
    ['/workspace/gone.txt', 'deleted']
  ])
  expect(files[1]?.hunks[0]?.rows.map((row) => row.kind)).toStrictEqual(['remove', 'remove'])
})

test('unified diff paths end at the first tab even with Unicode separators in metadata', () => {
  const files = parseUnifiedDiff(
    ['--- /dev/null\tx\u2028y', '+++ b/new.txt\tx\u2029y', '@@ -0,0 +1 @@', '+hello'].join('\n')
  )
  expect(files).toMatchObject([{ path: 'new.txt', status: 'added' }])
})

test('a new file with /dev/null on the old side is marked added', () => {
  const files = parseUnifiedDiff(
    ['Index: /workspace/new.txt', '--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1 @@', '+hello'].join(
      '\n'
    )
  )
  expect(files).toMatchObject([{ status: 'added' }])
  expect(files[0]?.hunks[0]?.rows).toStrictEqual([{ kind: 'add', text: 'hello' }])
})

test('Begin Patch move and delete keep the operation metadata', () => {
  const files = parseUnifiedDiff(
    [
      '*** Begin Patch',
      '*** Update File: /workspace/old.py',
      '*** Move to: /workspace/new.py',
      '@@',
      '-x = 1',
      '+x = 2',
      '*** Delete File: /workspace/gone.py',
      '*** End Patch'
    ].join('\n')
  )
  expect(files).toMatchObject([
    { path: '/workspace/new.py', movedFrom: '/workspace/old.py' },
    { path: '/workspace/gone.py', status: 'deleted' }
  ])
  expect(files[0]?.hunks[0]?.rows).toStrictEqual([
    { kind: 'remove', text: 'x = 1' },
    { kind: 'add', text: 'x = 2' }
  ])
  expect(files[1]?.hunks[0]?.rows).toHaveLength(0)
})

test('Begin Patch update content without @@ is rejected, not dropped', () => {
  // OpenCode's apply_patch requires each update chunk to start with "@@";
  // a patch that omits it is damaged and must not silently lose a file.
  const files = parseUnifiedDiff(
    [
      '*** Begin Patch',
      '*** Update File: /workspace/a.txt',
      '-old',
      '+new',
      '*** Add File: /workspace/b.txt',
      '+hello',
      '*** End Patch'
    ].join('\n')
  )
  expect(files).toStrictEqual([])
})

test('operation-only files survive the empty-hunk filter', () => {
  const files = parseUnifiedDiff(
    ['*** Begin Patch', '*** Delete File: /workspace/gone.py', '*** End Patch'].join('\n')
  )
  expect(files).toMatchObject([{ path: '/workspace/gone.py', status: 'deleted' }])
})

test('a hunk whose counts end early is rejected', () => {
  const files = parseUnifiedDiff(
    [
      'Index: /workspace/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1 +1 @@',
      ' keep',
      '+leftover'
    ].join('\n')
  )
  expect(files).toStrictEqual([])
})

test('a hunk that runs out of input is rejected', () => {
  const files = parseUnifiedDiff(
    ['Index: /workspace/a.txt', '--- a/a.txt', '+++ b/a.txt', '@@ -1,4 +1,4 @@', ' keep'].join('\n')
  )
  expect(files).toStrictEqual([])
})

test('a header before the counts run out is rejected', () => {
  const files = parseUnifiedDiff(
    [
      'Index: /workspace/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,5 +1,5 @@',
      ' keep',
      'Index: /workspace/b.txt'
    ].join('\n')
  )
  expect(files).toStrictEqual([])
})

test('a bare @@ in a unified diff is rejected', () => {
  const files = parseUnifiedDiff(
    ['Index: /workspace/a.txt', '--- a/a.txt', '+++ b/a.txt', '@@', '-old', '+new'].join('\n')
  )
  expect(files).toStrictEqual([])
})

test('plain text without hunks is not treated as a diff', () => {
  expect(parseUnifiedDiff('just a log line\nand another')).toStrictEqual([])
})

test('a real OpenCode edit diff parses into one file', () => {
  const files = parseUnifiedDiff(fixture('opencode-edit.diff'))
  expect(files).toMatchObject([{ path: '/workspace/shescape/src/win.js' }])
  const hunks = files.flatMap((file) => file.hunks)
  expect(hunks).toHaveLength(1)
  const rows = hunks.flatMap((hunk) => hunk.rows)
  expect.assert(rows.some((row) => row.kind === 'remove' && row.text.includes('arg.replace(/"/g')))
  expect.assert(rows.some((row) => row.kind === 'add' && row.text.includes('match ===')))
})

test('a real OpenCode apply_patch diff keeps both files', () => {
  const files = parseUnifiedDiff(fixture('opencode-apply-patch.diff'))
  expect(files.map((file) => file.path)).toStrictEqual([
    '/workspace/shescape/src/main.js',
    '/workspace/shescape/test/index.test.js'
  ])
  expect.assert(files.every((file) => file.hunks.length === 1))
})

test('a real Begin Patch keeps both updates', () => {
  const files = parseUnifiedDiff(fixture('begin-patch.txt'))
  expect(files.map((file) => file.path)).toStrictEqual([
    '/workspace/shescape/src/main.js',
    '/workspace/shescape/test/index.test.js'
  ])
  expect.assert(files.every((file) => file.hunks.length === 1))
})

test('CRLF input is normalized before parsing', () => {
  const lf = fixture('opencode-edit.diff')
  expect(parseUnifiedDiff(lf.replace(/\n/g, '\r\n'))).toStrictEqual(parseUnifiedDiff(lf))
})

test('a hunk before the matching +++ is rejected', () => {
  // The second file has only its "---" header; its hunk must not be attached
  // to the first file just because a file is still open.
  const parsed = parsePatch(
    [
      'Index: /workspace/a.txt',
      '--- /workspace/a.txt',
      '+++ /workspace/a.txt',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '--- /workspace/second.txt',
      '@@ -1 +1 @@',
      '-x',
      '+y'
    ].join('\n')
  )
  expect(parsed.invalid).toBe(true)
  expect(parsed.files).toStrictEqual([])
})

test('an unpaired --- header at end of input is rejected', () => {
  const parsed = parsePatch(['Index: /workspace/a.txt', '--- /workspace/a.txt'].join('\n'))
  expect(parsed.invalid).toBe(true)
  expect(parsed.files).toStrictEqual([])
})

test('parsePatch reports damaged input instead of partial files', () => {
  const parsed = parsePatch(
    ['Index: /workspace/a.txt', '--- a/a.txt', '+++ b/a.txt', '@@ -1,4 +1,4 @@', ' keep'].join('\n')
  )
  expect(parsed.invalid).toBe(true)
  expect(parsed.files).toStrictEqual([])
})

test('git --no-prefix keeps real a/ and b/ directories distinct from the root', () => {
  const patch = [
    'diff --git a/note.txt a/note.txt',
    '--- a/note.txt',
    '+++ a/note.txt',
    '@@ -1 +1 @@',
    '-before',
    '+after',
    'diff --git b/note.txt b/note.txt',
    '--- /dev/null',
    '+++ b/note.txt',
    '@@ -0,0 +1 @@',
    '+added',
    'diff --git note.txt note.txt',
    '--- note.txt',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-removed'
  ].join('\n')
  expect(parseUnifiedDiff(patch).map((file) => [file.path, file.status])).toStrictEqual([
    ['a/note.txt', undefined],
    ['b/note.txt', 'added'],
    ['note.txt', 'deleted']
  ])
})

test('paired headers distinguish Git prefixes from literal directories without metadata', () => {
  const files = parseUnifiedDiff(
    [
      '--- a/note',
      '+++ b/note',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      '--- b/note',
      '+++ b/note',
      '@@ -1 +1 @@',
      '-c',
      '+d'
    ].join('\n')
  )
  expect(files.map((file) => file.path)).toStrictEqual(['note', 'b/note'])
})

test.each([
  '',
  '\n*** Update File: second\n@@',
  '\n*** Update File: second\n*** End Patch',
  '\n@@\n*** End Patch'
])('an incomplete Begin Patch never returns a partial file list (%j)', (tail) => {
  const update = '*** Begin Patch\n*** Update File: first\n@@\n-old\n+new'
  expect(parsePatch(update + tail)).toStrictEqual({ invalid: true, files: [] })
})

test.each([
  ['a/foo', 'b/bar'],
  ['a/a/foo', 'b/b/bar']
])('Git rename metadata preserves literal directories in %s → %s', (before, after) => {
  const patch = [
    `diff --git ${before} ${after}`,
    'similarity index 75%',
    'rename from a/foo',
    'rename to b/bar',
    `--- ${before}`,
    `+++ ${after}`,
    '@@ -1 +1 @@',
    '-old',
    '+new',
    'diff --git bar bar',
    '--- bar',
    '+++ bar',
    '@@ -1 +1 @@',
    '-other',
    '+edit'
  ].join('\n')
  const files = parseUnifiedDiff(patch)
  expect(files.map((file) => [file.movedFrom, file.path, file.hunks.length])).toStrictEqual([
    ['a/foo', 'b/bar', 1],
    [undefined, 'bar', 1]
  ])
})

test('rename-only and binary changes keep both Git paths without text hunks', () => {
  const files = parseUnifiedDiff(
    [
      'diff --git a/old name b/new name',
      'similarity index 100%',
      'rename from old name',
      'rename to new name',
      'diff --git a/old.png b/new.png',
      'similarity index 80%',
      'rename from old.png',
      'rename to new.png',
      'Binary files a/old.png and b/new.png differ'
    ].join('\n')
  )
  expect(files).toMatchObject([
    { movedFrom: 'old name', path: 'new name', hunks: [] },
    { movedFrom: 'old.png', path: 'new.png', binary: true }
  ])
})

test.each(['*** Move to:    ', '*** Move to: b\n*** Move to: c'])(
  'a malformed move falls back to the full raw patch (%j)',
  (move) => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: a',
      move,
      '@@',
      '-old',
      '+new',
      '*** End Patch'
    ]
    expect(parsePatch(patch.join('\n'))).toStrictEqual({ invalid: true, files: [] })
  }
)
