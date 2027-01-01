import { Button, Checkbox, Group, Paper, Stack, Text, TextInput } from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { IconSearch } from '@tabler/icons-react'
import React from 'react'

import { BREAKPOINTS, ICON_SIZE } from '../../shared/design.ts'
import { formatPartialTokenUsage } from '../../shared/format.ts'
import { useLanguage, useMessages } from '../../shared/i18n.tsx'
import { TokenUsagePopover } from './TokenUsagePopover.tsx'
import {
  buildTrajectoryDocument,
  type TrajectoryEvent,
  type TrajectoryRole
} from './trajectory-model.ts'
import { messageKey, timelineAnchors } from './trajectory-navigation.ts'
import { rolePresentation, TRAJECTORY_ROLES } from './trajectory-roles.tsx'
import { TrajectoryMessage } from './TrajectoryMessage.tsx'
import { TrajectoryMinimap, type MinimapPlacement } from './TrajectoryMinimap.tsx'
import { useTimelineWindow } from './useTimelineWindow.ts'

export function TrajectoryTimeline({
  events,
  minimapPlacement = 'viewport'
}: {
  events: TrajectoryEvent[]
  minimapPlacement?: MinimapPlacement
}): React.JSX.Element {
  const t = useMessages()
  const { language } = useLanguage()
  const timelineId = React.useId()
  const narrowTrajectory = useMediaQuery(`(max-width: ${BREAKPOINTS.rail}px)`, false, {
    getInitialValueInEffect: false
  })
  const document = React.useMemo(() => buildTrajectoryDocument(events), [events])
  const [query, setQuery] = React.useState('')
  const [roles, setRoles] = React.useState<TrajectoryRole[]>(TRAJECTORY_ROLES)
  const [{ force, choices }, setSections] = React.useState(() => ({
    force: 0,
    choices: new Map<string, boolean>()
  }))
  const setAll = (expanded: boolean): void => {
    // Replace manual choices for mounted and offscreen rows together.
    const next = Math.abs(force) + 1
    setSections({ force: expanded ? next : -next, choices: new Map() })
  }
  const timelineRef = React.useRef<HTMLDivElement>(null)
  const filtered = React.useMemo(
    () =>
      document.messages.filter(
        (message) =>
          roles.includes(message.role) && message.searchable.includes(query.trim().toLowerCase())
      ),
    [document.messages, query, roles]
  )
  const list = useTimelineWindow(timelineRef, filtered, minimapPlacement === 'container', force)
  const anchors = React.useMemo(
    () =>
      timelineAnchors(
        timelineId,
        filtered,
        list
          ? (index, onCallReady) => {
              list.scrollToIndex(index, {
                align: 'center',
                onSettled(reached) {
                  if (reached) {
                    onCallReady?.()
                  }
                }
              })
            }
          : undefined
      ),
    [timelineId, filtered, list]
  )
  const renderMessage = (message: (typeof filtered)[number]) => (
    <TrajectoryMessage
      key={messageKey(message)}
      choices={choices}
      message={message}
      anchors={anchors}
      force={force}
      query={query.trim()}
    />
  )
  const toggleRole = (role: TrajectoryRole): void =>
    setRoles((current) =>
      current.includes(role) ? current.filter((item) => item !== role) : [...current, role]
    )
  return (
    <Stack gap="md">
      <Paper withBorder p="sm" className="trajectory-toolbar">
        <Group justify="space-between" align="start" wrap="wrap">
          <Stack gap="xs">
            <Group gap="xs" wrap="wrap">
              {TRAJECTORY_ROLES.map((role) => {
                const presentation = rolePresentation(role)
                return (
                  <Checkbox
                    key={role}
                    checked={roles.includes(role)}
                    label={t(presentation.key)}
                    onChange={() => toggleRole(role)}
                  />
                )
              })}
            </Group>
            <Group gap={4} wrap="wrap">
              <Text size="xs" c="var(--muted)">
                {t('trajectoryShowing', {
                  shown: String(filtered.length),
                  total: String(document.messages.length)
                })}
              </Text>
              {document.totalUsage.total_tokens === null &&
                (document.partialTokens !== null || document.recordedCalls !== null) && (
                  <Text size="xs" c="var(--muted)" className="usage-summary">
                    {formatPartialTokenUsage(
                      document.partialTokens,
                      document.recordedCalls,
                      language,
                      t
                    )}
                  </Text>
                )}
              {Object.values(document.totalUsage).some((value) => value !== null) && (
                <TokenUsagePopover usage={document.totalUsage} />
              )}
            </Group>
          </Stack>
          <Group gap="xs" wrap="wrap">
            <TextInput
              leftSection={<IconSearch size={ICON_SIZE.sm} />}
              placeholder={t('trajectorySearch')}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            <Button variant="default" size="sm" onClick={() => setAll(true)}>
              {t('expandAll')}
            </Button>
            <Button variant="default" size="sm" onClick={() => setAll(false)}>
              {t('collapseAll')}
            </Button>
          </Group>
        </Group>
      </Paper>
      <div className="trajectory-layout">
        <Stack id={timelineId} gap="sm" className="trajectory-timeline" ref={timelineRef}>
          {list ? (
            <div
              style={{ height: list.getTotalSize(), position: 'relative', overflowAnchor: 'none' }}
            >
              {list.getVirtualItems().map((row) => (
                <div
                  key={row.key}
                  ref={list.measureElement}
                  data-index={row.index}
                  style={{
                    position: 'absolute',
                    left: 0,
                    top: 0,
                    width: '100%',
                    transform: `translateY(${row.start - list.options.scrollMargin}px)`
                  }}
                >
                  {renderMessage(filtered[row.index]!)}
                </div>
              ))}
            </div>
          ) : (
            filtered.map(renderMessage)
          )}
        </Stack>
        {!narrowTrajectory && minimapPlacement === 'container' && (
          <div className="trajectory-minimap-layer">
            <TrajectoryMinimap
              messages={filtered}
              timelineRef={timelineRef}
              timelineId={timelineId}
              anchors={anchors}
              placement="container"
            />
          </div>
        )}
      </div>
      {!narrowTrajectory && minimapPlacement === 'viewport' && (
        <TrajectoryMinimap
          messages={filtered}
          timelineRef={timelineRef}
          timelineId={timelineId}
          anchors={anchors}
          placement="viewport"
        />
      )}
    </Stack>
  )
}
