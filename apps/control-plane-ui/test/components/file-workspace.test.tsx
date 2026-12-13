import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import React from 'react'
import { expect, test, vi } from 'vitest'
import { userEvent } from 'vitest/browser'

import { FileWorkspace } from '../../browser/features/workspace/FileWorkspace.js'
import { renderComponent } from './render.js'

vi.mock('../../browser/features/workspace/CodeEditor.js', () => ({
  CodeEditor: (): null => null
}))

test.each(['new', 'rename'] as const)(
  '%s with the selected file name preserves the draft',
  async (operation) => {
    const onFilesChange = vi.fn()
    renderComponent(
      <FileWorkspace
        files={{ 'MEMORY.md': 'Keep this draft', 'notes.md': 'Notes' }}
        selectedFile="MEMORY.md"
        onSelectFile={vi.fn()}
        editable
        onFilesChange={onFilesChange}
      />
    )
    await userEvent.click(
      screen.getByRole('button', {
        name: operation === 'new' ? 'New file' : 'Rename file'
      })
    )
    const dialog = await screen.findByRole('dialog')
    await userEvent.fill(within(dialog).getByRole('textbox', { name: 'File path' }), 'MEMORY.md')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))
    expect(onFilesChange).not.toHaveBeenCalled()
    if (operation === 'new') {
      await waitFor(() => expect(within(dialog).getByRole('alert')).toBeVisible())
    }
  }
)

test('file navigation exposes current file and directory expansion', async () => {
  renderComponent(
    <FileWorkspace
      files={{ 'notes/MEMORY.md': 'Keep this draft' }}
      selectedFile="notes/MEMORY.md"
      onSelectFile={vi.fn()}
    />
  )
  expect(screen.getByRole('button', { name: 'MEMORY.md' })).toHaveAttribute('aria-current', 'true')
  const directory = screen.getByRole('button', { name: 'notes' })
  expect(directory).toHaveAttribute('aria-expanded', 'true')
  await userEvent.click(directory)
  expect(directory).toHaveAttribute('aria-expanded', 'false')
})

test('a fresh workspace starts at the same width as a splitter reset', () => {
  renderComponent(
    <div style={{ width: 900 }}>
      <FileWorkspace
        files={{ 'notes.md': 'Notes' }}
        selectedFile="notes.md"
        onSelectFile={vi.fn()}
      />
    </div>
  )
  const splitter = screen.getByRole('separator', { hidden: true })
  const initial = splitter.getAttribute('aria-valuenow')
  fireEvent.doubleClick(splitter)
  expect(splitter.getAttribute('aria-valuenow')).toBe(initial)
})

test.each(['pointercancel', 'lostpointercapture'])('%s ends a file tree resize', (event) => {
  renderComponent(
    <div style={{ width: 900 }}>
      <FileWorkspace
        files={{ 'notes.md': 'Notes' }}
        selectedFile="notes.md"
        onSelectFile={vi.fn()}
      />
    </div>
  )
  const splitter = screen.getByRole('separator', { hidden: true })
  const width = splitter.getAttribute('aria-valuenow')
  vi.spyOn(splitter, 'setPointerCapture')
    .mockImplementationOnce(() => {
      throw new DOMException('Inactive pointer', 'NotFoundError')
    })
    .mockImplementation(() => {})
  fireEvent.pointerDown(splitter, { pointerId: 1, clientX: 200 })
  fireEvent.pointerDown(splitter, { pointerId: 2, clientX: 200 })
  fireEvent.pointerMove(splitter, { pointerId: 2, clientX: 240 })
  expect(splitter.getAttribute('aria-valuenow')).not.toBe(width)
  fireEvent(splitter, new PointerEvent(event, { bubbles: true, pointerId: 2 }))
  fireEvent.pointerMove(splitter, { pointerId: 2, clientX: 300 })
  expect(splitter.getAttribute('aria-valuenow')).toBe(width)
})
