import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { afterEach, expect, test, type TestContext, vi } from 'vitest'

import {
  configuredGitTimeoutMs,
  exportWorkspaceWindow,
  exportWorkspaceCommits,
  exportWorkspaceChangedFiles,
  createWorkspaceSnapshotTar,
  exportWorkspaceDiff,
  materializeWorkspaceWithCommitHistory,
  retryGitFetch,
  withConfiguredGitFetchProxy
} from '../../src/artifacts/git-workspace.ts'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

test('retryGitFetch retries with exponential delays and then succeeds', async () => {
  let attempts = 0
  const delays: number[] = []

  await retryGitFetch(
    async () => {
      attempts += 1
      if (attempts < 3) {
        throw new Error('temporary fetch failure')
      }
    },
    async (delay_ms) => {
      delays.push(delay_ms)
    }
  )

  expect(attempts).toBe(3)
  expect(delays).toStrictEqual([1000, 2000])
})

test('retryGitFetch preserves the final fetch error', async () => {
  const failure = new Error('permanent fetch failure')
  const fetch = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error('temporary'))
    .mockRejectedValueOnce(new Error('still temporary'))
    .mockRejectedValue(failure)

  await expect(retryGitFetch(fetch, async () => {})).rejects.toBe(failure)
  expect(fetch).toHaveBeenCalledTimes(3)
})

test('withConfiguredGitFetchProxy leaves fetch options unchanged without a proxy', () => {
  const options = {
    config: ['credential.helper='],
    env: { GIT_TERMINAL_PROMPT: '0' }
  }

  expect(withConfiguredGitFetchProxy(options, '')).toBe(options)
  expect(withConfiguredGitFetchProxy(options, '  ')).toBe(options)
})

test('withConfiguredGitFetchProxy adds a fetch-only Git proxy', () => {
  const options = {
    config: ['credential.helper='],
    env: { GIT_TERMINAL_PROMPT: '0' }
  }

  expect(withConfiguredGitFetchProxy(options, ' http://host.docker.internal:7897 ')).toStrictEqual({
    config: ['credential.helper='],
    env: {
      GIT_TERMINAL_PROMPT: '0',
      http_proxy: 'http://host.docker.internal:7897',
      https_proxy: 'http://host.docker.internal:7897'
    }
  })
})

afterEach(() => vi.unstubAllEnvs())

async function repository(t: TestContext) {
  const temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'git-workspace-'))
  t.onTestFinished(() => temp.remove())
  const source = path.join(temp.path, 'source')
  const workspace = path.join(temp.path, 'workspace')
  await git(temp.path, ['init', '-b', 'main', source])
  await git(source, ['config', 'user.name', 'Test User'])
  await git(source, ['config', 'user.email', 'test@example.com'])

  async function commit(message: string) {
    await git(source, ['add', '-A'])
    await git(source, ['commit', '-m', message])
    return await git(source, ['rev-parse', 'HEAD'])
  }
  return { source, workspace, commit }
}

test('materializeWorkspaceWithCommitHistory pins the actual window and removes stale fetch data', async (t) => {
  const { source, workspace, commit } = await repository(t)
  const file = path.join(source, 'README.md')
  await fs.writeFile(file, 'base\n')
  const base = await commit('pr base')
  await fs.writeFile(file, 'previous\n')
  const previous = await commit('previous head')
  await fs.writeFile(file, 'current\n')
  const head = await commit('current head')

  await fs.mkdir(workspace)
  await fs.writeFile(path.join(workspace, 'old.txt'), 'stale')
  await materializeWorkspaceWithCommitHistory({
    workspace_path: workspace,
    git_remote_url: source,
    refs: [base, previous, head],
    window_base_sha: previous
  })
  expect(await git(workspace, ['rev-parse', 'HEAD'])).toBe(head)
  expect(await git(workspace, ['rev-parse', 'refs/sec-review/head'])).toBe(head)
  expect(await git(workspace, ['rev-parse', 'refs/sec-review/base'])).toBe(previous)
  expect(await git(workspace, ['rev-parse', 'refs/sec-review/pinned-0'])).toBe(base)
  expect(await git(workspace, ['diff', '--name-only', base + '..' + head])).toBe('README.md')
  expect(await git(workspace, ['remote'])).toBe('')
  expect(await fs.readdir(workspace)).not.toContain('old.txt')
  const metadata = await fs.readdir(path.join(workspace, '.git'))
  expect(metadata).not.toContain('FETCH_HEAD')
  expect(metadata).not.toContain('logs')
})

