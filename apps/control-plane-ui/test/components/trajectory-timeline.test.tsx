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

function renderTool(
  name: string,
  args: Record<string, unknown>,
  result?: { diff: string; diff_truncated?: boolean }
) {
  const timeline: TrajectoryEvent[] = [
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-1',
        content: '',
        tool_calls: [{ id: 'call-1', name, args }]
      }
    }
  ]
  if (result) {
    timeline.push({
      seq: 2,
      event: 'message',
      message: {
        role: 'tool',
        id: 'tool-1',
        name,
        tool_call_id: 'call-1',
        content: 'Success.',
        additional_kwargs: result
      }
    })
  }
  renderComponent(<TrajectoryTimeline events={timeline} />)
}

test('known prose keys allow markdown while data keeps its whitespace and punctuation', () => {
  const payload = 'line one\n  line two with **stars**'
  renderTool('inspect', { description: '**Important** notes', payload, patch: 'no patch marker' })

  expect(document.querySelector('.json-markdown strong')).toMatchTextContent('Important')
  expect(document.querySelector('.json-code-block')?.textContent).toBe(payload)
  expect(screen.getByText('no patch marker')).toBeVisible()
  expect(document.querySelector('[data-trajectory-patch]')).toBeNull()
})

test('an empty argument object is explicit', () => {
  renderTool('inspect', {})
  expect(screen.getByText('Recorded arguments: {}')).toBeVisible()
})

test('the todo list preserves order and defaults a missing status to pending', () => {
  renderTool('write_todos', {
    todos: [{ content: 'Open the file', status: 'completed' }, { content: 'Save the file' }]
  })
  const todos = document.querySelector('.trajectory-todos')
  expect(todos).toMatchTextContent(/completed.*Open the file.*pending.*Save the file/)
  expect(screen.getAllByText('Open the file')).toHaveLength(1)
})

test.each([
  { old_string: 'previous value' },
  { newString: 'replacement only' },
  { search_block: 'find this', replace_block: 42 },
  { todos: 'check results' }
])('incomplete tool arguments stay visible as data %j', (args) => {
  renderTool('custom', args)
  for (const [key, value] of Object.entries(args)) {
    expect(screen.getByText(key)).toBeVisible()
    expect(screen.getByText(String(value))).toBeVisible()
  }
})

test.each([
  { todos: [], value: '[]' },
  { todos: ['inspect logs'], value: 'inspect logs' },
  { todos: [{ title: 'pending job', status: 'in_progress' }], value: 'pending job' }
])('a todo list without renderable entries falls back to JSON %j', ({ todos, value }) => {
  renderTool('custom', { todos })
  expect(screen.getByText('todos')).toBeVisible()
  expect(screen.getByText(value)).toBeVisible()
})

test('an empty string is a valid side of an edit', () => {
  renderTool('edit', { old_string: '', new_string: 'first line' })
  expect(document.querySelector('.trajectory-diff-old')).toMatchTextContent('old_string')
  expect(document.querySelector('.trajectory-diff-new')).toMatchTextContent('first line')
})

test.each(['command', 'cmd', 'script'])('%s preserves terminal input in a single block', (key) => {
  const command = 'cd /tmp && python -c "print(1)"\n  echo done'
  renderTool('run', { [key]: command })

  expect(document.querySelector('[data-trajectory-command]')?.textContent).toBe(command)
  expect(screen.getAllByText(key)).toHaveLength(1)
  expect(document.querySelector('.memory-markdown')).toBeNull()
})

test.each([
  ['old_string', 'new_string'],
  ['oldString', 'newString'],
  ['search_block', 'replace_block']
])('an edit places %s and %s on their respective sides', (before, after) => {
  renderTool('edit', {
    filePath: 'src/main.js',
    [before]: 'const old = 1',
    [after]: 'const fresh = 2'
  })

  expect(screen.getByText('src/main.js')).toBeVisible()
  for (const [side, key, code] of [
    ['old', before, 'const old = 1'],
    ['new', after, 'const fresh = 2']
  ] as const) {
    const cell = document.querySelector('.trajectory-diff-' + side)
    expect(cell).toMatchTextContent(key)
    expect(cell).toMatchTextContent(code)
    expect(screen.getByText(code)).toBeVisible()
  }
})

test.each(['patchText', 'patch'])('%s shows a parsed patch once', (key) => {
  renderTool('apply_patch', {
    [key]: [
      '*** Begin Patch',
      '*** Update File: src/main.js',
      '@@',
      '-const unsafe = true',
      '+const safe = true',
      '*** End Patch'
    ].join('\n')
  })
  expect(screen.getByText('src/main.js')).toBeVisible()
  expect(document.querySelector('[data-patch-line="add"]')).toMatchTextContent('+const safe = true')
  expect(document.querySelector('[data-patch-line="remove"]')).toMatchTextContent(
    '-const unsafe = true'
  )
  expect(screen.queryByText(key)).not.toBeInTheDocument()
})

