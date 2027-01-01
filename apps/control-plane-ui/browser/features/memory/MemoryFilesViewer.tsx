import { Modal } from '@mantine/core'
import React from 'react'

import type { MemoryTreeContentResponse } from '../../../shared/artifact-content.ts'
import { api } from '../../shared/api-client.ts'
import { useMessages } from '../../shared/i18n.tsx'
import { ArtifactWorkspace } from '../workspace/ArtifactWorkspace.tsx'

export function MemoryFilesContent({
  version,
  fullPage = false
}: {
  version: number
  fullPage?: boolean
}): React.JSX.Element {
  return (
    <ArtifactWorkspace
      key={version}
      fullPage={fullPage}
      source={{
        load: async (signal) => {
          const body = await api<MemoryTreeContentResponse>(`/memory/versions/${version}/content`, {
            signal
          })
          return { files: body.files }
        },
        preferredFile: 'MEMORY.md',
        pageHref: `/memory/versions/${version}/tree`,
        loadFailedMessage: 'memoryFilesLoadFailed',
        download: {
          href: `/api/memory/versions/${version}/artifact`,
          label: 'downloadMemoryTree'
        }
      }}
    />
  )
}

export function MemoryFilesViewer({
  version,
  onClose
}: {
  version: number | undefined
  onClose: () => void
}): React.JSX.Element {
  const t = useMessages()
  return (
    <Modal
      opened={version !== undefined}
      onClose={onClose}
      title={t('memoryFilesVersion', { version: String(version ?? '') })}
      size="calc(100vw - 64px)"
      classNames={{ body: 'file-workspace-modal' }}
    >
      {version !== undefined && <MemoryFilesContent version={version} />}
    </Modal>
  )
}
