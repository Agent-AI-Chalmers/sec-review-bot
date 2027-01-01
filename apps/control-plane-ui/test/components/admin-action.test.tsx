import { onlineManager, useMutationState } from '@tanstack/react-query'
import { screen, waitFor } from '@testing-library/react'
import React from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { userEvent } from 'vitest/browser'

import { adminRunAction } from '../../browser/features/runs/api.ts'
import { AdminRunActionDialog } from '../../browser/features/runs/detail/AdminRunActionDialog.tsx'
import { ApiError } from '../../browser/shared/api-client.ts'
import { renderComponent } from './render.tsx'

vi.mock('../../browser/features/runs/api.ts', async (original) => ({
  ...(await original<typeof import('../../browser/features/runs/api.ts')>()),
  adminRunAction: vi.fn()
}))

afterEach(() => {
  onlineManager.setOnline(true)
  vi.resetAllMocks()
})

function MutationHistory(): React.JSX.Element {
  const states = useMutationState()
  return <output>{JSON.stringify(states)}</output>
}

test('a rejected admin decision stays local and is never queued for reconnect', async () => {
  const close = vi.fn()
  const refresh = Promise.withResolvers<void>()
  const done = vi.fn(() => refresh.promise)
  vi.mocked(adminRunAction)
    .mockRejectedValueOnce(new ApiError(401, 'admin_token_required'))
    .mockResolvedValueOnce(undefined)
  renderComponent(
    <>
      <MutationHistory />
      <AdminRunActionDialog
        runId="run-1"
        config={{
          action: 'resume',
          title: 'resumeTitle',
          explainer: 'resumeExplainer',
          confirmLabel: 'resumeConfirm',
          requiresReason: false
        }}
        onClose={close}
        onDone={done}
      />
    </>
  )
  const token = await screen.findByLabelText(/Admin token/)
  const submit = screen.getByRole('button', { name: 'Resume run' })
  onlineManager.setOnline(false)
  await userEvent.fill(token, 'rejected-token')
  await userEvent.click(submit)
  expect(await screen.findByRole('alert')).toHaveTextContent('That admin token was rejected.')
  const history = screen.getByRole('status', { hidden: true })
  await waitFor(() => expect(history.textContent).toContain('admin_token_required'))
  expect(history.textContent).not.toContain('rejected-token')
  expect(done).not.toHaveBeenCalled()
  onlineManager.setOnline(true)
  await userEvent.fill(token, 'new-token')
  await userEvent.click(submit)
  await waitFor(() => expect(done).toHaveBeenCalledOnce())
  expect(submit).toBeDisabled()
  expect(close).not.toHaveBeenCalled()
  expect(adminRunAction).toHaveBeenCalledTimes(2)
  expect(adminRunAction).toHaveBeenLastCalledWith('run-1', 'resume', { adminToken: 'new-token' })
  refresh.resolve()
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
})
