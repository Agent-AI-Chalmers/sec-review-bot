import { Button } from '@mantine/core'
import React from 'react'

import type { TrajectoryContentResponse } from '../../../shared/artifact-content.js'
import { api, throwIfUnauthorized } from '../../shared/api-client.js'
import { useMessages } from '../../shared/i18n.js'
import { useResource } from '../../shared/resource.js'
import { ResourceLoadError } from '../../shared/ResourceLoadError.js'
import { LoadingState } from '../../shared/StateMessage.js'
import type { MinimapPlacement } from './TrajectoryMinimap.js'
import { TrajectoryTimeline } from './TrajectoryTimeline.js'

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
  const { reload, data, error, loading } = useResource((signal) =>
    api<TrajectoryContentResponse>(contentHref, { signal })
  )
  React.useEffect(() => {
    void reload()
  }, [reload])
  throwIfUnauthorized(error)
  if (error !== undefined) {
    return (
      <div className="content-load-state">
        <ResourceLoadError
          message={t('trajectoryLoadFailed')}
          actions={
            <Button variant="default" loading={loading} onClick={() => void reload()}>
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
