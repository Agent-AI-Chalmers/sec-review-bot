import { readFileSync } from 'node:fs'

import { expect, test } from 'vitest'

import { buildTrajectoryDocument } from '../../browser/features/trajectory/trajectory-model.js'
import { readTrajectoryJsonl } from '../../shared/trajectory-events.js'

test('trajectory normalization separates content, reasoning, usage, and tool linkage', () => {
  const document = buildTrajectoryDocument([
    {
      seq: 1,
      event: 'message',
      message: {
        role: 'assistant',
        id: 'assistant-1',
        name: 'issue-single-agent',
        content: [
          { type: 'text', text: 'Inspecting the boundary.' },
          { type: 'thinking', thinking: 'Need repository evidence.' },
          {
            type: 'tool_use',
            name: 'read_file',
            input: { path: '/workspace/a' }
          }
        ],
        tool_calls: [
          {
            id: 'call-1',
            name: 'read_file',
            args: { path: '/workspace/a' }
          }
        ],
        response_metadata: {
          model_provider: 'deepseek',
          model_name: 'deepseek-v4-pro'
        },
        usage_metadata: {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          cache_read_input_tokens: 7,
          cache_creation_input_tokens: 2,
          reasoning_tokens: 1
        }
      }
    },
    {
      seq: 2,
      event: 'message',
      message: {
        role: 'tool',
        id: 'tool-1',
        name: 'read_file',
        tool_call_id: 'call-1',
        content: 'file contents',
        additional_kwargs: {
          diff: 'Index: diff-only/path.ts\n--- a\n+++ b\n@@ -1 +1 @@\n-a\n+b\n',
          diff_truncated: true
        },
        artifact: { source: 'workspace', truncated: false }
      }
    }
  ])

  expect(document.messages[0]?.content).toBe('Inspecting the boundary.')
  expect(document.messages[0]?.modelProvider).toBe('deepseek')
  expect(document.messages[0]?.modelName).toBe('deepseek-v4-pro')
  expect(document.messages[0]?.searchable ?? '').toMatch(/deepseek-v4-pro/)
  // Assistant names are hidden in the header, so they must not be searchable.
  expect(document.messages[0]?.searchable ?? '').not.toMatch(/issue-single-agent/)
  // Tool names stay searchable because the header still shows them.
  expect(document.messages[1]?.searchable ?? '').toMatch(/read_file/)
  expect(document.messages[0]?.reasoning).toBe('Need repository evidence.')
  expect(document.messages[0]?.toolCalls[0]?.resultMessageId).toBe('tool-1')
  expect(document.messages[1]?.toolCallId).toBe('call-1')
  expect(document.messages[0]?.toolCalls[0]?.diff ?? '').toMatch(/^Index: diff-only/)
  // The diff is rendered with the call, so its text must be searchable there.
  expect(document.messages[0]?.searchable ?? '').toMatch(/diff-only\/path\.ts/)
  expect(document.messages[0]?.toolCalls[0]?.diffTruncated).toBe(true)
  expect(document.messages[1]?.artifact).toStrictEqual({
    source: 'workspace',
    truncated: false
  })
  expect(document.totalUsage.total_tokens).toBe(15)
  expect(document.totalUsage.input_tokens).toBe(10)
  expect(document.totalUsage.output_tokens).toBe(5)
  expect(document.totalUsage.cache_read_input_tokens).toBe(7)
  expect(document.totalUsage.cache_creation_input_tokens).toBe(2)
  expect(document.totalUsage.reasoning_tokens).toBe(1)
})

test('explicit zero cache counters remain known zero', () => {
  const document = buildTrajectoryDocument([
    {
      seq: 1,
      event: 'message',
      message: {
        id: 'fixture-1',
        role: 'assistant',
        content: 'No cache activity.',
        usage_metadata: {
          input_tokens: 10,
          output_tokens: 2,
          total_tokens: 12,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          reasoning_tokens: null
        }
      }
    }
  ])

  expect(document.messages[0]?.usage?.cache_read_input_tokens).toBe(0)
  expect(document.messages[0]?.usage?.cache_creation_input_tokens).toBe(0)
  expect(document.totalUsage.cache_read_input_tokens).toBe(0)
  expect(document.totalUsage.cache_creation_input_tokens).toBe(0)
})

test('message-array tool results are not guessed when the ordered run is incomplete', () => {
  const document = buildTrajectoryDocument([
    {
      seq: 1,
      event: 'message',
      message: {
        id: 'fixture-4',
        role: 'assistant',
        tool_calls: [
          { id: 'call-1', name: 'read_file', args: { path: 'a' } },
          { id: 'call-2', name: 'read_file', args: { path: 'b' } }
        ]
      }
    },
    {
      seq: 2,
      event: 'message',
      message: { role: 'tool', id: 'result-1', content: 'unknown result' }
    }
  ])

  expect(document.messages[0]?.toolCalls[0]?.resultMessageId).toBe(undefined)
  expect(document.messages[1]?.toolCallId).toBe(undefined)
})