test('materializeWorkspaceWithCommitHistory uses a shallow checkout for a single distinct ref', async (t) => {
  const { source, workspace, commit } = await repository(t)
  const file = path.join(source, 'app')
  await fs.writeFile(file, 'base')
  const base = await commit('base')
  await fs.writeFile(file, 'head')
  const head = await commit('head')

  await materializeWorkspaceWithCommitHistory({
    workspace_path: workspace,
    git_remote_url: source,
    refs: ['', ' ' + head + ' ', head]
  })
  expect(await git(workspace, ['rev-parse', 'HEAD'])).toBe(head)
  expect(await git(workspace, ['rev-list', '--count', 'HEAD'])).toBe('1')
  expect(await git(workspace, ['rev-parse', '--is-shallow-repository'])).toBe('true')
  await expect(git(workspace, ['cat-file', '-e', base + '^{commit}'])).rejects.toMatchObject({
    code: 128
  })
})

test.for([
  { refs: [' '], hint: /at least one ref/ },
  { refs: ['--help'], hint: /refs must not start/ },
  {
    refs: ['a'.repeat(40)],
    window_base_sha: 'b'.repeat(40),
    hint: /window_base_sha must be one of refs/
  }
])(
  'materializeWorkspaceWithCommitHistory refuses invalid inputs before fetch ($hint)',
  async (invalid, t) => {
    const { source, workspace } = await repository(t)
    await expect(
      materializeWorkspaceWithCommitHistory({
        ...invalid,
        workspace_path: workspace,
        git_remote_url: source
      })
    ).rejects.toThrow(invalid.hint)
  }
)

test('createWorkspaceSnapshotTar restores compacted objects and the original commit relationship', async (t) => {
  const { source, workspace, commit } = await repository(t)
  const file = path.join(source, 'README.md')
  await fs.writeFile(file, 'before\n')
  const base = await commit('base')
  await fs.writeFile(file, 'after\n')
  const head = await commit('head')
  expect(await git(source, ['count-objects', '-v'])).toMatch(/^count: [1-9]/)

  const archive = path.join(workspace, 'snapshot.tar')
  await createWorkspaceSnapshotTar({ workspace_path: source, tar_path: archive })
  expect(await git(source, ['count-objects', '-v'])).toMatch(/^count: 0$/m)
  await execFileAsync('tar', ['-xf', archive, '-C', workspace])
  const restored = path.join(workspace, 'source')
  await git(restored, ['fsck', '--strict'])
  expect(await git(restored, ['rev-parse', 'HEAD'])).toBe(head)
  expect(await git(restored, ['diff', '--name-only', base + '..' + head])).toBe('README.md')
  expect(await git(restored, ['count-objects', '-v'])).toMatch(/^count: 0$/m)
})

const timeoutKey = 'GITHUB_INTEGRATION_GIT_TIMEOUT_MS'

test('configuredGitTimeoutMs defaults and accepts a positive millisecond override', () => {
  vi.stubEnv(timeoutKey, undefined)
  expect(configuredGitTimeoutMs()).toBe(600_000)
  vi.stubEnv(timeoutKey, '1500')
  expect(configuredGitTimeoutMs()).toBe(1500)
})

test.each(['', '0', '-1', 'abc', '1.5', '10s'])('configuredGitTimeoutMs rejects %j', (value) => {
  vi.stubEnv(timeoutKey, value)
  expect(() => configuredGitTimeoutMs()).toThrow(/GITHUB_INTEGRATION_GIT_TIMEOUT_MS/)
})