test('the reported diff replaces the proposed edit and keeps header-like hunk content', () => {
  renderTool(
    'edit',
    { oldString: 'proposed old', newString: 'proposed new' },
    {
      diff: [
        'Index: /workspace/src/sample.txt',
        '--- a/src/sample.txt',
        '+++ b/src/sample.txt',
        '@@ -1,2 +1,2 @@',
        ' keep',
        '--- old',
        '+++ new',
        '\\ No newline at end of file'
      ].join('\n')
    }
  )

  expect(screen.queryByText(/oldString|newString|proposed/)).toBeNull()
  expect(screen.queryByText(/tool truncated this diff/i)).toBeNull()
  expect(document.querySelector('.trajectory-diff-file-stats')).toMatchTextContent('+1 −1')
  expect(document.querySelector('[data-patch-line="remove"]')).toMatchTextContent('--- old')
  const added = document.querySelector('[data-patch-line="add"]')
  expect(added).toMatchTextContent('+++ new')
  expect(added).toMatchTextContent('\\ No newline at end of file')
})

test('a deleted file keeps its path, stats and lines separate from the previous file', () => {
  renderTool(
    'edit',
    {},
    {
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
  )

  const files = document.querySelectorAll<HTMLElement>('.trajectory-diff-file')
  expect(files).toHaveLength(2)
  const deleted = files[1]!
  expect(within(deleted).getByText('gone.txt')).toBeVisible()
  expect(within(deleted).getByText('Deleted')).toBeVisible()
  expect(deleted.querySelector('.trajectory-diff-file-stats')).toMatchTextContent('+0 −2')
  expect(
    Array.from(deleted.querySelectorAll('[data-patch-line="remove"]'), (line) => line.textContent)
  ).toEqual(['-line one', '-line two'])
})

test('Begin Patch delete and move keep their operation metadata', () => {
  renderTool(
    'apply_patch',
    { patchText: '*** Begin Patch' },
    {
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
  )

  const files = document.querySelectorAll<HTMLElement>('.trajectory-diff-file')
  expect(files).toHaveLength(2)
  const moved = files[0]!
  expect(within(moved).getByText('old.py → new.py')).toBeVisible()
  expect(within(moved).getByText('Moved')).toBeVisible()
  expect(moved.querySelector('.trajectory-diff-file-stats')).toMatchTextContent('+1 −1')

  const deleted = files[1]!
  expect(within(deleted).getByText('gone.py')).toBeVisible()
  expect(within(deleted).getByText('Deleted')).toBeVisible()
  expect(deleted.querySelector('.trajectory-diff-file-stats')).toBeNull()
})

test.each([
  ['incomplete', '@@ -1,4 +1,4 @@\n keep'],
  ['overlong', '@@ -1 +1 @@\n keep\n+leftover']
])('an %s hunk falls back to every raw line and keeps the truncation warning', (_, hunk) => {
  const diff = 'Index: /workspace/src/a.txt\n--- a/src/a.txt\n+++ b/src/a.txt\n' + hunk
  renderTool('edit', {}, { diff, diff_truncated: true })

  expect(document.querySelector('[data-diff-mode]')).toBeNull()
  expect(screen.getByText(/Patch structure could not be parsed/)).toBeVisible()
  expect(screen.getByText(/tool truncated this diff/i)).toBeVisible()
  expect(
    Array.from(document.querySelectorAll('[data-patch-line]'), (line) => line.textContent)
  ).toEqual(diff.split('\n'))
})

test('side-by-side pairs edits within a run and keeps unmatched rows on their own side', async () => {
  const user = userEvent.setup()
  renderTool(
    'edit',
    {},
    {
      diff: [
        'Index: /workspace/src/main.js',
        '--- a/src/main.js',
        '+++ b/src/main.js',
        '@@ -1,3 +1,3 @@',
        '-first',
        '-second',
        '+fresh',
        ' keep',
        '+last'
      ].join('\n'),
      diff_truncated: true
    }
  )
  expect(screen.getByText(/tool truncated this diff/i)).toBeVisible()
  expect(document.querySelector('[data-diff-mode="unified"]')).not.toBeNull()
  await user.click(screen.getByText('Side by side'))
  expect(document.querySelector('[data-diff-mode="side-by-side"]')).not.toBeNull()

  const rows = document.querySelectorAll('[data-diff-kind]')
  expect(
    Array.from(rows, (row) => [
      row.getAttribute('data-diff-kind'),
      row.querySelector('.old')?.textContent,
      row.querySelector('.new')?.textContent
    ])
  ).toEqual([
    ['add', 'first', 'fresh'],
    ['remove', 'second', ''],
    ['context', 'keep', 'keep'],
    ['add', '', 'last']
  ])
  expect(
    Array.from(
      document.querySelectorAll('.trajectory-diff-cell.changed'),
      (cell) => cell.textContent
    )
  ).toEqual(['first', 'fresh', 'second', 'last'])
  await user.click(screen.getByText('Unified'))
  expect(document.querySelector('[data-diff-mode="unified"]')).not.toBeNull()
  expect(screen.getByText('+last')).toBeVisible()
})

test('assistant messages show model provenance and omit overloaded names', () => {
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
