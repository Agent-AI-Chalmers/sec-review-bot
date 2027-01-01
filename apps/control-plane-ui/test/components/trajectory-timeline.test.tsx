import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import React from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { userEvent } from 'vitest/browser'

import type { TrajectoryEvent } from '../../browser/features/trajectory/trajectory-model.ts'
import { TrajectoryTimeline } from '../../browser/features/trajectory/TrajectoryTimeline.tsx'
import { readTrajectoryJsonl } from '../../shared/trajectory-events.ts'
import failedAnalysis from '../fixtures/trajectory-failed-analysis.jsonl?raw'
import { renderComponent } from './render.tsx'

afterEach(() => document.documentElement.removeAttribute('data-mantine-color-scheme'))

const events: TrajectoryEvent[] = [
  {
    seq: 1,
    event: 'message',
    message: {
      role: 'assistant',
      id: 'assistant-1',
      content: 'I will update the file.',
      tool_calls: [
        {
          id: 'replace-1',
          name: 'replace_text',
          args: { old_string: 'unsafe', new_string: 'validated' }
        }
      ]
    }
  },
  {
    seq: 2,
    event: 'message',
    message: {
      role: 'tool',
      id: 'result-1',
      name: 'replace_text',
      tool_call_id: 'replace-1',
      content: 'replacement complete',
      artifact: { changed_files: 1 }
    }
  }
]

test('a filter round trip preserves the last expand or collapse action', () => {
  renderComponent(<TrajectoryTimeline events={events} />)
  const assistant = screen.getByRole('checkbox', { name: 'Assistant' })
  const result = screen.getByRole('checkbox', { name: 'Tool result' })
  fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }))
  fireEvent.click(assistant)
  fireEvent.click(assistant)
  expect(screen.getByRole('button', { name: 'Message' })).toHaveAttribute('aria-expanded', 'false')
  expect(screen.getByRole('button', { name: /Tool calls/ })).toHaveAttribute(
    'aria-expanded',
    'false'
  )
  fireEvent.click(screen.getByRole('button', { name: 'Expand all' }))
  fireEvent.click(result)
  fireEvent.click(result)
  expect(screen.getByRole('button', { name: 'Attached data' })).toHaveAttribute(
    'aria-expanded',
    'true'
  )
})

test('argument rendering is decided by key, not by content heuristics', () => {
  const policyEvents: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-policy',
        content: '',
        tool_calls: [
          {
            id: 'report-1',
            name: 'report',
            args: {
              description: '**Important** notes',
              payload: 'line one\nline two with **stars**'
            }
          }
        ]
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={policyEvents} />)

  // A known prose key is markdown.
  const markdown = document.querySelector('.json-markdown')
  expect(markdown?.querySelector('strong')).toMatchTextContent('Important')
  // An unknown key is data: whitespace preserved, markdown not interpreted.
  const block = document.querySelector('.json-code-block')
  expect(block).toMatchTextContent('line two with **stars**')
  expect(block?.querySelector('strong')).toBeNull()
})

test('hunk content starting with --- or +++ is data, not a file header', () => {
  const trickyDiff: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-tricky',
        content: '',
        tool_calls: [
          {
            id: 'edit-tricky',
            name: 'edit',
            args: { filePath: '/workspace/src/sample.txt' }
          }
        ]
      }
    },
    {
      seq: 2,
      event: 'message',
      message: {
        role: 'tool',
        id: 'tool-tricky',
        name: 'edit',
        tool_call_id: 'edit-tricky',
        content: 'Edit applied successfully.',
        additional_kwargs: {
          diff: [
            'Index: /workspace/src/sample.txt',
            '--- a/src/sample.txt',
            '+++ b/src/sample.txt',
            '@@ -1,2 +1,2 @@',
            ' keep',
            '--- old',
            '+++ new'
          ].join('\n')
        }
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={trickyDiff} />)

  const stats = document.querySelector('.trajectory-diff-file-stats')
  expect(stats).toMatchTextContent('+1')
  expect(stats).toMatchTextContent('−1')
  expect(document.querySelector('[data-patch-line="remove"]')).toMatchTextContent('--- old')
  expect(document.querySelector('[data-patch-line="add"]')).toMatchTextContent('+++ new')
})

