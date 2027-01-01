import { screen } from '@testing-library/react'
import React from 'react'
import { expect, test } from 'vitest'
import { userEvent } from 'vitest/browser'

import { DiffView } from '../../browser/features/trajectory/DiffView.tsx'
import { renderComponent } from './render.tsx'

const textDiff = '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new'

test('mixed Git diffs list binary changes alongside readable text hunks', () => {
  const patch = [
    'diff --git a/logo dark.png b/logo dark.png',
    'Binary files a/logo dark.png and b/logo dark.png differ',
    'diff --git a/icon.png b/icon.png',
    'GIT binary patch',
    'literal 2',
    'JcmZQb1ONa700IC2',
    '',
    'diff --git a/file.txt b/file.txt',
    textDiff
  ].join('\n')
  renderComponent(<DiffView text={patch} query="" />)
  expect(screen.getByText('logo dark.png')).toBeVisible()
  expect(screen.getByText('icon.png')).toBeVisible()
  expect(screen.queryByText('JcmZQb1ONa700IC2')).toBeNull()
  expect(screen.getByText('+new')).toBeVisible()
})

test.each(['old', 'new'])(
  'missing final newline stays on the %s side of the change',
  async (side) => {
    const marker = '\\ No newline at end of file'
    const patch = [
      '--- a/file',
      '+++ b/file',
      '@@ -1 +1 @@',
      '-hello',
      ...(side === 'old' ? [marker] : []),
      '+hello',
      ...(side === 'new' ? [marker] : [])
    ].join('\n')
    renderComponent(<DiffView text={patch} query="" />)
    expect(screen.getByText(marker)).toBeVisible()
    expect(screen.getByText('+1 −1')).toBeVisible()
    await userEvent.setup().click(screen.getByText('Side by side'))
    expect(screen.getByText(marker).closest('.trajectory-diff-cell')).toHaveClass(side)
  }
)

test('a truncated patch retains the unfinished file header and truncation warning', () => {
  const text =
    '*** Begin Patch\n*** Update File: first\n@@\n-old\n+new\n*** Update File: second\n@@'
  renderComponent(<DiffView text={text} query="" truncated />)
  expect(screen.getByText('*** Update File: second')).toBeVisible()
  expect(screen.getByText(/tool truncated this diff/i)).toBeVisible()
})
