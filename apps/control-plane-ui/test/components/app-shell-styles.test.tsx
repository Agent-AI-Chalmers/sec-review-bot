import { AppShell } from '@mantine/core'
import { screen } from '@testing-library/react'
import React from 'react'
import { expect, test } from 'vitest'

import { renderComponent } from './render.tsx'

test('application shell sizing and border override vendor defaults', () => {
  renderComponent(
    <AppShell header={{ height: 58 }}>
      <AppShell.Header>Header</AppShell.Header>
      <AppShell.Main>Main</AppShell.Main>
      <span style={{ color: 'var(--border)' }}>Border color</span>
    </AppShell>
  )
  expect(getComputedStyle(screen.getByRole('main')).minHeight).toBe(`${innerHeight - 58}px`)
  expect(getComputedStyle(screen.getByRole('banner')).borderBottomColor).toBe(
    getComputedStyle(screen.getByText('Border color')).color
  )
})