test('a deleted file keeps its own path and does not join the previous file', () => {
  const deleteDiff: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-delete',
        content: '',
        tool_calls: [
          {
            id: 'edit-delete',
            name: 'edit',
            args: { filePath: '/workspace/gone.txt' }
          }
        ]
      }
    },
    {
      seq: 2,
      event: 'message',
      message: {
        role: 'tool',
        id: 'tool-delete',
        name: 'edit',
        tool_call_id: 'edit-delete',
        content: 'Edit applied successfully.',
        additional_kwargs: {
          diff: [
            'Index: /workspace/keep.txt',
            '--- a/keep.txt',
            '+++ b/keep.txt',
            '@@ -1 +1 @@',
            '-old',
            '+new',
            'Index: /workspace/gone.txt',
            '--- a/gone.txt',
            '+++ /dev/null',
            '@@ -1,2 +0,0 @@',
            '-line one',
            '-line two'
          ].join('\n')
        }
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={deleteDiff} />)

  const files = document.querySelectorAll('.trajectory-diff-file')
  expect(files).toHaveLength(2)
  expect(files[1]?.querySelector('.trajectory-diff-file-path')).toMatchTextContent('gone.txt')
  expect(files[1]?.querySelectorAll('[data-patch-line="remove"]')).toHaveLength(2)
  expect(files[1]).toMatchTextContent('line two')
  expect(within(files[1] as HTMLElement).getByText('Deleted')).toBeVisible()
})

test('Begin Patch delete and move keep their operation metadata', () => {
  const opsDiff: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-ops',
        content: '',
        tool_calls: [
          {
            id: 'edit-ops',
            name: 'apply_patch',
            args: { patchText: '*** Begin Patch' }
          }
        ]
      }
    },
    {
      seq: 2,
      event: 'message',
      message: {
        role: 'tool',
        id: 'tool-ops',
        name: 'apply_patch',
        tool_call_id: 'edit-ops',
        content: 'Success.',
        additional_kwargs: {
          diff: [
            '*** Begin Patch',
            '*** Update File: /workspace/old.py',
            '*** Move to: /workspace/new.py',
            '@@',
            '-x = 1',
            '+x = 2',
            '*** Delete File: /workspace/gone.py',
            '*** End Patch'
          ].join('\n')
        }
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={opsDiff} />)

  const files = document.querySelectorAll('.trajectory-diff-file')
  expect(files).toHaveLength(2)
  const moved = files[0] as HTMLElement
  expect(moved.querySelector('.trajectory-diff-file-path')).toMatchTextContent('old.py → new.py')
  expect(within(moved).getByText('Moved')).toBeVisible()
  expect(moved.querySelector('.trajectory-diff-file-stats')).toMatchTextContent('+1 −1')

  const deleted = files[1] as HTMLElement
  expect(deleted.querySelector('.trajectory-diff-file-path')).toMatchTextContent('gone.py')
  expect(within(deleted).getByText('Deleted')).toBeVisible()
  // An operation-only file has no line stats to show.
  expect(deleted.querySelector('.trajectory-diff-file-stats')).toBeNull()
})

test('a damaged patch falls back to raw text instead of a wrong diff', () => {
  const brokenDiff: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-broken',
        content: '',
        tool_calls: [
          {
            id: 'edit-broken',
            name: 'edit',
            args: { filePath: '/workspace/src/a.txt' }
          }
        ]
      }
    },
    {
      seq: 2,
      event: 'message',
      message: {
        role: 'tool',
        id: 'tool-broken',
        name: 'edit',
        tool_call_id: 'edit-broken',
        content: 'Edit applied successfully.',
        additional_kwargs: {
          diff: [
            'Index: /workspace/src/a.txt',
            '--- a/src/a.txt',
            '+++ b/src/a.txt',
            '@@ -1,4 +1,4 @@',
            ' keep'
          ].join('\n')
        }
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={brokenDiff} />)

  // No structured diff view: the advertised counts never complete.
  expect(document.querySelector('[data-diff-mode]')).toBeNull()
  const raw = document.querySelector('[data-trajectory-patch]')
  expect(raw).not.toBeNull()
  expect(raw).toMatchTextContent('@@ -1,4 +1,4 @@')
  expect(raw).toMatchTextContent('--- a/src/a.txt')
  expect(screen.getByText(/Patch structure could not be parsed/)).toBeVisible()
})