test.each(['checkout', 'diff'])(
  'a timed out Git %s kills the local subprocess',
  async (operation) => {
    await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'slow-git-'))
    await fs.writeFile(path.join(temp.path, 'git'), '#!/bin/sh\nexec sleep 2\n', { mode: 0o700 })
    vi.stubEnv('PATH', temp.path + path.delimiter + process.env.PATH)
    vi.stubEnv(timeoutKey, '75')
    const command =
      operation === 'checkout'
        ? materializeWorkspaceWithCommitHistory({
            workspace_path: path.join(temp.path, 'workspace'),
            git_remote_url: temp.path,
            refs: ['main']
          })
        : exportWorkspaceDiff({ workspace_path: temp.path, base_sha: 'before', head_sha: 'after' })
    await expect(command).rejects.toMatchObject({ killed: true, signal: 'SIGTERM' })
  }
)

test('exportWorkspaceDiff retains a pure rename and every rewritten line past the default buffer', async (t) => {
  const { source, commit } = await repository(t)
  const file = path.join(source, 'big.html')
  await fs.writeFile(path.join(source, 'old-name.md'), 'stable\n')
  await fs.writeFile(file, 'line\n'.repeat(20_000))
  const base_sha = await commit('before')
  await git(source, ['mv', 'old-name.md', 'new-name.md'])
  const replacement = 'changed line ' + 'x'.repeat(48)
  await fs.writeFile(file, (replacement + '\n').repeat(20_000))
  const head_sha = await commit('after')
  const diff = await exportWorkspaceDiff({ workspace_path: source, base_sha, head_sha })
  expect(diff).toContain('rename from old-name.md\nrename to new-name.md')
  expect(diff).toContain('b/big.html')
  expect(Buffer.byteLength(diff)).toBeGreaterThan(1024 * 1024)
  expect(diff.split('\n').filter((line) => line === '+' + replacement)).toHaveLength(20_000)
})

test.each([
  exportWorkspaceDiff,
  exportWorkspaceChangedFiles,
  exportWorkspaceWindow,
  exportWorkspaceCommits
])('%s rejects invalid comparison endpoints before invoking Git', async (compare) => {
  for (const bad of ['   ', ' --help']) {
    const refs = { workspace_path: os.tmpdir(), base_sha: 'before', head_sha: 'after' }
    await expect(compare({ ...refs, base_sha: bad })).rejects.toThrow(/valid base_sha/)
    await expect(compare({ ...refs, head_sha: bad })).rejects.toThrow(/valid head_sha/)
  }
})

test.for(['external', 'textconv'])(
  'exportWorkspaceDiff ignores %s output for binary files',
  async (driver, t) => {
    const { source, workspace, commit } = await repository(t)
    if (driver === 'textconv') {
      await fs.writeFile(path.join(source, '.gitattributes'), '*.bin diff=preview\n')
    }
    const blob = path.join(source, 'blob.bin')
    await fs.writeFile(blob, Buffer.from([0, 1, 65, 0]))
    const base_sha = await commit('before')
    await fs.writeFile(blob, Buffer.from([0, 1, 90, 0]))
    const head_sha = await commit('after')
    await materializeWorkspaceWithCommitHistory({
      workspace_path: workspace,
      git_remote_url: source,
      refs: [base_sha, head_sha]
    })
    if (driver === 'external') {
      vi.stubEnv('GIT_CONFIG_COUNT', '1')
      vi.stubEnv('GIT_CONFIG_KEY_0', 'diff.external')
      vi.stubEnv('GIT_CONFIG_VALUE_0', '/bin/echo CUSTOM-DIFF')
    } else {
      const preview = path.join(path.dirname(workspace), 'preview.sh')
      await fs.writeFile(preview, '#!/bin/sh\necho CUSTOM-DIFF\nod -An -c "$1"\n', { mode: 0o700 })
      await git(workspace, ['config', 'diff.preview.textconv', preview])
    }
    expect(await git(workspace, ['diff', base_sha, head_sha])).toContain('CUSTOM-DIFF')
    const refs = { workspace_path: workspace, base_sha, head_sha }
    const diff = await exportWorkspaceDiff(refs)
    expect(diff).not.toContain('CUSTOM-DIFF')
    expect(diff).toContain('Binary files a/blob.bin and b/blob.bin differ')
    expect((await exportWorkspaceWindow(refs)).files).toEqual([
      {
        filename: 'blob.bin',
        status: 'modified',
        previous_path: null,
        additions: 0,
        deletions: 0,
        patch: null
      }
    ])
  }
)

