import { screen } from '@testing-library/react'
import React from 'react'
import { expect, test, vi } from 'vitest'
import { userEvent } from 'vitest/browser'

import { RunFilters } from '../../browser/features/runs/overview/RunFilters.tsx'
import { renderComponent } from './render.tsx'

test('coordination recovery options report the selected axis and value', async () => {
  const changed = vi.fn()
  renderComponent(
    <RunFilters search={new URLSearchParams()} onChange={changed} onClear={vi.fn()} />
  )
  // Open the disclosure as well, so this check does not depend on the runner viewport.
  const toggle = screen.getByRole('button', { name: 'Filters', hidden: true })
  if (getComputedStyle(toggle).display !== 'none') {
    await userEvent.click(toggle)
  }
  for (const [axis, labels] of [
    ['Preparation', ['Uncertain', 'Disconnected']],
    ['Execution', ['Uncertain', 'Disconnected', 'Skipped']],
    ['Publication', ['Uncertain', 'Disconnected']]
  ] as const) {
    for (const label of labels) {
      await userEvent.click(screen.getByRole('combobox', { name: axis }))
      await userEvent.click(screen.getByRole('option', { name: label }))
      expect(changed).toHaveBeenLastCalledWith(`${axis.toLowerCase()}_status`, label.toLowerCase())
    }
  }
})
