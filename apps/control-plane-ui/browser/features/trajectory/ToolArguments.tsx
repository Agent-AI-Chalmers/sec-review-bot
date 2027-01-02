import { Badge, Code, Group, SimpleGrid, Stack, Text } from '@mantine/core'
import React from 'react'

import { DiffView } from './DiffView.tsx'
import { JsonValueView } from './JsonValueView.tsx'
import { HighlightText, HighlightedMarkdown } from './TrajectoryText.tsx'

// Only these argument keys are prose. Everything else is data: rendering an
// arbitrary string as markdown rewrites its whitespace, which is wrong for
// commands, code and file contents. Unknown keys deliberately fall back to a
// code block, so a new tool can never be silently mangled by a guess.
const PROSE_ARGUMENT_KEYS = new Set([
  'overview',
  'summary',
  'description',
  'notes',
  'note',
  'self_check_notes',
  'residual_risks',
  'target_claim',
  'explanation',
  'rationale',
  'message',
  'feedback'
])

const PATCH_KEYS = ['patchText', 'patch'] as const

function patchKeyFor(args: Record<string, unknown>): string | undefined {
  return PATCH_KEYS.find(
    (key) => typeof args[key] === 'string' && args[key].includes('*** Begin Patch')
  )
}

function isTodo(item: unknown): item is { content: string; status?: string } {
  return (
    typeof item === 'object' &&
    item !== null &&
    'content' in item &&
    typeof item.content === 'string' &&
    (!('status' in item) || typeof item.status === 'string')
  )
}

export function ToolArguments({
  args,
  query
}: {
  args: Record<string, unknown>
  query: string
}): React.JSX.Element {
  // Different agents spell the same before/after pair differently; the tool
  // name is not a reliable discriminator, so capability (keys) decides.
  const oldKey = ['old_string', 'oldString', 'search_block'].find(
    (key) => typeof args[key] === 'string'
  )
  const newKey = ['new_string', 'newString', 'replace_block'].find(
    (key) => typeof args[key] === 'string'
  )
  const edit = oldKey && newKey ? { oldKey, newKey } : undefined
  const todos =
    Array.isArray(args.todos) && args.todos.length > 0 && args.todos.every(isTodo)
      ? args.todos
      : undefined
  const patchKey = patchKeyFor(args)
  // Shell commands are data, not prose: markdown rendering collapses them into
  // an unreadable paragraph. Show them in a terminal-style block instead.
  const commandKey = ['command', 'cmd', 'script'].find((key) => typeof args[key] === 'string')
  const ordinary = Object.entries(args).filter(
    ([key]) =>
      key !== edit?.oldKey &&
      key !== edit?.newKey &&
      !(key === 'todos' && todos) &&
      key !== patchKey &&
      key !== commandKey
  )
  return (
    <Stack gap="sm">
      {todos && (
        <Stack gap={4} className="trajectory-todos">
          {todos.map((todo, index) => {
            const color =
              todo.status === 'completed'
                ? 'green'
                : todo.status === 'in_progress'
                  ? 'blue'
                  : 'gray'
            return (
              <Group key={index} gap="xs" wrap="nowrap">
                <Badge size="xs" variant="light" color={color}>
                  <HighlightText value={todo.status ?? 'pending'} query={query} />
                </Badge>
                <Text size="sm">
                  <HighlightText value={todo.content} query={query} />
                </Text>
              </Group>
            )
          })}
        </Stack>
      )}
      {patchKey && <DiffView text={String(args[patchKey])} query={query} />}
      {commandKey && (
        <div className="trajectory-arg">
          <Text size="xs" fw={600} className="trajectory-arg-key">
            <HighlightText value={commandKey} query={query} />
          </Text>
          <pre className="json-code json-code-block" data-trajectory-command="">
            <HighlightText value={String(args[commandKey])} query={query} />
          </pre>
        </div>
      )}
      {ordinary.length > 0 && (
        <div className="trajectory-args">
          {ordinary.map(([key, value]) => (
            <div className="trajectory-arg" key={key}>
              <Text size="xs" fw={600} className="trajectory-arg-key">
                <HighlightText value={key} query={query} />
              </Text>
              {PROSE_ARGUMENT_KEYS.has(key) && typeof value === 'string' ? (
                <div className="memory-markdown json-markdown">
                  <HighlightedMarkdown query={query}>{value}</HighlightedMarkdown>
                </div>
              ) : (
                <JsonValueView value={value} query={query} />
              )}
            </div>
          ))}
        </div>
      )}
      {edit && (
        <SimpleGrid cols={{ base: 1, md: 2 }} spacing="sm" className="trajectory-diff">
          <div className="trajectory-diff-old">
            <Text size="xs" fw={700} mb={6} className="trajectory-arg-key">
              {edit.oldKey}
            </Text>
            <Code block>
              <HighlightText value={String(args[edit.oldKey])} query={query} />
            </Code>
          </div>
          <div className="trajectory-diff-new">
            <Text size="xs" fw={700} mb={6} className="trajectory-arg-key">
              {edit.newKey}
            </Text>
            <Code block>
              <HighlightText value={String(args[edit.newKey])} query={query} />
            </Code>
          </div>
        </SimpleGrid>
      )}
    </Stack>
  )
}
