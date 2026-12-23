import { screen } from '@testing-library/react'
import React from 'react'
import { expect, test } from 'vitest'

import { DiffView } from '../../browser/features/trajectory/DiffView.js'
import { renderComponent } from './render.js'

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
