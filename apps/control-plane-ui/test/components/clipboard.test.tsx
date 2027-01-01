import { act, screen } from '@testing-library/react'
import React from 'react'
import { expect, test, vi } from 'vitest'
import { userEvent } from 'vitest/browser'

import { TrajectorySection } from '../../browser/features/trajectory/TrajectorySection.tsx'
import { CopyAction } from '../../browser/shared/CopyAction.tsx'
import { renderComponent } from './render.tsx'

const cases = [
  {
    name: 'run copy action',
    accessibleName: 'Copy run ID',
    confirmation: 'Run ID copied',
    element: <CopyAction value="Original text" name="Copy run ID" copiedName="Run ID copied" />
  },
  {
    name: 'trajectory copy action',
    accessibleName: 'Copy Content',
    confirmation: 'Content copied',
    element: <TrajectorySection kind="message" title="Content" value="Original text" force={0} />
  }
]

test.each(cases)(
  '$name reports denied copying and permits retry',
  async ({ element, accessibleName, confirmation }) => {
    const write = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockRejectedValueOnce(new DOMException('Clipboard access denied', 'NotAllowedError'))
      .mockResolvedValue()
    renderComponent(element)

    await userEvent.click(screen.getByRole('button', { name: accessibleName }))
    const status = screen.getByRole('status')
    await expect.element(status).toHaveTextContent('Copy failed. Try again.')
    const retry = screen.getByRole('button', { name: accessibleName })
    await userEvent.click(retry)
    await expect.element(status).toHaveTextContent(confirmation)
    expect(retry).toHaveAccessibleName(accessibleName)
    expect(write).toHaveBeenCalledTimes(2)
    expect(write).toHaveBeenLastCalledWith('Original text')
  }
)

test.each(cases)(
  '$name keeps confirmation until two seconds after the latest copy',
  async ({ element, accessibleName, confirmation }) => {
    vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { unmount } = renderComponent(element)
      const button = screen.getByRole('button', { name: accessibleName })
      // Native clicks avoid driving browser automation while its timers are deliberately frozen.
      await act(async () => button.click())
      expect(button).toHaveAccessibleName(accessibleName)
      expect(screen.getByRole('status')).toHaveTextContent(confirmation)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1200)
      })
      await act(async () => button.click())
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(button).toHaveAccessibleName(accessibleName)
      expect(screen.getByRole('status')).toHaveTextContent(confirmation)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(button).toHaveAccessibleName(accessibleName)
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
      unmount()
    } finally {
      vi.useRealTimers()
    }
  }
)
