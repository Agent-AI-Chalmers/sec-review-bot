import { Button } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import type React from 'react'

import type { TrajectoryContentResponse } from '../../../shared/artifact-content.ts'
import { api, throwIfUnauthorized } from '../../shared/api-client.ts'
import { useMessages } from '../../shared/i18n.tsx'
import { ResourceLoadError } from '../../shared/ResourceLoadError.tsx'
import { LoadingState } from '../../shared/StateMessage.tsx'
import type { MinimapPlacement } from './TrajectoryMinimap.tsx'
import { TrajectoryTimeline } from './TrajectoryTimeline.tsx'

interface TrajectoryContentProps {
  contentHref: string
  minimapPlacement?: MinimapPlacement
}

export function TrajectoryContent(props: TrajectoryContentProps): React.JSX.Element {
  // Changing the address starts a new resource and clears the previous timeline's search.
  return <RemoteTimeline key={props.contentHref} {...props} />
}

function RemoteTimeline({
  contentHref,
  minimapPlacement = 'viewport'
}: TrajectoryContentProps): React.JSX.Element {
  const t = useMessages()
  const {
    data,
    error,
    isFetching: loading,
    refetch
  } = useQuery({
    queryKey: ['trajectory', contentHref],
    queryFn: ({ signal }) => api<TrajectoryContentResponse>(contentHref, { signal })
  })
  throwIfUnauthorized(error)
  if (error !== null) {
    return (
      <div className="content-load-state">
        <ResourceLoadError
          message={t('trajectoryLoadFailed')}
          actions={
            <Button variant="default" loading={loading} onClick={() => void refetch()}>
              {t('retry')}
            </Button>
          }
        />
      </div>
    )
  }
  if (data === undefined) {
    return <LoadingState message={t('loading')} />
  }
  return <TrajectoryTimeline events={data.events} minimapPlacement={minimapPlacement} />
}
