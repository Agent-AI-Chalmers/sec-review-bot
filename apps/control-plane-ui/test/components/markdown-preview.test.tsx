import { screen } from '@testing-library/react'
import React from 'react'
import { expect, test, vi } from 'vitest'
import { userEvent } from 'vitest/browser'

import { MarkdownPreview } from '../../browser/features/workspace/MarkdownPreview.tsx'
import { renderComponent } from './render.tsx'

test('workspace links retain Markdown titles while opening local files', async () => {
  const open = vi.fn(() => true)
  renderComponent(<MarkdownPreview source={'[Notes](notes.md "Review notes")'} onOpenLink={open} />)
  const link = screen.getByRole('link', { name: 'Notes' })
  expect(link).toHaveAttribute('title', 'Review notes')
  await userEvent.click(link)
  expect(open).toHaveBeenCalledWith('notes.md')
})
