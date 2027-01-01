import React from 'react'
import { expect, test } from 'vitest'
import { userEvent, page } from 'vitest/browser'

import { StateMachineDiagram } from '../../browser/features/runs/detail/StateMachineDiagram.tsx'
import { stateMachine } from '../../browser/features/runs/state-machines.generated.ts'
import { createRunFixtures } from '../../mock-api/runs/generate.ts'
import { renderComponent } from './render.tsx'

const { runs } = createRunFixtures(Date.parse('2026-11-12T12:00:00Z'))

for (const language of ['en', 'zh'] as const) {
  test(`state tooltip shows the summary rather than lifecycle details (${language})`, async () => {
    const user = userEvent.setup()
    const machine = structuredClone(stateMachine('preparation', language))
    // Distinct fixture values expose a wrong field selection without constraining contract copy.
    const detail = {
      label: language === 'en' ? 'Awaiting input' : '等待输入',
      summary: language === 'en' ? 'Short state hint.' : '简短状态提示。',
      description: language === 'en' ? 'Full lifecycle explanation.' : '完整生命周期说明。'
    }
    machine.details.pending = detail
    expect.assert(runs[0])

    renderComponent(
      <StateMachineDiagram
        machine={machine}
        run={{ ...runs[0], source_platform: 'github' }}
        events={[]}
      />,
      { language }
    )

    await user.hover(page.getByRole('img', { name: detail.label }))

    const tooltipLocator = page.getByRole('tooltip')
    await expect.element(tooltipLocator).toBeVisible()
    const tooltip = tooltipLocator.element()
    expect(tooltip).toMatchTextContent(detail.summary)
    expect(tooltip).not.toMatchTextContent(detail.description)
  })
}
