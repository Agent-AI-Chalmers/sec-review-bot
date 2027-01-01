import { Button, Group, Menu, Switch, Text, Tooltip } from '@mantine/core'
import { IconCheck, IconChevronDown, IconRefresh } from '@tabler/icons-react'
import React from 'react'

import { usePreferences } from '../app/preferences.tsx'
import { ICON_SIZE } from './design.ts'
import { formatDate, useLanguage, useMessages } from './i18n.tsx'

interface RefreshState {
  refresh: () => Promise<void>
  refreshing: boolean
  lastChecked: Date | undefined
}

export function usePolling() {
  const { autoRefresh, refreshInterval } = usePreferences()
  return {
    refetchInterval: autoRefresh ? refreshInterval : false,
    refetchOnWindowFocus: autoRefresh,
    refetchOnReconnect: autoRefresh
  } as const
}

export function lastChecked(...queries: { dataUpdatedAt: number; errorUpdatedAt: number }[]) {
  const time = Math.max(...queries.map((q) => Math.max(q.dataUpdatedAt, q.errorUpdatedAt)))
  return time ? new Date(time) : undefined
}

export function RefreshControls({
  refresh,
  refreshing,
  lastChecked,
  autoRefreshEnabled = true
}: RefreshState & { autoRefreshEnabled?: boolean }): React.JSX.Element {
  const { language } = useLanguage()
  const { autoRefresh, refreshInterval, setAutoRefresh, setRefreshInterval } = usePreferences()
  const t = useMessages()
  const intervalLabel = (ms: number): string => (ms >= 60_000 ? `${ms / 60_000}m` : `${ms / 1000}s`)
  const lastCheckedText = `${t('lastChecked')}: ${
    lastChecked ? formatDate(lastChecked.toISOString(), language) : t('neverChecked')
  }`
  return (
    // Keep refresh status and preferences together without coupling pages to the app shell.
    <Group gap="sm" wrap="nowrap" className="refresh-controls">
      <Switch
        label={t('autoRefresh')}
        checked={autoRefresh && autoRefreshEnabled}
        disabled={!autoRefreshEnabled}
        onChange={(event) => setAutoRefresh(event.currentTarget.checked)}
      />
      <Tooltip label={lastCheckedText} withArrow>
        <Button.Group>
          <Button
            variant="default"
            leftSection={<IconRefresh size={ICON_SIZE.md} />}
            loading={refreshing}
            onClick={() => void refresh()}
          >
            {t('refresh')}
          </Button>
          <Menu withinPortal position="bottom-end" withArrow>
            <Menu.Target>
              <Button
                variant="default"
                aria-label={`${t('refreshInterval')}: ${intervalLabel(refreshInterval)}`}
                px={6}
              >
                <Group gap={2} wrap="nowrap">
                  <Text size="xs" c="var(--muted)">
                    {intervalLabel(refreshInterval)}
                  </Text>
                  <IconChevronDown size={ICON_SIZE.sm} />
                </Group>
              </Button>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Label>
                {t('refreshInterval')}
                {!autoRefresh && ` · ${t('autoRefreshOff')}`}
              </Menu.Label>
              {([5000, 15000, 30000, 60000] as const).map((ms) => (
                <Menu.Item
                  key={ms}
                  rightSection={refreshInterval === ms ? <IconCheck size={ICON_SIZE.sm} /> : null}
                  onClick={() => setRefreshInterval(ms)}
                >
                  {intervalLabel(ms)}
                </Menu.Item>
              ))}
            </Menu.Dropdown>
          </Menu>
        </Button.Group>
      </Tooltip>
    </Group>
  )
}