test('exportWorkspaceWindow excludes base-only work from the patch, files and commits', async (t) => {
  const { source, workspace, commit } = await repository(t)
  const file = path.join(source, 'app.txt')
  await fs.writeFile(file, 'base line\n')
  await commit('branch point')
  await git(source, ['branch', 'feature'])
  await fs.appendFile(file, 'base-only line\n')
  await fs.writeFile(path.join(source, 'only-main'), 'main\n')
  const base_sha = await commit('base branch work')
  await git(source, ['checkout', 'feature'])
  await fs.appendFile(file, 'pr-only line\n')
  const head_sha = await commit('PR work')
  await materializeWorkspaceWithCommitHistory({
    workspace_path: workspace,
    git_remote_url: source,
    refs: [base_sha, head_sha],
    window_base_sha: base_sha
  })
  expect(await git(workspace, ['rev-parse', 'refs/sec-review/base'])).toBe(base_sha)
  const refs = { workspace_path: workspace, base_sha, head_sha }
  const diff = await exportWorkspaceDiff(refs)
  expect(diff).toContain('+pr-only line')
  expect(diff).not.toContain('base-only line')
  const result = await exportWorkspaceWindow(refs)
  expect(result.commit_shas).toEqual([head_sha])
  expect(result.files.map((file) => file.filename)).toEqual(['app.txt'])
  expect(result.files[0]?.patch).toBe(diff)
})

test('exportWorkspaceWindow matches quoted paths to their own patches and line counts', async (t) => {
  const { source, commit } = await repository(t)
  const tab = 'file\tname.txt'
  await fs.writeFile(path.join(source, tab), 'a\n')
  const base_sha = await commit('before')
  await fs.appendFile(path.join(source, tab), 'b\nc\n')
  const names = ['quote"name.txt', '中文名.txt', 'line\nbreak.txt', 'two words.txt']
  for (const [index, name] of names.entries()) {
    await fs.writeFile(path.join(source, name), 'content-' + index + '\n')
  }
  const head_sha = await commit('after')
  const { files } = await exportWorkspaceWindow({ workspace_path: source, base_sha, head_sha })
  expect(files.map((file) => file.filename).sort()).toEqual([...names, tab].sort())
  const byName = new Map(files.map((file) => [file.filename, file]))
  expect(byName.get(tab)).toMatchObject({ status: 'modified', additions: 2, deletions: 0 })
  expect(byName.get(tab)?.patch).toContain('+b\n+c')
  for (const [index, name] of names.entries()) {
    const file = byName.get(name)
    expect(file).toMatchObject({ status: 'added', previous_path: null, additions: 1, deletions: 0 })
    expect(file?.patch).toMatch(/^diff --git /)
    expect(file?.patch).toContain('+content-' + index)
  }
})

test('exportWorkspaceWindow distinguishes pure and edited renames from deletions', async (t) => {
  const { source, commit } = await repository(t)
  await fs.writeFile(path.join(source, 'old'), 'one\ntwo\nthree\nfour\n')
  await fs.writeFile(path.join(source, 'moved'), 'unchanged\n')
  await fs.writeFile(path.join(source, 'gone'), 'g1\ng2\ng3\n')
  const base_sha = await commit('before')
  await git(source, ['mv', 'old', 'new'])
  await fs.appendFile(path.join(source, 'new'), 'five\n')
  await git(source, ['mv', 'moved', 'renamed'])
  await fs.unlink(path.join(source, 'gone'))
  const head_sha = await commit('after')
  const { files } = await exportWorkspaceWindow({ workspace_path: source, base_sha, head_sha })
  expect(files).toMatchObject([
    { filename: 'gone', status: 'deleted', previous_path: null, additions: 0, deletions: 3 },
    { filename: 'new', status: 'renamed', previous_path: 'old', additions: 1, deletions: 0 },
    { filename: 'renamed', status: 'renamed', previous_path: 'moved', additions: 0, deletions: 0 }
  ])
  expect(files[0]?.patch).toContain('-g3')
  expect(files[1]?.patch).toContain('+five')
  expect(files[2]?.patch).toContain('rename from moved\nrename to renamed')
})

