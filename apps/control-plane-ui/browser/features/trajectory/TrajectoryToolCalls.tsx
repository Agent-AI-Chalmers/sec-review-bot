import { Badge, Button, Code, Collapse, Group, Text } from '@mantine/core'
import { IconArrowDown, IconChevronDown, IconChevronRight, IconTool } from '@tabler/icons-react'
import type React from 'react'

import { ICON_SIZE } from '../../shared/design.ts'
import { useMessages } from '../../shared/i18n.tsx'
import { DiffView } from './DiffView.tsx'
import { useSectionOpen } from './section-state.ts'
import { ToolArguments } from './ToolArguments.tsx'
import type { ToolCallView } from './trajectory-model.ts'
import type { TimelineAnchors } from './trajectory-navigation.ts'
import { HighlightText } from './TrajectoryText.tsx'

function ToolCall({
  call,
  query,
  navigate,
  result
}: {
  call: ToolCallView
  query: string
  navigate: TimelineAnchors['navigate']
  result: string | undefined
}): React.JSX.Element {
  const t = useMessages()
  return (
    <div className="trajectory-tool-call" data-result-status={call.resultStatus}>
      <Group justify="space-between" wrap="nowrap" className="trajectory-tool-call-header">
        <Group gap="xs" wrap="nowrap" className="trajectory-tool-call-identity">
          <IconTool size={ICON_SIZE.md} color="var(--trajectory-tool-color)" />
          <Text
            fw={600}
            size="sm"
            c={call.resultStatus === 'error' ? 'var(--failure-text)' : 'var(--mantine-color-text)'}
            truncate
          >
            <HighlightText value={call.name} query={query} />
          </Text>
          {call.resultStatus === 'error' && (
            <Badge color="red" size="xs" variant="light">
              error
            </Badge>
          )}
        </Group>
        {result && (
          <Button
            variant="subtle"
            size="compact-xs"
            leftSection={<IconArrowDown size={ICON_SIZE.sm} />}
            onClick={() => navigate(result)}
          >
            {t('trajectoryJumpResult')}
          </Button>
        )}
      </Group>
      <div className="trajectory-tool-call-body">
        {call.diff ? (
          // The tool reported a real diff (context included); prefer it over
          // reconstructing anything from the call arguments.
          <DiffView text={call.diff} query={query} truncated={call.diffTruncated === true} />
        ) : Object.keys(call.args).length === 0 ? (
          <Code>{t('trajectoryEmptyArguments')}</Code>
        ) : (
          <ToolArguments args={call.args} query={query} />
        )}
      </div>
    </div>
  )
}

export function TrajectoryToolCalls({
  calls,
  anchors,
  force,
  query
}: {
  calls: ToolCallView[]
  anchors: TimelineAnchors
  force: number
  query: string
}): React.JSX.Element {
  const t = useMessages()
  const { opened, toggle } = useSectionOpen('calls', true, force)
  return (
    <div className="trajectory-tool-calls">
      <Button
        variant="subtle"
        color="green"
        c="var(--mantine-color-text)"
        size="compact-sm"
        className="trajectory-tool-calls-toggle"
        aria-expanded={opened}
        leftSection={
          opened ? (
            <IconChevronDown size={ICON_SIZE.sm} />
          ) : (
            <IconChevronRight size={ICON_SIZE.sm} />
          )
        }
        onClick={toggle}
      >
        <Group gap={6} wrap="nowrap">
          <IconTool size={ICON_SIZE.sm} />
          <Text fw={600} size="sm">
            {t('trajectoryToolCalls')} · {calls.length}
          </Text>
        </Group>
      </Button>
      <Collapse expanded={opened}>
        <div className="trajectory-tool-calls-body">
          {calls.map((call) => (
            <div id={anchors.calls.get(call.anchorId)} key={call.anchorId}>
              <ToolCall
                call={call}
                query={query}
                navigate={anchors.navigate}
                result={call.resultMessageId && anchors.messages.get(call.resultMessageId)}
              />
            </div>
          ))}
        </div>
      </Collapse>
    </div>
  )
}
