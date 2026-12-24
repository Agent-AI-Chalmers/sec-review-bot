import { act, renderHook } from '@testing-library/react'
import React from 'react'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { expect, test, vi } from 'vitest'

import {
  runsRequestQuery,
  useRunsLocation
} from '../../browser/features/runs/overview/useRunsLocation.js'

function renderNavigation(entry = '/runs') {
  return renderHook(() => ({ ...useRunsLocation(), navigate: useNavigate() }), {
    wrapper: ({ children }) => <MemoryRouter initialEntries={[entry]}>{children}</MemoryRouter>
  }).result
}

test('back restores the previous pagination trail across filters sharing a cursor', async () => {
  const location = renderNavigation()
  act(() => location.current.openNextPage('first'))
  act(() => location.current.openNextPage('shared'))
  act(() => location.current.updateFilter('workflow', 'issue-review'))
  act(() => location.current.openNextPage('shared'))
  expect(location.current.openPreviousPage).not.toBeNull()
  await act(async () => location.current.navigate(-2))
  expect(location.current.search.has('workflow')).toBe(false)
  act(() => location.current.openPreviousPage?.())
  expect(location.current.search.get('cursor')).toBe('first')
})

test('relative ranges replace absolute bounds on selection and in shared links', () => {
  const bounds = 'from=2025-01-01T00:00:00Z&to=2025-02-01T00:00:00Z'
  const selected = renderNavigation('/runs?' + bounds)
  act(() => selected.current.updateFilter('range', '1h'))
  const shared = renderNavigation('/runs?range=1h&' + bounds)
  for (const location of [selected, shared]) {
    expect(location.current.hasFilters).toBe(true)
    expect(location.current.search.toString()).toBe('range=1h')
    const query = new URLSearchParams(runsRequestQuery(location.current.query))
    expect(Date.parse(query.get('to') ?? '')).toBeLessThanOrEqual(Date.now())
    expect(Date.parse(query.get('from') ?? '')).toBeGreaterThan(Date.now() - 61 * 60000)
  }
})

test('a preset keeps its original bounds across pages and shared links until returning home', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T12:00:00Z'))
  const location = renderNavigation('/runs?range=1h')
  const end = '2026-12-01T12:00:00.000Z'
  now.mockReturnValue(Date.parse('2026-12-01T12:02:00Z'))
  act(() => location.current.openNextPage('second', end))
  const search = location.current.search.toString()

  now.mockReturnValue(Date.parse('2026-12-01T12:05:00Z'))
  const restored = renderNavigation('/runs?' + search)
  expect(restored.current.query).toBe(location.current.query)
  expect(new URLSearchParams(runsRequestQuery(restored.current.query)).get('from')).toBe(
    '2026-12-01T11:00:00.000Z'
  )
  expect(new URLSearchParams(runsRequestQuery(restored.current.query)).get('to')).toBe(end)
  act(() => restored.current.openNextPage('third', end))
  act(() => restored.current.openPreviousPage?.())
  expect(restored.current.search.toString()).toBe(search)
  act(() => restored.current.openPreviousPage?.())
  expect(restored.current.search.toString()).toBe('range=1h')
  expect(new URLSearchParams(runsRequestQuery(restored.current.query)).get('from')).toBe(
    '2026-12-01T11:05:00.000Z'
  )
})

test('unrelated link parameters never activate filters and survive clearing the query', () => {
  const location = renderNavigation('/runs?limit=50&utm_source=mail&cursor=last')
  expect(location.current.hasFilters).toBe(false)
  expect(new URLSearchParams(location.current.query).has('utm_source')).toBe(false)
  act(() => location.current.updateFilter('workflow', 'issue-review'))
  expect(location.current.hasFilters).toBe(true)
  act(() => location.current.openNextPage('next'))
  act(() => location.current.clearFilters())
  expect(location.current.hasFilters).toBe(false)
  expect(Object.fromEntries(location.current.search)).toEqual({ limit: '50', utm_source: 'mail' })
})

test('unsupported range presets do not claim to filter rows or displace absolute bounds', () => {
  const location = renderNavigation('/runs?range=90d')
  expect(location.current.hasFilters).toBe(false)
  expect(location.current.search.has('range')).toBe(false)
  const bounded = renderNavigation('/runs?range=90d&to=2026-01-01T00:00:00Z')
  expect(bounded.current.hasFilters).toBe(true)
  expect(new URLSearchParams(bounded.current.query).get('to')).toBe('2026-01-01T00:00:00Z')
})

test('page navigation survives session storage write failures', () => {
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError')
  })
  const location = renderNavigation()
  act(() => location.current.openNextPage('overflow'))
  expect(write).toHaveBeenCalled()
  expect(location.current.openPreviousPage).not.toBeNull()
  act(() => location.current.openPreviousPage?.())
  expect(location.current.search.has('cursor')).toBe(false)
})

test('a shared link cannot revisit itself or an earlier cursor as the next page', () => {
  const location = renderNavigation('/runs?cursor=shared-start')
  act(() => location.current.openNextPage('shared-start'))
  expect(location.current.openPreviousPage).toBeNull()
  act(() => location.current.openNextPage('shared-next'))
  act(() => location.current.openNextPage('shared-start'))
  expect(location.current.search.get('cursor')).toBe('shared-next')
  expect(location.current.openPreviousPage).not.toBeNull()
  act(() => location.current.openPreviousPage?.())
  expect(location.current.search.get('cursor')).toBe('shared-start')
  expect(location.current.openPreviousPage).toBeNull()
})

test('old searches expire before the active cursor chain when history fills up', () => {
  const location = renderNavigation()
  act(() => location.current.openNextPage('keep'))
  act(() => location.current.updateFilter('workflow', 'issue-review'))
  act(() => {
    for (let i = 0; i < 255; i++) {
      location.current.openNextPage(String(i))
    }
  })
  act(() => location.current.clearFilters())
  const restored = renderNavigation('/runs?cursor=keep')
  act(() => restored.current.openNextPage('latest'))
  const latest = renderNavigation('/runs?cursor=latest')
  act(() => latest.current.openPreviousPage?.())
  expect(latest.current.search.get('cursor')).toBe('keep')
  expect(latest.current.openPreviousPage).not.toBeNull()
  expect(
    renderNavigation('/runs?workflow=issue-review&cursor=0').current.openPreviousPage
  ).toBeNull()
})

test('first page remains reachable after the active cursor history is trimmed', () => {
  const location = renderNavigation('/runs?limit=10')
  for (let i = 1; i <= 258; i++) {
    act(() => location.current.openNextPage(String(i)))
  }
  expect(location.current.search.get('cursor')).toBe('258')
  act(() => location.current.openFirstPage?.())
  expect(location.current.search.toString()).toBe('limit=10')
  expect(location.current.openFirstPage).toBeNull()
})
