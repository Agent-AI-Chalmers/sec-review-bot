import { renderHook, screen, waitFor, within } from '@testing-library/react'
import React from 'react'
import { afterEach, expect, test, vi } from 'vitest'

import { Memory } from '../../browser/features/memory/Memory.js'
import { useMemoryResources } from '../../browser/features/memory/useMemoryResources.js'
import { api } from '../../browser/shared/api-client.js'
import { ConsoleQueries } from '../../browser/shared/queries.js'
import { renderComponent } from './render.js'

vi.mock('../../browser/shared/api-client.js', async (original) => ({
  ...(await original<typeof import('../../browser/shared/api-client.js')>()),
  api: vi.fn()
}))
afterEach(() => vi.resetAllMocks())

test('Memory has no last check until a catalog request completes', async () => {
  const first = Promise.withResolvers<unknown>()
  vi.mocked(api).mockReturnValue(first.promise)
  const { result } = renderHook(useMemoryResources, { wrapper: ConsoleQueries })
  expect(result.current.refreshing).toBe(true)
  expect(result.current.lastChecked).toBeUndefined()
  first.resolve({})
  await waitFor(() => expect(result.current.lastChecked).toBeInstanceOf(Date))
})

test('the overview shows a loading indicator while waiting for its first response', () => {
  vi.mocked(api).mockReturnValue(new Promise(() => {}))
  renderComponent(<Memory />)
  expect(within(screen.getByRole('tabpanel')).getByText('Loading…')).toBeVisible()
})

test('Memory shows a page-level error when the initial catalog requests fail', async () => {
  vi.mocked(api).mockRejectedValue(new Error('offline'))
  renderComponent(<Memory />)
  expect(await screen.findByText('Memory unavailable')).toBeVisible()
})
