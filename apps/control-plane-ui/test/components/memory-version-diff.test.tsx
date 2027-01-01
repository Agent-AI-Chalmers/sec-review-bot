import { act, fireEvent, screen, within } from '@testing-library/react'
import React from 'react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { expect, test, vi } from 'vitest'

import { App } from '../../browser/app/App.tsx'
import { MemoryVersionDiffContent } from '../../browser/features/memory/MemoryVersionDiff.tsx'
import { MemoryVersionDiffPage } from '../../browser/features/memory/MemoryViewerPage.tsx'
import { messages } from '../../browser/shared/i18n.tsx'
import { renderComponent } from './render.tsx'

test('a late 401 during version comparison replaces an earlier failure with sign-in', async () => {
  const current = Promise.withResolvers<Response>()
  const fetch = vi
    .fn<typeof window.fetch>()
    .mockResolvedValueOnce(Response.json({ version: 4, predecessor_version: 2 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockReturnValueOnce(current.promise)
  vi.stubGlobal('fetch', fetch)
  renderComponent(
    <MemoryRouter initialEntries={['/memory/versions/4/diff']}>
      <App />
    </MemoryRouter>
  )
  expect(await screen.findByText(messages.en.memoryDiffLoadFailed)).toBeVisible()
  await act(async () => current.resolve(new Response(null, { status: 401 })))
  expect(await screen.findByLabelText(messages.en.accessToken)).toBeVisible()
})

test('a failed comparison read can retry while the other version is still loading', async () => {
  const current = Promise.withResolvers<Response>()
  const fetch = vi
    .fn<typeof window.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockReturnValueOnce(current.promise)
    .mockResolvedValueOnce(Response.json({ files: { 'old.md': 'removed' } }))
  vi.stubGlobal('fetch', fetch)
  renderComponent(<MemoryVersionDiffContent version={4} predecessorVersion={2} />)

  const retry = await screen.findByRole('button', { name: messages.en.retry })
  expect(retry).toBeEnabled()
  fireEvent.click(retry)
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/memory/versions/2/content',
    '/api/memory/versions/4/content',
    '/api/memory/versions/2/content'
  ])
  await act(async () => current.resolve(Response.json({ files: {} })))
  expect(await screen.findByRole('button', { name: /old\.md/ })).toBeVisible()
})

test('a version comparison retries a failed record and then only its failed content load', async () => {
  const fetch = vi
    .fn<typeof window.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ version: 4, predecessor_version: 2 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ files: { 'MEMORY.md': 'Index' } }))
    .mockResolvedValueOnce(Response.json({ files: { 'MEMORY.md': 'Index', 'old.md': 'removed' } }))
  vi.stubGlobal('fetch', fetch)
  renderComponent(
    <MemoryRouter initialEntries={['/memory/versions/4/diff']}>
      <Routes>
        <Route path="/memory/versions/:version/diff" element={<MemoryVersionDiffPage />} />
      </Routes>
    </MemoryRouter>
  )
  expect(await screen.findByText(messages.en.memoryDiffLoadFailed)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: messages.en.retry }))
  expect(
    await screen.findByRole('heading', { name: 'Compare version 4 with version 2' })
  ).toBeVisible()
  expect(await screen.findByText(messages.en.memoryDiffLoadFailed)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: messages.en.retry }))
  const removed = await screen.findByRole('button', { name: /old\.md/ })
  expect(within(removed).getByText(messages.en.diffDeleted)).toBeVisible()
  expect(removed).toHaveAttribute('aria-current', 'true')
  expect(screen.queryByText(messages.en.memoryDiffLoadFailed)).not.toBeInTheDocument()
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/memory/versions/4',
    '/api/memory/versions/4',
    '/api/memory/versions/2/content',
    '/api/memory/versions/4/content',
    '/api/memory/versions/2/content'
  ])
})

test('switching a comparison ignores a late failure from the old version', async () => {
  const first = Promise.withResolvers<Response>()
  const fetch = vi
    .fn<typeof window.fetch>()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(Response.json({ files: { 'MEMORY.md': 'Current' } }))
  vi.stubGlobal('fetch', fetch)
  const { rerender } = renderComponent(
    <MemoryVersionDiffContent version={1} predecessorVersion={null} />
  )
  rerender(<MemoryVersionDiffContent version={2} predecessorVersion={null} />)
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  const current = await screen.findByRole('button', { name: /MEMORY\.md/ })
  await act(async () => {
    first.resolve(new Response(null, { status: 503 }))
  })
  expect(current).toHaveAttribute('aria-current', 'true')
  expect(screen.queryByText(messages.en.memoryDiffLoadFailed)).not.toBeInTheDocument()
})
