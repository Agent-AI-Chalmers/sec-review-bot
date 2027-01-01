import fs from 'node:fs/promises'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { expect, test, vi } from 'vitest'

import { formatGenerated } from '../src/format-generated.ts'

test('generated types use the repository style even beside a conflicting local config', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'generated-format-'))
  try {
    await writeFile(path.join(directory, '.oxfmtrc.json'), JSON.stringify({ semi: true }))
    const output = path.join(directory, 'types.ts')
    const source = 'export type Result = "ok";'
    const result = await formatGenerated(output, source)
    expect(result).toBe(await formatGenerated('types.ts', source))
    expect(await formatGenerated(output, result)).toBe(result)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('generated Markdown preserves prose and embedded source examples', async () => {
  const page = [
    'A long paragraph. '.repeat(12).trim(),
    '',
    '```ts',
    'const  x="a";',
    '```',
    ''
  ].join('\n')
  expect(await formatGenerated('STATE_MACHINES.zh.md', page)).toBe(page)
})

test('invalid generated source fails rather than committing partial formatter output', async () => {
  await expect(formatGenerated('broken.ts', 'export type = {')).rejects.toThrow('Failed to format')
})

test('unsupported config overrides fail instead of silently using different formatting', async () => {
  const config = { overrides: [{ files: ['*.ts'], options: { printWidth: 40 } }] }
  const read = vi.spyOn(fs, 'readFile').mockResolvedValueOnce(JSON.stringify(config))
  try {
    await expect(formatGenerated('types.ts', 'export type A = string')).rejects.toThrow(
      'Unsupported formatter overrides'
    )
  } finally {
    read.mockRestore()
  }
})
