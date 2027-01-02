import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

import { expect, test } from 'vitest'

import {
  MAX_SETUP_DECLARATION_TEXT,
  MAX_WORKFLOW_INPUT_BYTES
} from '../../../src/execution/input.ts'
import {
  archiveInputBundle,
  archiveInputBundleAndBuildInput,
  assertWorkflowInputFits,
  readSetupDeclaration
} from '../../../src/reviews/shared/input-bundle.ts'
import { fakeGitHub, githubFile, githubJson } from '../../github-client.ts'

const repo = { owner_login: 'octo', repo_name: 'demo', default_sha: 'a'.repeat(40) }
const parent = { path: '.sec-review', type: 'tree', mode: '040000', sha: 'b'.repeat(40) }
const file = { path: 'setup.yml', type: 'blob', mode: '100644', sha: 'c'.repeat(40) }
const filename = '.sec-review/setup.yml'
const declaration = 'setup:\n  - run: echo hello\n'

function tree(...entries: unknown[]) {
  return githubJson({ truncated: false, tree: entries })
}

// Contents can follow symlinks. The two tree reads must establish the file mode first.
function read(...replies: Response[]) {
  const { octokit, requests } = fakeGitHub(({ url }) => {
    const response = replies.shift()
    if (!response) {
      throw new Error('Unexpected request ' + url)
    }
    return response
  })
  return { result: readSetupDeclaration({ octokit, ...repo }), requests }
}

function readContent(response: Response) {
  return read(tree(parent), tree(file), response).result
}

test.each(['100644', '100755'])('reads a %s file at the trusted commit', async (mode) => {
  const { result, requests } = read(
    tree({ ...file, path: 'README.md' }, parent),
    tree({ ...file, path: 'config.yml' }, { ...file, mode }),
    githubFile(declaration, filename)
  )
  expect(await result).toBe(declaration)
  const urls = requests.map(({ url }) => new URL(url))
  expect(urls.map(({ pathname }) => decodeURIComponent(pathname))).toStrictEqual([
    '/repos/octo/demo/git/trees/' + repo.default_sha,
    '/repos/octo/demo/git/trees/' + parent.sha,
    '/repos/octo/demo/contents/' + filename
  ])
  expect(urls[2]?.searchParams.get('ref')).toBe(repo.default_sha)
})

test.each([
  { name: 'missing parent', replies: [tree()] },
  { name: 'symlinked parent', replies: [tree({ ...parent, mode: '120000', type: 'blob' })] },
  { name: 'wrong parent mode', replies: [tree({ ...parent, mode: '120000' })] },
  { name: 'wrong parent type', replies: [tree({ ...parent, type: 'blob' })] },
  { name: 'absent file', replies: [tree(parent), tree({ ...file, path: 'other.yml' })] },
  { name: 'symlink', replies: [tree(parent), tree({ ...file, mode: '120000' })] },
  { name: 'directory', replies: [tree(parent), tree({ ...file, type: 'tree', mode: '040000' })] },
  { name: 'submodule', replies: [tree(parent), tree({ ...file, type: 'commit', mode: '160000' })] },
  { name: 'wrong file type', replies: [tree(parent), tree({ ...file, type: 'tree' })] }
])('stops before reading Contents for a $name', async ({ replies }) => {
  const { result, requests } = read(...replies)
  expect(await result).toBeNull()
  expect(requests).toHaveLength(replies.length)
})

test.each([
  { name: 'directory', data: [] },
  { name: 'missing body', data: { type: 'file' } },
  {
    name: 'symlink',
    data: { type: 'symlink', content: Buffer.from(declaration).toString('base64') }
  }
])('ignores a $name returned by Contents', async ({ data }) => {
  expect(await readContent(githubJson(data))).toBeNull()
})

test.each([
  { name: 'root tree', prior: [] },
  { name: 'subtree', prior: [tree(parent)] },
  { name: 'Contents', prior: [tree(parent), tree(file)] }
])('only a 404 from $name counts as absent', async ({ prior }) => {
  for (const status of [404, 403]) {
    const { result } = read(
      ...prior.map((response) => response.clone()),
      githubJson({ message: 'unavailable' }, status)
    )
    if (status === 404) {
      expect(await result).toBeNull()
    } else {
      await expect(result).rejects.toMatchObject({ status })
    }
  }
})

test('a truncated tree cannot establish absence', async () => {
  const { result } = read(tree(parent), githubJson({ truncated: true, tree: [] }))
  await expect(result).rejects.toThrow(filename)
})