test('a truncated diff is labelled as partial', () => {
  const truncated: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-truncated',
        content: '',
        tool_calls: [
          {
            id: 'edit-truncated',
            name: 'edit',
            args: { filePath: '/workspace/src/a.txt' }
          }
        ]
      }
    },
    {
      seq: 2,
      event: 'message',
      message: {
        role: 'tool',
        id: 'tool-truncated',
        name: 'edit',
        tool_call_id: 'edit-truncated',
        content: 'Edit applied successfully.',
        additional_kwargs: {
          diff: [
            'Index: /workspace/src/a.txt',
            '--- /workspace/src/a.txt',
            '+++ /workspace/src/a.txt',
            '@@ -1 +1 @@',
            '-old',
            '+new'
          ].join('\n'),
          diff_truncated: true
        }
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={truncated} />)

  expect(screen.getByText(/tool truncated this diff/i)).toBeVisible()
  expect(document.querySelector('[data-diff-mode="unified"]')).not.toBeNull()
})

test('content left after a hunk ends also falls back to raw text', () => {
  const earlyEnd: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-early',
        content: '',
        tool_calls: [
          {
            id: 'edit-early',
            name: 'edit',
            args: { filePath: '/workspace/src/a.txt' }
          }
        ]
      }
    },
    {
      seq: 2,
      event: 'message',
      message: {
        role: 'tool',
        id: 'tool-early',
        name: 'edit',
        tool_call_id: 'edit-early',
        content: 'Edit applied successfully.',
        additional_kwargs: {
          diff: [
            'Index: /workspace/src/a.txt',
            '--- a/src/a.txt',
            '+++ b/src/a.txt',
            '@@ -1 +1 @@',
            ' keep',
            '+leftover'
          ].join('\n')
        }
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={earlyEnd} />)

  expect(document.querySelector('[data-diff-mode]')).toBeNull()
  const raw = document.querySelector('[data-trajectory-patch]')
  expect(raw).toMatchTextContent('+leftover')
})

test('command arguments render as a terminal block, not markdown', () => {
  const commandEvents: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-command',
        content: '',
        tool_calls: [
          {
            id: 'exec-1',
            name: 'execute',
            args: {
              command: 'cd /tmp && python -c "print(1)"\necho done'
            }
          }
        ]
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={commandEvents} />)

  const block = document.querySelector('[data-trajectory-command]')
  expect(block).not.toBeNull()
  expect(block).toMatchTextContent('cd /tmp')
  expect(block).toMatchTextContent('echo done')
  // The markdown heuristic used to collapse commands into a paragraph.
  expect(document.querySelector('.memory-markdown')).toBeNull()
})

test('camelCase edit arguments fall back to a before/after pair', () => {
  const editEvents: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-edit',
        content: '',
        tool_calls: [
          {
            id: 'edit-1',
            name: 'edit',
            args: {
              filePath: '/workspace/src/main.js',
              oldString: 'const old = 1',
              newString: 'const fresh = 2'
            }
          }
        ]
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={editEvents} />)

  // Labels are the actual argument names, not generic Before/After.
  expect(screen.getByText('oldString')).toBeVisible()
  expect(screen.getByText('newString')).toBeVisible()
  expect(screen.getByText('const old = 1')).toBeVisible()
  expect(screen.getByText('const fresh = 2')).toBeVisible()
})

test('a tool-provided diff wins over the call arguments', () => {
  const diffEvents: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-diff',
        content: '',
        tool_calls: [
          {
            id: 'edit-1',
            name: 'edit',
            args: {
              filePath: '/workspace/src/main.js',
              oldString: 'const old = 1',
              newString: 'const fresh = 2'
            }
          }
        ]
      }
    },
    {
      seq: 2,
      event: 'message',
      message: {
        role: 'tool',
        id: 'tool-edit',
        name: 'edit',
        tool_call_id: 'edit-1',
        content: 'Edit applied successfully.',
        additional_kwargs: {
          diff: [
            'Index: /workspace/src/main.js',
            '--- a/src/main.js',
            '+++ b/src/main.js',
            '@@ -1 +1 @@',
            '-const old = 1',
            '+const fresh = 2'
          ].join('\n')
        }
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={diffEvents} />)

  expect(document.querySelector('[data-patch-line="add"]')).toMatchTextContent('+const fresh = 2')
  expect(document.querySelector('[data-patch-line="remove"]')).toMatchTextContent('-const old = 1')
  // The real diff replaces the argument preview entirely.
  expect(screen.queryByText('oldString')).not.toBeInTheDocument()
  expect(screen.queryByText('newString')).not.toBeInTheDocument()
})

