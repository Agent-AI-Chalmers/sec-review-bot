import { ActionIcon, Container, Group, Title, Tooltip } from '@mantine/core'
import { IconDownload } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import type React from 'react'
import { useParams } from 'react-router-dom'

import { api, throwIfUnauthorized } from '../../shared/api-client.ts'
import { ICON_SIZE } from '../../shared/design.ts'
import { useMessages } from '../../shared/i18n.tsx'
import { NotFound } from '../../shared/NotFound.tsx'
import { LoadingState } from '../../shared/StateMessage.tsx'
import { TrajectoryContent } from '../trajectory/TrajectoryContent.tsx'
import type { TrajectoryTarget } from '../trajectory/TrajectoryViewer.tsx'
import type { MemoryTreeVersion } from './api-types.generated.ts'
import { MemoryFilesContent } from './MemoryFilesViewer.tsx'
import {
  MemoryDiffLoadError,
  MemoryVersionDiffContent,
  MemoryVersionDiffTitle
} from './MemoryVersionDiff.tsx'

function numericVersion(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) {
    return undefined
  }
  const version = Number(value)
  return Number.isSafeInteger(version) && version > 0 ? version : undefined
}

export function MemoryFilesPage(): React.JSX.Element {
  const t = useMessages()
  const version = numericVersion(useParams().version)
  if (version === undefined) {
    return <NotFound />
  }
  return (
    <Container fluid py="xl" px={{ base: 'md', md: 'xl' }}>
      <Title order={1} mb="lg">
        {t('memoryFilesVersion', { version: String(version) })}
      </Title>
      <MemoryFilesContent version={version} fullPage />
    </Container>
  )
}

export function VersionTrajectoryPage(): React.JSX.Element {
  const t = useMessages()
  const version = numericVersion(useParams().version)
  if (version === undefined) {
    return <NotFound />
  }
  const target: TrajectoryTarget = {
    title: t('memoryMaintainerTrajectory'),
    contentHref: `/memory/versions/${version}/trajectory/content`,
    downloadHref: `/api/memory/versions/${version}/trajectory`,
    pageHref: `/memory/versions/${version}/trajectory`
  }
  return <TrajectoryPage target={target} />
}

export function MemoryVersionDiffPage(): React.JSX.Element {
  const version = numericVersion(useParams().version)
  if (version === undefined) {
    return <NotFound />
  }
  return <VersionComparison key={version} version={version} />
}

function VersionComparison({ version }: { version: number }): React.JSX.Element {
  const t = useMessages()
  const {
    data: record,
    error,
    isFetching: loading,
    refetch
  } = useQuery({
    queryKey: ['memory', 'version', version],
    queryFn: ({ signal }) => api<MemoryTreeVersion>(`/memory/versions/${version}`, { signal })
  })
  throwIfUnauthorized(error)
  if (error !== null) {
    return <MemoryDiffLoadError loading={loading} reload={refetch} />
  }
  if (!record) {
    return (
      <div className="error-fallback">
        <LoadingState message={t('loading')} />
      </div>
    )
  }
  return (
    <Container fluid py="xl" px={{ base: 'md', md: 'xl' }}>
      <Title order={1} mb="lg">
        <MemoryVersionDiffTitle
          version={record.version}
          predecessorVersion={record.predecessor_version}
        />
      </Title>
      <MemoryVersionDiffContent
        version={record.version}
        predecessorVersion={record.predecessor_version}
        fullPage
      />
    </Container>
  )
}

export function ExtractionTrajectoryPage(): React.JSX.Element {
  const t = useMessages()
  const extractionId = useParams().extractionId
  if (!extractionId) {
    return <NotFound />
  }
  const encoded = encodeURIComponent(extractionId)
  const target: TrajectoryTarget = {
    title: t('memoryExtractorTrajectory'),
    contentHref: `/memory/extractions/${encoded}/trajectory/content`,
    downloadHref: `/api/memory/extractions/${encoded}/trajectory`,
    pageHref: `/memory/extractions/${encoded}/trajectory`
  }
  return <TrajectoryPage target={target} />
}

function TrajectoryPage({ target }: { target: TrajectoryTarget }): React.JSX.Element {
  const t = useMessages()
  return (
    <Container fluid py="xl" px={{ base: 'md', md: 'xl' }}>
      <Group justify="space-between" mb="lg">
        <Title order={1}>{target.title}</Title>
        <Tooltip label={t('downloadOriginal')}>
          <ActionIcon
            component="a"
            href={target.downloadHref}
            download
            variant="default"
            size="lg"
            aria-label={t('downloadOriginal')}
          >
            <IconDownload size={ICON_SIZE.md} />
          </ActionIcon>
        </Tooltip>
      </Group>
      <TrajectoryContent contentHref={target.contentHref} />
    </Container>
  )
}