test('applies the UTF-8 limit before treating blank setup text as absent', async () => {
  const blank = '\u3000' + ' '.repeat(MAX_SETUP_DECLARATION_TEXT - 3)
  expect(await readContent(githubFile(blank, filename))).toBeNull()
  const result = readContent(githubFile(blank + ' ', filename))
  await expect(result).rejects.toMatchObject({
    name: 'SetupDeclarationError',
    reason: 'declaration-too-large',
    owner_login: 'octo',
    repo_name: 'demo',
    path: filename,
    ref: repo.default_sha
  })
  await expect(result).rejects.toThrow(String(MAX_SETUP_DECLARATION_TEXT))
})

test('invalid setup identifies the exact repository, commit and path', async () => {
  const invalid = 'setup:\n  - uses: actions/checkout@v4\n'
  await expect(readContent(githubFile(invalid, filename))).rejects.toMatchObject({
    name: 'SetupDeclarationError',
    reason: 'unsupported-step-key',
    owner_login: 'octo',
    repo_name: 'demo',
    path: filename,
    ref: repo.default_sha
  })
})

test('checks serialized UTF-8 bytes even when the file count fits', () => {
  const files = Array.from({ length: 5000 }, (_, i) => ({
    path: `src/目录/${i}.py`,
    status: 'renamed',
    previous_path: `old/${i}.py`
  }))
  const input = { scan_scope: { incremental_changed_files: files } }
  const padding = MAX_WORKFLOW_INPUT_BYTES - Buffer.byteLength(JSON.stringify(input))
  // Spread the padding across files to keep the paths realistic.
  const perFile = 'x'.repeat(Math.floor(padding / files.length))
  for (const entry of files) {
    entry.path += perFile
  }
  files[0]!.path += 'x'.repeat(padding % files.length)
  expect(Buffer.byteLength(JSON.stringify(input))).toBe(MAX_WORKFLOW_INPUT_BYTES)
  assertWorkflowInputFits(input, 'repository review')
  files[0]!.path += 'x'
  expect(() => assertWorkflowInputFits(input, 'repository review')).toThrow(
    String(MAX_WORKFLOW_INPUT_BYTES + 1)
  )
})

async function writeBundle(root: string) {
  await fs.mkdir(path.join(root, 'workspace'), { recursive: true })
  await fs.writeFile(
    path.join(root, 'manifest.json'),
    '{"api_version":"v1","workspace":{"snapshot":"workspace.snapshot.tar"}}\n'
  )
  await fs.writeFile(path.join(root, 'workspace.snapshot.tar'), 'snapshot')
}

test('archives the same snapshot reproducibly and removes staging copies', async () => {
  await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'input-bundle-'))
  async function archive(name: string, mode: number, time: number) {
    const root = path.join(temp.path, name)
    await writeBundle(root)
    await fs.writeFile(path.join(root, 'workspace', 'local.txt'), name)
    const manifest = path.join(root, 'manifest.json')
    await fs.utimes(manifest, time, time)
    await fs.chmod(manifest, mode)
    const ref = await archiveInputBundle({ input_bundle_root: root })
    const bytes = await fs.readFile(new URL(ref.uri))
    await expect(fs.stat(root + '.tar')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(path.join(root, 'workspace'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(ref.size_bytes).toBe(bytes.byteLength)
    expect(zstdDecompressSync(bytes).byteLength).toBeGreaterThan(0)
    return { bytes, digest: ref.digest }
  }
  const first = await archive('a', 0o600, 123)
  expect(await archive('b', 0o644, 456)).toStrictEqual(first)
})

test('returns a local intent and checks the input actually built by its owner', async () => {
  await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'bundle-intent-'))
  const root = path.join(temp.path, 'bundle')
  await writeBundle(root)
  const args = { input_bundle_root: root, workflow: 'test' }
  const { input, input_bundle } = await archiveInputBundleAndBuildInput({
    ...args,
    build_input: (ref) => ({ run_id: 'owner', input_bundle: ref })
  })
  expect(input_bundle.uri).toMatch(/^file:/)
  expect(input).toStrictEqual({ run_id: 'owner', input_bundle })
  await expect(
    archiveInputBundleAndBuildInput({
      ...args,
      build_input: () => 'x'.repeat(MAX_WORKFLOW_INPUT_BYTES)
    })
  ).rejects.toThrow(String(MAX_WORKFLOW_INPUT_BYTES))
})
