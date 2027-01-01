import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import React from 'react'
import { expect, test, vi } from 'vitest'
import { userEvent } from 'vitest/browser'

import { MemoryEditorDialog } from '../../browser/features/memory/MemoryDialogs.tsx'
import { FileWorkspace } from '../../browser/features/workspace/FileWorkspace.tsx'
import { renderComponent } from './render.tsx'

vi.mock('../../browser/features/workspace/CodeEditor.tsx', () => ({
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

test('memory index content is editable but its required name is fixed', async () => {
  const files = { 'MEMORY.md': '# Index', 'topics/existing.md': 'Notes' }
  renderComponent(
    <MemoryEditorDialog
      files={files}
      initialFiles={files}
      busy={false}
      error={undefined}
      onFilesChange={vi.fn()}
      onCommit={vi.fn()}
      onClose={vi.fn()}
    />
  )
  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByRole('button', { name: 'Rename file' })).toBeDisabled()
  expect(within(dialog).getByRole('button', { name: 'Delete file' })).toBeDisabled()
  await userEvent.click(within(dialog).getByRole('button', { name: 'existing.md' }))
  expect(within(dialog).getByRole('button', { name: 'Rename file' })).toBeEnabled()
  expect(within(dialog).getByRole('button', { name: 'Delete file' })).toBeEnabled()
})

test('memory editor rejects invalid paths before updating the draft', async () => {
  const files = { 'MEMORY.md': '# Index', 'topics/existing.md': 'Notes' }
  const onFilesChange = vi.fn()
  renderComponent(
    <MemoryEditorDialog
      files={files}
      initialFiles={files}
      busy={false}
      error={undefined}
      onFilesChange={onFilesChange}
      onCommit={vi.fn()}
      onClose={vi.fn()}
    />
  )
  await userEvent.click(await screen.findByRole('button', { name: 'New file' }))
  const dialog = await screen.findByRole('dialog', { name: 'New file' })
  for (const path of ['new.md', 'topics/new.txt', 'topics/existing.md/sub.md']) {
    await userEvent.fill(within(dialog).getByRole('textbox'), path)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))
    expect(onFilesChange).not.toHaveBeenCalled()
    expect(within(dialog).getByRole('alert')).toBeVisible()
  }
  await userEvent.fill(within(dialog).getByRole('textbox'), 'topics/docs/new.md')
  await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))
  expect(onFilesChange).toHaveBeenCalledWith({ ...files, 'topics/docs/new.md': '' })
})

test.each([
  ['/guide.md', 'guide.md'],
  ['../guide.md', 'guide.md'],
  ['./notes%20one.md#section', 'topics/notes one.md'],
  ['notes%23one.md?mode=1#section', 'topics/notes#one.md'],
  ['notes%3Fone.md', 'topics/notes?one.md']
])('workspace links resolve %s against the right file', async (href, target) => {
  const onSelectFile = vi.fn()
  renderComponent(
    <FileWorkspace
      files={{
        'topics/index.md': `[Read notes](${href})`,
        'topics/guide.md': 'Nested',
        'topics/notes': 'Short name',
        [target]: 'Intended file'
      }}
      selectedFile="topics/index.md"
      onSelectFile={onSelectFile}
    />
  )
  const link = await screen.findByRole('link', { name: 'Read notes' })
  link.addEventListener('click', (event) => event.preventDefault())
  fireEvent.click(link)
  expect(onSelectFile).toHaveBeenCalledWith(target)
})