test('a real diff can switch to side-by-side', async () => {
  const user = userEvent.setup()
  const diffEvents: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-diff',
        content: '',
        tool_calls: [
          {
            id: 'edit-1',
            name: 'edit',
            args: { filePath: '/workspace/src/main.js' }
          }
        ]
      }
    },
    {
      seq: 2,
      event: 'message',
      message: {
        role: 'tool',
        id: 'tool-edit',
        name: 'edit',
        tool_call_id: 'edit-1',
        content: 'Edit applied successfully.',
        additional_kwargs: {
          diff: [
            'Index: /workspace/src/main.js',
            '--- a/src/main.js',
            '+++ b/src/main.js',
            '@@ -1 +1 @@',
            '-const old = 1',
            '+const fresh = 2'
          ].join('\n')
        }
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={diffEvents} />)

  expect(document.querySelector('[data-diff-mode="unified"]')).not.toBeNull()
  await user.click(screen.getByText('Side by side'))
  expect(document.querySelector('[data-diff-mode="side-by-side"]')).not.toBeNull()
  expect(document.querySelector('[data-diff-kind="add"]')).toMatchTextContent('const fresh = 2')
  // Both sides of a paired row are marked as changed, not just the row kind.
  const pairedRow = document.querySelector('[data-diff-kind="add"]')
  expect(pairedRow?.querySelector('.trajectory-diff-cell.old.changed')).not.toBeNull()
  expect(pairedRow?.querySelector('.trajectory-diff-cell.new.changed')).not.toBeNull()
})

test('assistant messages show model provenance before the agent name', () => {
  const modelEvents: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-model',
        name: 'issue-analyzer',
        content: 'hello',
        response_metadata: {
          model_provider: 'deepseek',
          model_name: 'deepseek-v4-pro'
        }
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={modelEvents} />)

  expect(screen.getByText('deepseek · deepseek-v4-pro')).toBeVisible()
  // Agent names are not rendered on assistant turns: the name field is an
  // overloaded label, so the header shows provenance instead.
  expect(screen.queryByText(/issue-analyzer/)).not.toBeInTheDocument()
})

test('apply_patch arguments render as a line-oriented patch', async () => {
  const user = userEvent.setup()
  const patchEvents: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-patch',
        content: '',
        tool_calls: [
          {
            id: 'patch-1',
            name: 'apply_patch',
            args: {
              patchText: [
                '*** Begin Patch',
                '*** Update File: src/main.js',
                '@@',
                '-const unsafe = true',
                '+const safe = true',
                '*** End Patch'
              ].join('\n')
            }
          }
        ]
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={patchEvents} />)

  await user.click(screen.getByRole('button', { name: 'Expand all' }))

  expect(document.querySelector('[data-trajectory-patch]')).not.toBeNull()
  expect(document.querySelector('[data-patch-line="add"]')).toMatchTextContent('+const safe = true')
  expect(document.querySelector('[data-patch-line="remove"]')).toMatchTextContent(
    '-const unsafe = true'
  )
  // The parsed file header is shown as a path, not as a raw patch line.
  expect(screen.getByText('src/main.js')).toBeVisible()
  // The raw argument key must not also appear as a JSON field.
  expect(screen.queryByText('patchText')).not.toBeInTheDocument()
})

test('tool results show result data without repeating call arguments', async () => {
  const user = userEvent.setup()
  renderComponent(<TrajectoryTimeline events={events} />)

  await user.click(screen.getByRole('button', { name: 'Expand all' }))

  const toolResult = document.querySelector<HTMLElement>('[data-trajectory-role="tool"]')
  expect(toolResult).not.toBeNull()
  const result = within(toolResult!)

  expect(result.getByRole('button', { name: 'Back to call' })).toBeVisible()
  expect(result.getByText('replacement complete')).toBeVisible()
  const artifact = toolResult!.querySelector('[data-trajectory-section="artifact"]')
  expect(artifact?.textContent).toMatch(/changed_files.*1/)
  expect(result.queryByText('old_string')).not.toBeInTheDocument()
  expect(result.queryByText('unsafe')).not.toBeInTheDocument()
})

