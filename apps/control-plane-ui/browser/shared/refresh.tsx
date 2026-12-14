import { Button, Group, Menu, Switch, Text, Tooltip } from '@mantine/core'
import { IconCheck, IconChevronDown, IconRefresh } from '@tabler/icons-react'
import React from 'react'

import { usePreferences } from '../app/preferences.js'
import { ICON_SIZE } from './design.js'
import { formatDate, useLanguage, useMessages } from './i18n.js'
import { RefreshQueue } from './refresh-queue.js'

export interface RefreshState {
  refresh: () => Promise<void>
  refreshing: boolean
  lastChecked: Date | undefined
}

/** Serialize refreshes of one query. A new load callback starts a separate query. */
export function useRefresh(
  load: (signal: AbortSignal) => Promise<void>,
  enabled = true
): RefreshState {
  const { autoRefresh, refreshInterval } = usePreferences()
  const [refreshing, setRefreshing] = React.useState(false)
  const [lastChecked, setLastChecked] = React.useState<Date>()
  const queueRef = React.useRef<RefreshQueue | null>(null)
  const refresh = React.useCallback(async (): Promise<void> => {
    await queueRef.current?.request()
  }, [])
  React.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const queue = new RefreshQueue(
      () => (signal.aborted ? Promise.resolve() : load(signal)),
      (running) => {
        if (!signal.aborted) {
          setRefreshing(running)
        }
      },
      () => {
        if (!signal.aborted) {
          setLastChecked(new Date())
        }
      }
    )
    queueRef.current = queue
    setLastChecked(undefined)
    void queue.request()
    return () => {
      controller.abort()
      queueRef.current = null
    }
  }, [load])
  React.useEffect(() => {
    if (!autoRefresh || !enabled) {
      return
    }
    const check = (): void => {
      if (document.visibilityState === 'visible') {
        void refresh()
      }
    }
    const timer = window.setInterval(check, refreshInterval)
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') {
        void refresh()
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return (): void => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [autoRefresh, enabled, refresh, refreshInterval])
  return { refresh, refreshing, lastChecked }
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
