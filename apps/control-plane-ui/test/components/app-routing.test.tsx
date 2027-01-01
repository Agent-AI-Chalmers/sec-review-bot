import { screen } from '@testing-library/react'
import React from 'react'
import { BrowserRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'

import { App } from '../../browser/app/App.tsx'
import { renderComponent } from './render.tsx'

vi.mock('../../browser/app/preferences.tsx', () => ({
  PreferenceControls: (): null => null
}))

vi.mock('../../browser/features/runs/overview/Runs.tsx', () => ({
  Runs: (): React.JSX.Element => <div>Runs route</div>
}))

test('the application root opens the run list', async () => {
  window.history.replaceState(null, '', '/')

  renderComponent(
    <BrowserRouter>
      <App />
    </BrowserRouter>
  )

  expect(await screen.findByText('Runs route')).toBeVisible()
  expect(window.location.pathname).toBe('/runs')
})

test.each([
  '/unknown',
  '/memory/versions/0/tree',
  '/memory/versions/latest/diff',
  '/memory/versions/9007199254740992/trajectory'
])('an invalid route preserves %s and renders a not-found page', async (path) => {
  window.history.replaceState(null, '', path)

  renderComponent(
    <BrowserRouter>
      <App />
    </BrowserRouter>
  )

  expect(await screen.findByRole('heading', { name: '404' })).toBeInTheDocument()
  expect(screen.getByText('The requested page does not exist.')).toBeVisible()
  expect(screen.getByRole('link', { name: 'Back to runs' })).toHaveAttribute('href', '/runs')
  expect(window.location.pathname).toBe(path)
})
