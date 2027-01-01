import { screen } from '@testing-library/react'
import React from 'react'
import { expect, test } from 'vitest'

import type { OperationResponseById } from '../../browser/features/runs/api-types.generated.ts'
import { RunProgress } from '../../browser/features/runs/detail/RunProgress.tsx'
import { createRunFixtures } from '../../mock-api/runs/generate.ts'
import { renderComponent } from './render.tsx'

const now = Date.parse('2026-11-12T12:00:00Z')
const { runs } = createRunFixtures(now)

test('publication attempts render from the read response even without failure details', () => {
  const run = runs.find((value) => value.publication.status === 'uncertain')!
  const response: OperationResponseById['listRunPublicationSteps'] = {
    run_id: run.run_id,
    publication_steps: [
      {
        step_key: 'issue:draft-pr',
        status: 'uncertain',
        attempt_count: 3,
        remote_object_url: null,
        failure_code: null,
        failure_message: null
      }
    ]
  }

  renderComponent(
    <RunProgress
      run={{ ...run, source_platform: 'github' }}
      steps={response.publication_steps}
      events={[]}
      now={now}
    />
  )

  expect(screen.getByText('Attempts: 3')).toBeInTheDocument()
})
