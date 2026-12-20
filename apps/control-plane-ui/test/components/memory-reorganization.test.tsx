import { fireEvent, screen } from '@testing-library/react'
import React from 'react'
import { expect, test, vi } from 'vitest'
import { userEvent } from 'vitest/browser'

import type { MemoryTreeVersion } from '../../browser/features/memory/api-types.generated.js'
import { MemoryVersionHistory } from '../../browser/features/memory/MemoryVersionHistory.js'
import { renderComponent } from './render.js'

const trajectoryReference = {
  uri: 's3://test/trajectory',
  digest: `sha256:${'b'.repeat(64)}`,
  media_type: 'application/zstd',
  size_bytes: 21
}

const version: MemoryTreeVersion = {
  version: 2,
  predecessor_version: 1,
  created_at: '2026-11-09T00:00:00Z',
  memory_tree_reference: {
    uri: 's3://test/tree',
    digest: `sha256:${'a'.repeat(64)}`,
    media_type: 'application/tar+zstd',
    size_bytes: 42
  },
  source: {
    kind: 'reorganization',
    operation_id: 'reorganization-2',
    trajectory_reference: trajectoryReference,
    maintenance_report: {
      summary: 'Merged duplicate path topics.',
      observation_decisions: []
    }
  }
}

const learningVersion: MemoryTreeVersion = {
  ...version,
  version: 3,
  predecessor_version: 2,
  source: {
    kind: 'learning',
    operation_id: 'learning-3',
    observation_ids: ['extraction-1', 'extraction-2'],
    trajectory_reference: trajectoryReference,
    maintenance_report: {
      summary: 'Added one lesson and skipped a duplicate.',
      observation_decisions: [
        {
          observation_id: 'extraction-1',
          action: 'added',
          topics: ['/memory/topics/path.md'],
          reason: 'New reusable containment check.'
        },
        {
          observation_id: 'extraction-2',
          action: 'skipped',
          topics: [],
          reason: 'Already covered by the path topic.'
        }
      ]
    }
  }
}

function historyProps(
  versions: MemoryTreeVersion[]
): Pick<
  React.ComponentProps<typeof MemoryVersionHistory>,
  | 'graphVersions'
  | 'graphLoading'
  | 'graphError'
  | 'listVersions'
  | 'listLoading'
  | 'listError'
  | 'pagination'
> {
  return {
    graphVersions: versions,
    graphLoading: false,
    graphError: '',
    listVersions: versions,
    listLoading: false,
    listError: '',
    pagination: {
      pageSize: 20,
      page: 1,
      total: 1,
      onPageSizeChange: vi.fn(),
      onPreviousPage: vi.fn(),
      onNextPage: vi.fn()
    }
  }
}

test.each(['list', 'graph'])(
  'reorganization has its own label and opens its trajectory in %s view',
  async (view) => {
    const onViewTrajectory = vi.fn()
    renderComponent(
      <MemoryVersionHistory
        {...historyProps([version])}
        activeVersion={2}
        view={view}
        highlightedVersion={undefined}
        onViewChange={vi.fn()}
        onViewFiles={vi.fn()}
        onViewTrajectory={onViewTrajectory}
        onRevealObservation={vi.fn()}
        onCompare={vi.fn()}
        onSetCurrent={vi.fn()}
        onHighlightEnd={vi.fn()}
      />
    )
    expect(screen.getAllByText(/Reorganization/).length).toBeGreaterThan(0)
    expect(screen.queryByText('Operator edit')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Trajectory' }))
    expect(onViewTrajectory).toHaveBeenCalledWith(2)
  }
)

function renderHistory(
  versions: MemoryTreeVersion[],
  view: string = 'list',
  onRevealObservation = vi.fn()
): void {
  renderComponent(
    <MemoryVersionHistory
      {...historyProps(versions)}
      activeVersion={versions[0]?.version}
      view={view}
      highlightedVersion={undefined}
      onViewChange={vi.fn()}
      onViewFiles={vi.fn()}
      onViewTrajectory={vi.fn()}
      onRevealObservation={onRevealObservation}
      onCompare={vi.fn()}
      onSetCurrent={vi.fn()}
      onHighlightEnd={vi.fn()}
    />
  )
}

test.each(['list', 'graph'])(
  'the maintenance report shows the summary and each observation decision in %s view',
  async (view) => {
    renderHistory([learningVersion], view)
    await userEvent.click(screen.getByRole('button', { name: 'Decisions' }))
    expect(await screen.findByText('Added one lesson and skipped a duplicate.')).toBeInTheDocument()
    expect(screen.queryByText('extraction-1')).not.toBeInTheDocument()
    expect(screen.getByText('Added')).toBeInTheDocument()
    expect(screen.getByText('/memory/topics/path.md')).toBeInTheDocument()
    expect(screen.getByText('Skipped')).toBeInTheDocument()
    expect(screen.getByText('Already covered by the path topic.')).toBeInTheDocument()
  }
)

test('a reorganization report states that no observations were consumed', async () => {
  renderHistory([version])
  await userEvent.click(screen.getByRole('button', { name: 'Decisions' }))
  expect(await screen.findByText('Merged duplicate path topics.')).toBeInTheDocument()
  expect(screen.getByText('No observations were consumed.')).toBeInTheDocument()
})

test.each(['list', 'graph'])(
  'a report decision reveals its observation with the version in %s view',
  async (view) => {
    const onRevealObservation = vi.fn()
    renderHistory([learningVersion], view, onRevealObservation)
    await userEvent.click(screen.getByRole('button', { name: 'Decisions' }))
    const links = await screen.findAllByRole('button', {
      name: 'View observation'
    })
    expect.assert(links[1])
    await userEvent.click(links[1])
    expect(onRevealObservation).toHaveBeenCalledWith(3, 'extraction-2')
  }
)

test('the graph toolbar exposes its range and keeps latest navigation in place', () => {
  renderComponent(
    <MemoryVersionHistory
      {...historyProps([version])}
      activeVersion={2}
      view="graph"
      highlightedVersion={undefined}
      onViewChange={vi.fn()}
      onViewFiles={vi.fn()}
      onViewTrajectory={vi.fn()}
      onRevealObservation={vi.fn()}
      onCompare={vi.fn()}
      onSetCurrent={vi.fn()}
      onHighlightEnd={vi.fn()}
    />
  )
  expect(screen.getByText('Versions 2–2')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Back to latest' })).toBeDisabled()
})

test.each(['pointercancel', 'lostpointercapture'])(
  '%s stops panning the version graph',
  (event) => {
    renderHistory(
      Array.from({ length: 12 }, (_, i) => ({
        ...version,
        version: 12 - i,
        predecessor_version: 11 - i || null
      })),
      'graph'
    )
    const viewport = screen.getByRole('region', { name: 'Graph' })
    vi.spyOn(viewport, 'setPointerCapture').mockImplementation(() => {})
    const pointer = { pointerType: 'mouse', pointerId: 1 }
    fireEvent.pointerDown(viewport, { ...pointer, clientY: 300 })
    fireEvent.pointerMove(viewport, { ...pointer, clientY: 240 })
    expect(viewport.scrollTop).toBe(60)
    fireEvent(viewport, new PointerEvent(event, { bubbles: true, ...pointer }))
    fireEvent.pointerMove(viewport, { ...pointer, clientY: 200 })
    expect(viewport.scrollTop).toBe(60)
  }
)
