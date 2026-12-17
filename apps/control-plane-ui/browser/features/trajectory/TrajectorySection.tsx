import { Button, Collapse, Group, SegmentedControl } from '@mantine/core'
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react'
import React from 'react'

import { CopyAction } from '../../shared/CopyAction.js'
import { ICON_SIZE } from '../../shared/design.js'
import { useMessages } from '../../shared/i18n.js'
import { useSectionOpen } from './section-state.js'
import { TrajectoryText } from './TrajectoryText.js'

export function TrajectorySection({
  kind,
  title,
  value,
  openedInitially = false,
  force,
  children,
  color = 'blue',
  query = ''
}: {
  kind: 'message' | 'reasoning' | 'result' | 'artifact'
  title: string
  value: string
  openedInitially?: boolean
  force: number
  children?: React.ReactNode
  query?: string
  color?: string
}): React.JSX.Element {
  const t = useMessages()
  const [mode, setMode] = React.useState('preview')
  const hasPreview = kind === 'message' || kind === 'reasoning'
  const { opened, toggle } = useSectionOpen(kind, openedInitially, force)
  return (
    <div className="trajectory-section" data-trajectory-section={kind}>
      <Group justify="space-between" wrap="nowrap" className="trajectory-section-header">
        <Button
          variant="subtle"
          color={color}
          size="compact-sm"
          className="trajectory-section-toggle"
          aria-expanded={opened}
          onClick={toggle}
        >
          <Group gap={6} wrap="nowrap">
            {opened ? (
              <IconChevronDown size={ICON_SIZE.sm} />
            ) : (
              <IconChevronRight size={ICON_SIZE.sm} />
            )}
            {title}
          </Group>
        </Button>
        <Group gap="xs" wrap="nowrap">
          {hasPreview && opened && (
            <SegmentedControl
              size="xs"
              value={mode}
              onChange={setMode}
              data={[
                { value: 'preview', label: t('preview') },
                { value: 'source', label: t('source') }
              ]}
            />
          )}
          <CopyAction
            size="md"
            value={value}
            name={t('copySection', { title })}
            copiedName={t('sectionCopied', { title })}
          />
        </Group>
      </Group>
      <Collapse expanded={opened}>
        <div className="trajectory-section-content">
          {hasPreview ? (
            <TrajectoryText query={query} mode={mode}>
              {value}
            </TrajectoryText>
          ) : (
            children
          )}
        </div>
      </Collapse>
    </div>
  )
}