test('exportWorkspaceWindow reports empty and long histories in application order', async (t) => {
  const { source, workspace, commit } = await repository(t)
  await fs.writeFile(path.join(source, 'f.txt'), 'start\n')
  const base_sha = await commit('start')
  expect(
    await exportWorkspaceWindow({ workspace_path: source, base_sha, head_sha: base_sha })
  ).toEqual({ files: [], commit_shas: [] })

  // Exceed a 250-commit API page and record the expected order as commits are made.
  const { stdout } = await execFileAsync(
    'bash',
    [
      '-ec',
      'for i in {1..260}; do echo "line$i" >> f.txt; git commit -qam "c$i"; git rev-parse HEAD; done'
    ],
    { cwd: source }
  )
  const expected = stdout.trim().split('\n')
  expect(expected).toHaveLength(260)
  const head_sha = expected.at(-1)!
  await materializeWorkspaceWithCommitHistory({
    workspace_path: workspace,
    git_remote_url: source,
    refs: [base_sha, head_sha]
  })
  const result = await exportWorkspaceWindow({ workspace_path: workspace, base_sha, head_sha })
  expect(result.commit_shas).toEqual(expected)
})

test('exportWorkspaceWindow preserves text that mentions the Git binary marker', async (t) => {
  const { source, commit } = await repository(t)
  const manual = path.join(source, 'manual.txt')
  await fs.writeFile(manual, 'Examples\n')
  const base_sha = await commit('before')
  await fs.appendFile(manual, 'Binary files a/x and b/x differ\n')
  await fs.writeFile(path.join(source, 'Binary files.md'), 'Notes\n')
  await fs.writeFile(path.join(source, 'data.bin'), Buffer.from([0, 1, 2]))
  const head_sha = await commit('after')

  const { files } = await exportWorkspaceWindow({ workspace_path: source, base_sha, head_sha })
  const patches = new Map(files.map((file) => [file.filename, file.patch]))
  expect(patches.get('data.bin')).toBeNull()
  expect(patches.get('manual.txt')).toContain('+Binary files a/x and b/x differ')
  expect(patches.get('Binary files.md')).toContain('+Notes')
})

test.for(['to-link', 'to-file'])(
  'exportWorkspaceWindow keeps a %s type change on one path between two edits',
  async (direction, t) => {
    const { source, commit } = await repository(t)
    const entry = path.join(source, 'middle\tentry')
    const writeTarget = async (link: boolean) => {
      if (link) {
        await fs.symlink('a.txt', entry)
      } else {
        await fs.writeFile(entry, 'regular file\n')
      }
    }
    await fs.writeFile(path.join(source, 'a.txt'), 'start\n')
    await fs.writeFile(path.join(source, 'z.txt'), 'end\n')
    await writeTarget(direction === 'to-file')
    const base_sha = await commit('before')
    await fs.appendFile(path.join(source, 'a.txt'), 'first\n')
    await fs.appendFile(path.join(source, 'z.txt'), 'last\n')
    await fs.unlink(entry)
    await writeTarget(direction === 'to-link')
    const head_sha = await commit('after')

    const { files } = await exportWorkspaceWindow({ workspace_path: source, base_sha, head_sha })
    expect(files.map((file) => file.filename)).toEqual(['a.txt', 'middle\tentry', 'z.txt'])
    expect(files[0]?.patch).toContain('+first')
    expect(files[1]).toMatchObject({
      status: 'type_changed',
      previous_path: null,
      additions: 1,
      deletions: 1
    })
    expect(files[1]?.patch).toContain(direction === 'to-link' ? '-regular file' : '-a.txt')
    expect(files[1]?.patch).toContain(direction === 'to-link' ? '+a.txt' : '+regular file')
    expect(files[2]?.patch).toContain('+last')
  }
)

test('exportWorkspaceWindow keeps the text hunk when replacing a binary with a link', async (t) => {
  const { source, commit } = await repository(t)
  const entry = path.join(source, 'entry')
  await fs.writeFile(path.join(source, 'target'), 'content\n')
  await fs.writeFile(entry, Buffer.from([0, 1, 2]))
  const base_sha = await commit('binary')
  await fs.unlink(entry)
  await fs.symlink('target', entry)
  const head_sha = await commit('link')

  const { files } = await exportWorkspaceWindow({ workspace_path: source, base_sha, head_sha })
  expect(files[0]?.patch).toContain('+target')
})
