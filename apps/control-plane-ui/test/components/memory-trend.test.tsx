import { screen } from '@testing-library/react'
import React from 'react'
import { expect, test } from 'vitest'

import { MemoryTrend } from '../../browser/features/memory/MemoryTrend.tsx'
import { renderComponent } from './render.tsx'

test('a catalog with one month of history shows both trend values', () => {
  renderComponent(
    <MemoryTrend
      overview={{
        totals: {
          completed_extraction_count: 4,
          extracted_unit_count: 4,
          units_with_observation_count: 1,
          units_without_observation_count: 3,
          observation_count: 1,
          pending_observation_count: 1,
          consumed_observation_count: 0
        },
        workflows: [],
        trend_granularity: 'month',
        trend_points: [
          { period_start: '2026-10-01', extracted_unit_count: 4, units_with_observation_count: 1 }
        ]
      }}
    />
  )
  const series = screen
    .getByRole('img')
    .querySelectorAll<SVGGeometryElement>('.memory-overview-line')
  expect(series).toHaveLength(2)
  for (const shape of series) {
    expect(shape.getTotalLength()).toBeGreaterThan(0)
  }
  expect(series.item(0).getBBox().y).toBeLessThan(series.item(1).getBBox().y)
})