test('missing call IDs do not attach results to a synthetic position', () => {
  const document = buildTrajectoryDocument([
    {
      seq: 1,
      event: 'message',
      message: {
        id: 'request',
        role: 'assistant',
        content: '',
        tool_calls: [{ name: 'inspect', args: {} }]
      }
    },
    {
      seq: 2,
      event: 'message',
      message: { id: 'other', role: 'tool', tool_call_id: 'tool-call-1', content: 'Done' }
    }
  ])
  const [request, response] = document.messages
  expect.assert(request?.toolCalls[0] && response)
  expect(request.toolCalls[0].resultMessageId).toBeUndefined()
  expect(response.requestAnchorId).toBeUndefined()
})

test('tool use blocks remain readable and searchable unless the call is rendered separately', () => {
  const messages = buildTrajectoryDocument([
    {
      seq: 1,
      event: 'message',
      message: {
        id: 'request',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'match', name: 'read', input: { path: 'first' } },
          { type: 'tool_use', id: 'different', name: 'read', input: { path: 'second' } },
          { type: 'tool_use', name: 'read', input: { path: 'third' } }
        ],
        tool_calls: [{ id: 'match', name: 'read', args: { path: 'first' } }]
      }
    }
  ]).messages
  expect.assert(messages[0])
  expect(messages[0].content).not.toContain('first')
  expect(messages[0].content).toContain('second')
  expect(messages[0].searchable).toContain('third')
})

test('Responses function calls render once, while unmatched blocks remain inspectable', () => {
  const document = buildTrajectoryDocument([
    {
      seq: 1,
      event: 'message',
      message: {
        id: 'response',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Inspecting.' },
          {
            type: 'function_call',
            call_id: 'ls-1',
            name: 'ls',
            arguments: '{"path":"/workspace"}'
          },
          {
            type: 'function_call',
            call_id: 'unmatched',
            name: 'inspect',
            arguments: '{}'
          }
        ],
        tool_calls: [{ id: 'ls-1', name: 'ls', args: { path: '/workspace' } }]
      }
    }
  ])
  expect.assert(document.messages[0]?.toolCalls[0])
  expect(document.messages[0].content).not.toMatch(/ls-1/)
  expect(document.messages[0].content).toMatch(/unmatched/)
  expect(document.messages[0].toolCalls[0].args).toStrictEqual({
    path: '/workspace'
  })
})

test('failed analysis fixture preserves empty arguments, errors and repeated prompt provenance', () => {
  const events = readTrajectoryJsonl(
    readFileSync(new URL('../fixtures/trajectory-failed-analysis.jsonl', import.meta.url), 'utf8')
  )
  const document = buildTrajectoryDocument(events)
  const systems = document.messages.filter((message) => message.role === 'system')
  expect(systems).toHaveLength(5)
  const firstSystem = systems[0]!
  expect(firstSystem.repeatedSystemId).toBe(undefined)
  expect.assert(systems.slice(1).every((message) => message.repeatedSystemId === firstSystem.id))
  const response = document.messages.find((message) => message.seq === 10)!
  expect(response.content).toBe('')
  expect(response.toolCalls).toHaveLength(5)
  for (const call of response.toolCalls) {
    expect(call.args).toStrictEqual({})
    expect(call.resultStatus).toBe('error')
    expect.assert(call.resultMessageId)
  }
  const final = document.messages.find((message) => message.seq === 29)!
  expect.assert(final.toolCalls[0])
  expect(final.toolCalls[0].args).toStrictEqual({
    path: '/workspace/project/src'
  })
  expect(final.toolCalls[0].resultMessageId).toBe(undefined)
})

test('system prompt references never cross branches or skip changed instructions', () => {
  const document = buildTrajectoryDocument([
    {
      seq: 1,
      event: 'message',
      agent: 'agent',
      parent_ids: ['root', 'left', 'model1'],
      message: { id: 'a', role: 'system', content: 'A' }
    },
    {
      seq: 2,
      event: 'message',
      agent: 'agent',
      parent_ids: ['root', 'right', 'model2'],
      message: { id: 'b', role: 'system', content: 'A' }
    },
    {
      seq: 3,
      event: 'message',
      agent: 'agent',
      parent_ids: ['root', 'left', 'model3'],
      message: { id: 'c', role: 'system', content: 'B' }
    },
    {
      seq: 4,
      event: 'message',
      agent: 'agent',
      parent_ids: ['root', 'left', 'model4'],
      message: { id: 'd', role: 'system', content: 'A' }
    },
    {
      seq: 5,
      event: 'message',
      message: { id: 'unknown', role: 'system', content: 'A' }
    }
  ])
  expect.assert(document.messages.every((message) => message.repeatedSystemId === undefined))
})
