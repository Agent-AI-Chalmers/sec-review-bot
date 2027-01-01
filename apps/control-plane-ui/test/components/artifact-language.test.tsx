import { fireEvent, screen, within } from '@testing-library/react'
import React from 'react'
import { afterEach, expect, test, vi } from 'vitest'

import { PreferenceControls } from '../../browser/app/preferences.tsx'
import { MemoryVersionDiffContent } from '../../browser/features/memory/MemoryVersionDiff.tsx'
import { TrajectoryContent } from '../../browser/features/trajectory/TrajectoryContent.tsx'
import { Viewer } from '../../browser/features/viewer/Viewer.tsx'
import { messages } from '../../browser/shared/i18n.tsx'
import { renderComponent } from './render.tsx'

afterEach(() => vi.unstubAllGlobals())

test('an interrupted version comparison stops loading and displays an error', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('interrupted', 'AbortError')))
  renderComponent(<MemoryVersionDiffContent version={1} predecessorVersion={null} />)
  expect(await screen.findByText(messages.en.memoryDiffLoadFailed)).toBeVisible()
})

test('switching language keeps the loaded trajectory and current search', async () => {
  const fetch = vi.fn(async () =>
    Response.json({
      events: [
        { seq: 1, event: 'message', message: { id: 'one', role: 'assistant', content: 'Note' } }
      ]
    })
  )
  vi.stubGlobal('fetch', fetch)
  renderComponent(
    <>
      <PreferenceControls />
      <TrajectoryContent contentHref="/memory/versions/1/trajectory/content" />
    </>
  )
  await screen.findByText('Note')
  fireEvent.change(screen.getByPlaceholderText(messages.en.trajectorySearch), {
    target: { value: 'note' }
  })
  fireEvent.click(screen.getByRole('button', { name: 'Language' }))
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(screen.getByPlaceholderText(messages.zh.trajectorySearch)).toHaveValue('note')
})

test('switching language keeps the selected file in a version comparison', async () => {
  const fetch = vi.fn(async () =>
    Response.json({ files: { 'MEMORY.md': 'Index', 'topics/notes.md': 'Notes' } })
  )
  vi.stubGlobal('fetch', fetch)
  renderComponent(
    <>
      <PreferenceControls />
      <MemoryVersionDiffContent version={1} predecessorVersion={null} />
    </>
  )
  fireEvent.click(await screen.findByRole('button', { name: /notes\.md/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Language' }))
  expect(fetch).toHaveBeenCalledTimes(1)
  const selection = screen.getByRole('button', { name: /notes\.md/ })
  expect(selection).toHaveAttribute('aria-current', 'true')
  expect(within(selection).getByText(messages.zh.diffAdded)).toBeVisible()
})

test('an existing local parse error follows the selected language', () => {
  renderComponent(
    <>
      <PreferenceControls />
      <Viewer />
    </>
  )
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'invalid' } })
  fireEvent.click(screen.getByRole('button', { name: 'Render' }))
  expect(screen.getByRole('alert')).toHaveTextContent(messages.en.viewerParseFailed)
  fireEvent.click(screen.getByRole('button', { name: 'Language' }))
  expect(screen.getByRole('alert')).toHaveTextContent(messages.zh.viewerParseFailed)
})
