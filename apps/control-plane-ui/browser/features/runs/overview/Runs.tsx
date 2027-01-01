import { Box, Button, Container, Group, Stack, Text, Title } from '@mantine/core'
import { IconInbox } from '@tabler/icons-react'
import type React from 'react'

import { CursorPagination } from '../../../shared/CursorPagination.tsx'
import { ICON_SIZE } from '../../../shared/design.ts'
import { useMessages } from '../../../shared/i18n.tsx'
import { RefreshControls } from '../../../shared/refresh.tsx'
import { ResourceLoadError } from '../../../shared/ResourceLoadError.tsx'
import { EmptyState, LoadingState } from '../../../shared/StateMessage.tsx'
import { failureReason } from '../format.ts'
import { RunJump } from '../RunJump.tsx'
import { ParkedRuns } from './ParkedRuns.tsx'
import { RunFilters } from './RunFilters.tsx'
import { RunsTable } from './RunsTable.tsx'
import { useRunsData } from './useRunsData.ts'
import { useRunsLocation } from './useRunsLocation.ts'

export function Runs(): React.JSX.Element {
  const t = useMessages()
  const {
    search,
    query,
    pageSize,
    hasFilters,
    clearFilters,
    updateFilter,
    changePageSize,
    canOpenNextPage,
    openNextPage,
    openFirstPage,
    openPreviousPage
  } = useRunsLocation()
  const {
    data,
    windowEnd,
    blocked,
    error,
    auxiliaryError,
    retry,
    listRefreshing,
    refresh,
    refreshing,
    lastChecked
  } = useRunsData(query)
  const hasNext = canOpenNextPage(data?.next_cursor)
  return (
    <Container size="lg" py="xl">
      <Group className="runs-heading" justify="space-between" align="center" mb="lg">
        <Title order={1}>{t('runs')}</Title>
        <Group
          className="runs-heading-actions"
          gap="sm"
          align="center"
          wrap="wrap"
          justify="flex-end"
        >
          <RunJump />
          <RefreshControls refresh={refresh} refreshing={refreshing} lastChecked={lastChecked} />
        </Group>
      </Group>
      <ParkedRuns blocked={blocked} />
      {Boolean(error) && data !== undefined && (
        <Text role="alert" c="red" mb="md">
          {t('refreshFailed')}
          {failureReason(error, t) && ` ${failureReason(error, t)}`}
        </Text>
      )}
      {auxiliaryError !== null && data !== undefined && (
        <Text role="alert" c="red" mb="md">
          {t('parkedRunsError')}
          {failureReason(auxiliaryError, t) && ` ${failureReason(auxiliaryError, t)}`}
        </Text>
      )}
      <RunFilters search={search} onChange={updateFilter} onClear={clearFilters} />
      <Box aria-busy={listRefreshing}>
        {data === undefined && Boolean(error) ? (
          <ResourceLoadError
            fill
            title={t('runsUnavailable')}
            message={`${t('runsLoadFailed')} ${failureReason(error, t) ?? ''}`.trim()}
            actions={
              <Button variant="default" loading={listRefreshing} onClick={() => void retry()}>
                {t('retry')}
              </Button>
            }
          />
        ) : data === undefined ? (
          <LoadingState message={t('loadingRuns')} fill />
        ) : data.runs.length === 0 ? (
          <Stack align="center" gap="xs">
            <EmptyState
              message={t(hasFilters ? 'emptyRuns' : 'noRunsYet')}
              icon={
                <IconInbox
                  size={ICON_SIZE.xxl}
                  stroke={1.2}
                  style={{ color: 'var(--mantine-color-dimmed)' }}
                />
              }
            />
            {hasFilters && (
              <Button variant="default" onClick={clearFilters}>
                {t('clearFilters')}
              </Button>
            )}
          </Stack>
        ) : (
          <RunsTable runs={data.runs} listSearch={search.toString()} />
        )}
        {data !== undefined && (data.runs.length > 0 || hasNext || openFirstPage !== null) && (
          <CursorPagination
            pageSize={pageSize}
            onPageSizeChange={changePageSize}
            onFirstPage={openFirstPage}
            onPreviousPage={openPreviousPage}
            onNextPage={hasNext ? () => openNextPage(data.next_cursor, windowEnd) : null}
          />
        )}
      </Box>
    </Container>
  )
}