test('usage details expose totals and token subsets', async () => {
  const user = userEvent.setup()
  const usageEvents: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        id: 'fixture-1',
        role: 'assistant',
        content: 'Usage-bearing response.',
        usage_metadata: {
          input_tokens: 1_200,
          output_tokens: 225,
          total_tokens: 1_425,
          cache_read_input_tokens: 450,
          cache_creation_input_tokens: 24,
          reasoning_tokens: 34
        }
      }
    }
  ]
  renderComponent(<TrajectoryTimeline events={usageEvents} />)

  const usage = screen.getByRole('button', { name: /Tokens: 1,425.*Usage details/ })
  await user.click(usage)

  const details = await waitFor(() => {
    const element = document.querySelector<HTMLElement>('.trajectory-usage-details')
    expect(element).not.toBeNull()
    return element!
  })
  expect(details?.textContent).toMatch(/Input\s*1,200/)
  expect(details?.textContent).toMatch(/Cache read\s*450/)
  expect(details?.textContent).toMatch(/Cache write\s*24/)
  expect(details?.textContent).toMatch(/Output\s*225/)
  expect(details?.textContent).toMatch(/Reasoning\s*34/)
  expect(details?.textContent).toMatch(/Total\s*1,425/)
})

test('optional trajectory controls are absent without their source data', () => {
  const sparseEvents: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: { id: 'fixture-2', role: 'tool', content: 'Unlinked result' }
    }
  ]
  renderComponent(<TrajectoryTimeline events={sparseEvents} />)

  const result = document.querySelector<HTMLElement>('[data-trajectory-role="tool"]')
  expect(result).not.toBeNull()
  expect(result!.querySelector('[data-trajectory-action="back-to-call"]')).not.toBeInTheDocument()
  expect(result!.querySelector('[data-trajectory-section="artifact"]')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Usage details/ })).not.toBeInTheDocument()
})

test('tool navigation stays in the visible timeline when a hidden Viewer has the same IDs', () => {
  const { container } = renderComponent(
    <>
      <div hidden>
        <TrajectoryTimeline events={events} />
      </div>
      <div data-testid="current">
        <TrajectoryTimeline events={events} />
      </div>
    </>
  )
  const current = screen.getByTestId('current')
  const call = current.querySelector('.trajectory-tool-calls-body > div')!
  const result = current.querySelector('[data-trajectory-role="tool"]')!
  const back = vi.spyOn(call, 'scrollIntoView')
  const forward = vi.spyOn(result, 'scrollIntoView')
  fireEvent.click(within(current).getByRole('button', { name: 'Jump to result' }))
  fireEvent.click(within(current).getByRole('button', { name: 'Back to call' }))
  expect(forward).toHaveBeenCalledOnce()
  expect(back).toHaveBeenCalledOnce()
  const ids = Array.from(container.querySelectorAll('.trajectory-timeline [id]'), (el) => el.id)
  expect(new Set(ids).size).toBe(ids.length)
})

test('back to call reaches the parent message when its tool list is collapsed', async () => {
  const { container } = renderComponent(<TrajectoryTimeline events={events} />)
  const request = container.querySelector('[data-trajectory-role="assistant"]')!
  const scroll = vi.spyOn(request, 'scrollIntoView')
  const call = request.querySelector('.trajectory-tool-calls-body > div')!
  fireEvent.click(screen.getByRole('button', { name: /Tool calls/ }))
  await waitFor(() => expect(call.getClientRects()).toHaveLength(0))
  fireEvent.click(screen.getByRole('button', { name: 'Back to call' }))
  expect(scroll).toHaveBeenCalledOnce()
})

