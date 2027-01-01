import { ActionIcon, Tooltip } from '@mantine/core'
import { useClipboard } from '@mantine/hooks'
import { IconAlertCircle, IconCheck, IconCopy } from '@tabler/icons-react'
import React from 'react'

import { ICON_SIZE } from './design.ts'
import { useMessages } from './i18n.tsx'

/** Copies a value and confirms it briefly; used for run ids and artifact digests. */
export function CopyAction({
  value,
  name,
  copiedName,
  size = 'sm'
}: {
  value: string
  name: string
  copiedName: string
  size?: 'sm' | 'md'
}): React.JSX.Element {
  const t = useMessages()
  const { copy, copied, error } = useClipboard()
  return (
    <>
      <Tooltip label={error ? t('copyFailed') : copied ? t('copied') : t('copy')}>
        <ActionIcon
          variant="subtle"
          color={error ? 'red' : 'gray'}
          size={size}
          aria-label={name}
          onClick={() => copy(value)}
        >
          {error ? (
            <IconAlertCircle size={ICON_SIZE.sm} />
          ) : copied ? (
            <IconCheck size={ICON_SIZE.sm} />
          ) : (
            <IconCopy size={ICON_SIZE.sm} />
          )}
        </ActionIcon>
      </Tooltip>
      <span className="visually-hidden" role="status">
        {error ? t('copyFailed') : copied ? copiedName : ''}
      </span>
    </>
  )
}
