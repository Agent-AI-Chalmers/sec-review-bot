import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { expect, test, vi } from 'vitest'
import { userEvent } from 'vitest/browser'

import { Viewer } from '../../browser/features/viewer/Viewer.tsx'
import { messages } from '../../browser/shared/i18n.tsx'
import { renderComponent } from './render.tsx'

test('rendering a new trajectory resets filters and section choices even when message IDs match', () => {
  renderComponent(<Viewer />)
  const draft = screen.getByRole('textbox')
  const replace = (content: string) => {
    const value = JSON.stringify({
      seq: 1,
      event: 'message',
      message: { id: 'one', role: 'assistant', content }
    })
    fireEvent.change(draft, { target: { value } })
  }
  replace('First recording')
  fireEvent.click(screen.getByRole('button', { name: 'Render' }))
  const message = () => screen.getByRole('button', { name: 'Message' })
  fireEvent.click(message())
  expect(message()).toHaveAttribute('aria-expanded', 'false')
  const search = screen.getByPlaceholderText(messages.en.trajectorySearch)
  fireEvent.change(search, { target: { value: 'First' } })
  fireEvent.click(screen.getByRole('button', { name: 'Edit input' }))
  replace('Second recording')
  expect(search).toHaveValue('First')
  expect(message()).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(screen.getByRole('button', { name: 'Render' }))
  expect(screen.getByPlaceholderText(messages.en.trajectorySearch)).toHaveValue('')
  expect(message()).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText('Second recording')).toBeVisible()
})

test('selecting the same file again restores its contents after a manual edit', async () => {
  const { container } = renderComponent(<Viewer />)
  const path = 'test/fixtures/trajectory-failed-analysis.jsonl'
  const selectFile = () => userEvent.upload(container.querySelector('input[type=file]')!, path)
  await selectFile()
  await userEvent.click(await screen.findByRole('button', { name: 'Edit input' }))
  const input = screen.getByLabelText<HTMLTextAreaElement>('Paste trajectory JSONL')
  const original = input.value
  fireEvent.change(input, { target: { value: 'modified' } })
  await selectFile()
  await waitFor(() => expect(input.value).not.toBe('modified'))
  expect(input.value).toBe(original)
})

test('emptying a draft still allows the rendered investigation to be cleared', () => {
  renderComponent(<Viewer />)
  const input = screen.getByRole('textbox')
  const draft = JSON.stringify({
    seq: 1,
    event: 'message',
    message: { id: 'one', role: 'assistant', content: 'Existing investigation' }
  })
  fireEvent.change(input, { target: { value: draft } })
  fireEvent.click(screen.getByRole('button', { name: 'Render' }))
  fireEvent.click(screen.getByRole('button', { name: 'Edit input' }))
  fireEvent.change(input, { target: { value: '' } })
  fireEvent.click(screen.getByRole('button', { name: 'Clear viewer' }))
  expect(screen.queryByText('Existing investigation')).toBeNull()
})

test.each(['success', 'failure'])(
  'manual input supersedes a pending file read on %s',
  async (outcome) => {
    const { container } = renderComponent(<Viewer />)
    const read = Promise.withResolvers<ArrayBuffer>()
    const file = new File([], 'slow.jsonl')
    vi.spyOn(file, 'arrayBuffer').mockReturnValue(read.promise)
    fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [file] } })
    const input = screen.getByRole<HTMLTextAreaElement>('textbox')
    fireEvent.change(input, { target: { value: 'current draft' } })
    await act(async () => {
      if (outcome === 'success') {
        read.resolve(new TextEncoder().encode('older draft').buffer)
      } else {
        read.reject(new Error('unreadable file'))
      }
    })
    expect(input.value).toBe('current draft')
    expect(screen.queryByRole('alert')).toBeNull()
  }
)

test('editing an uploaded file detaches the draft from its original filename', async () => {
  const { container } = renderComponent(<Viewer />)
  const file = new File(['invalid'], 'sample.jsonl')
  fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [file] } })
  await screen.findByText('sample.jsonl')
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'different input' } })
  expect(screen.queryByText('sample.jsonl')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
})

test('rendering pasted content takes precedence over an unfinished upload', async () => {
  const { container } = renderComponent(<Viewer />)
  const draft = JSON.stringify({
    seq: 1,
    event: 'message',
    message: { id: 'one', role: 'assistant', content: 'Local answer' }
  })
  fireEvent.change(screen.getByRole('textbox'), { target: { value: draft } })
  const read = Promise.withResolvers<ArrayBuffer>()
  const file = new File([], 'previous.jsonl')
  vi.spyOn(file, 'arrayBuffer').mockReturnValue(read.promise)
  fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [file] } })
  fireEvent.click(screen.getByRole('button', { name: 'Render' }))
  await act(async () => {
    read.resolve(new ArrayBuffer(0))
  })
  expect(screen.getByText('Local answer')).toBeDefined()
})