test('tool navigation only offers targets included by the current filters', () => {
  renderComponent(<TrajectoryTimeline events={events} />)
  const results = screen.getByRole('checkbox', { name: 'Tool result' })
  fireEvent.click(results)
  expect(screen.queryByRole('button', { name: 'Jump to result' })).toBeNull()
  fireEvent.click(results)
  const search = screen.getByPlaceholderText('Search messages, tools, and arguments')
  fireEvent.change(search, { target: { value: 'replacement complete' } })
  expect(screen.queryByRole('button', { name: 'Back to call' })).toBeNull()
  fireEvent.change(search, { target: { value: '' } })
  expect(screen.getByRole('button', { name: 'Back to call' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Jump to result' })).toBeVisible()
})

test('reverse navigation follows the resolved branch and hides unresolved links', async () => {
  const parallel: TrajectoryEvent[] = ['left', 'right'].flatMap((branch, index) => [
    {
      seq: index * 2 + 1,
      event: 'message',
      agent: branch,
      message: {
        id: `${branch}-request`,
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'same', name: 'inspect', args: {} }]
      }
    },
    {
      seq: index * 2 + 2,
      event: 'message',
      agent: branch,
      message: {
        id: `${branch}-result`,
        role: 'tool',
        content: 'Done',
        tool_call_id: 'same'
      }
    }
  ])
  parallel.push({
    seq: 5,
    event: 'message',
    message: {
      id: 'unresolved',
      role: 'tool',
      content: 'Unresolved outcome',
      tool_call_id: 'missing'
    }
  })
  const { container } = renderComponent(<TrajectoryTimeline events={parallel} />)
  const left = container.querySelector(
    '[data-trajectory-agent="left"] .trajectory-tool-calls-body > div'
  )!
  const right = container.querySelector(
    '[data-trajectory-agent="right"] .trajectory-tool-calls-body > div'
  )!
  expect(left.id).not.toBe(right.id)
  const leftScroll = vi.fn()
  const rightScroll = vi.fn()
  Object.defineProperty(left, 'scrollIntoView', { value: leftScroll })
  Object.defineProperty(right, 'scrollIntoView', { value: rightScroll })
  const result = container.querySelector<HTMLElement>(
    '[data-trajectory-agent="right"][data-trajectory-role="tool"]'
  )!
  await userEvent.setup().click(within(result).getByRole('button', { name: /back to call/i }))
  expect(rightScroll).toHaveBeenCalledOnce()
  expect(leftScroll).not.toHaveBeenCalled()
  expect(
    within(
      screen.getByText('Unresolved outcome').closest<HTMLElement>('.trajectory-message')!
    ).queryByRole('button', {
      name: /back to call/i
    })
  ).not.toBeInTheDocument()
})

test('failed analysis displays tool errors and prompt references without raw function JSON', async () => {
  const failed = readTrajectoryJsonl(failedAnalysis)
  const { container } = renderComponent(<TrajectoryTimeline events={failed} />)
  expect(container.textContent).not.toContain('"type": "function_call"')
  expect(screen.queryByText(/^#\d+$/)).not.toBeInTheDocument()
  expect(
    screen.getAllByRole('button', {
      name: 'Unchanged system instructions — view earlier message'
    })
  ).toHaveLength(4)
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Expand all' }))
  expect(screen.getAllByText('Recorded arguments: {}')).toHaveLength(5)
  expect(screen.getAllByText('error').length).toBeGreaterThanOrEqual(5)
  expect(screen.getByText('/workspace/project/src')).toBeInTheDocument()
})

test.each(['light', 'dark'] as const)(
  'failed tool calls and results share error styling in %s mode',
  async (theme) => {
    const { container } = renderComponent(
      <TrajectoryTimeline events={readTrajectoryJsonl(failedAnalysis)} />
    )
    document.documentElement.setAttribute('data-mantine-color-scheme', theme)
    await userEvent.click(screen.getByRole('button', { name: 'Expand all' }))
    const calls = container.querySelectorAll<HTMLElement>(
      '.trajectory-tool-call[data-result-status="error"]'
    )
    expect(calls).toHaveLength(5)
    const badge = calls[0]?.querySelector<HTMLElement>('.mantine-Badge-root')
    expect.assert(badge)
    const badgeStyle = (element: Element) => ({
      background: getComputedStyle(element).backgroundColor,
      foreground: getComputedStyle(element).color,
      variant: element.getAttribute('data-variant')
    })
    const isRed = (color: string) => {
      const [red, green, blue] = (color.match(/[\d.]+/g) ?? []).map(Number)
      expect.assert(red !== undefined && green !== undefined && blue !== undefined)
      return red > green && red > blue
    }
    await waitFor(() => {
      const expected = badgeStyle(badge)
      expect(expected.variant).toBe('light')
      expect(isRed(expected.background)).toBe(true)
      const results = [
        ...container.querySelectorAll('[data-trajectory-role="tool"] .mantine-Badge-root')
      ].filter((element) => /^error$/i.test(element.textContent ?? ''))
      expect(results).toHaveLength(5)
      for (const result of results) {
        expect(badgeStyle(result)).toEqual(expected)
      }
      for (const call of calls) {
        expect(isRed(getComputedStyle(call).borderLeftColor)).toBe(true)
        const identity = call.querySelector('.trajectory-tool-call-identity')!
        expect(isRed(getComputedStyle(identity.querySelector('.mantine-Text-root')!).color)).toBe(
          true
        )
        expect(isRed(getComputedStyle(identity.querySelector('svg')!).stroke)).toBe(true)
      }
    })
  }
)

test.each(['en', 'zh'] as const)(
  'partial trajectory usage counts only recorded calls in %s',
  (language) => {
    const first = {
      input_tokens: 3,
      output_tokens: 2,
      total_tokens: 5,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: null,
      reasoning_tokens: null
    }
    const records: TrajectoryEvent[] = [
      { seq: 1, event: 'model_calls_start' },
      { seq: 2, event: 'model_call_start', call_id: 'a' },
      {
        seq: 3,
        event: 'message',
        call_id: 'a',
        message: { id: 'first', role: 'assistant', content: '', usage_metadata: first }
      },
      { seq: 4, event: 'model_call_end', call_id: 'a', message_id: 'first' },
      { seq: 5, event: 'model_call_start', call_id: 'b' },
      {
        seq: 6,
        event: 'message',
        call_id: 'b',
        message: {
          id: 'second',
          role: 'assistant',
          content: '',
          usage_metadata: { ...first, input_tokens: 6, output_tokens: null, total_tokens: null }
        }
      }
    ]
    const { rerender } = renderComponent(<TrajectoryTimeline events={records} />, { language })
    const bound = language === 'en' ? 'Tokens: at least 11' : 'Token 数：至少 11'
    const complete =
      language === 'en' ? 'Calls with both input and output: 1/2' : '报齐输入和输出的调用数：1/2'
    expect(screen.getByText(`${bound} · ${complete}`)).toBeVisible()

    const messages = records
      .filter((event) => event.event === 'message')
      .map(({ seq, event, message }) => ({ seq, event, message }))
    rerender(<TrajectoryTimeline events={messages} />)
    expect(screen.getByText(bound)).toBeVisible()
    expect(screen.queryByText(complete, { exact: false })).toBeNull()
  }
)

test('a lower bound survives missing fields without rounding up or creating empty details', () => {
  const response = (input_tokens: number | null): TrajectoryEvent[] => [
    { seq: 1, event: 'model_calls_start' },
    { seq: 2, event: 'model_call_start', call_id: 'a' },
    {
      seq: 3,
      event: 'message',
      call_id: 'a',
      message: {
        id: 'first',
        role: 'assistant',
        content: '',
        usage_metadata: {
          input_tokens,
          output_tokens: null,
          total_tokens: null,
          cache_read_input_tokens: null,
          cache_creation_input_tokens: null,
          reasoning_tokens: null
        }
      }
    },
    { seq: 4, event: 'model_call_start', call_id: 'b' }
  ]
  const { rerender } = renderComponent(<TrajectoryTimeline events={response(10_999)} />)
  expect(
    screen.getByText('Tokens: at least 10,999 · Calls with both input and output: 0/2')
  ).toBeVisible()
  expect(screen.getAllByRole('button', { name: 'Usage details' })).toHaveLength(1)
  rerender(<TrajectoryTimeline events={response(1).slice(0, -1)} />)
  expect(
    screen.getByText('Tokens: at least 1 · Calls with both input and output: 0/1')
  ).toBeVisible()
  rerender(<TrajectoryTimeline events={response(0)} />)
  expect(screen.getByText(/Tokens: at least 0/)).toBeVisible()
  rerender(<TrajectoryTimeline events={response(null)} />)
  expect(screen.getByText('Tokens: unknown · Calls with both input and output: 0/2')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Usage details' })).toBeNull()
})
