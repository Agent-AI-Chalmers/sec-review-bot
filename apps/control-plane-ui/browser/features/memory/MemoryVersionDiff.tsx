import { ActionIcon, Alert, Button, Group, Modal, SegmentedControl, Tooltip } from '@mantine/core'
import { IconExternalLink } from '@tabler/icons-react'
import React from 'react'

import type { MemoryTreeContentResponse } from '../../../shared/artifact-content.js'
import { api, throwIfUnauthorized } from '../../shared/api-client.js'
import { ICON_SIZE } from '../../shared/design.js'
import { type Language, type Translator, useLanguage, useMessages } from '../../shared/i18n.js'
import { useResource } from '../../shared/resource.js'
import { ResourceLoadError } from '../../shared/ResourceLoadError.js'
import { LoadingState } from '../../shared/StateMessage.js'
import { DiffEditor } from '../workspace/DiffEditor.js'
import { FileWorkspace } from '../workspace/FileWorkspace.js'
import type { MemoryTreeVersion } from './api-types.generated.js'

type ChangeKind = 'added' | 'modified' | 'deleted'

function versionDiffTitleParts(
  version: number,
  predecessorVersion: number | null,
  language: Language,
  t: Translator
): string[] {
  const versionLabel = t('versionReference', { version: String(version) })
  const predecessorLabel =
    predecessorVersion === null
      ? t('emptyWorkspace')
      : t('versionReference', { version: String(predecessorVersion) })
  return language === 'zh'
    ? [versionLabel, t('diffWith'), predecessorLabel, t('diffCompare')]
    : [t('diffCompare'), versionLabel, t('diffWith'), predecessorLabel]
}

export function MemoryVersionDiffTitle({
  version,
  predecessorVersion
}: {
  version: number
  predecessorVersion: number | null
}): React.JSX.Element {
  const t = useMessages()
  const { language } = useLanguage()
  const parts = versionDiffTitleParts(version, predecessorVersion, language, t)
  return (
    <span className="memory-diff-title" aria-label={parts.join(' ')}>
      {parts.map((part, index) => (
        <span key={`${index}-${part}`} aria-hidden="true">
          {part}
        </span>
      ))}
    </span>
  )
}

function languageFor(path: string): 'markdown' | 'json' | 'text' {
  if (path.endsWith('.md')) {
    return 'markdown'
  }
  if (path.endsWith('.json') || path.endsWith('.jsonl')) {
    return 'json'
  }
  return 'text'
}

function changedFiles(
  before: Record<string, string>,
  after: Record<string, string>
): Map<string, ChangeKind> {
  const result = new Map<string, ChangeKind>()
  for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!Object.hasOwn(before, path)) {
      result.set(path, 'added')
    } else if (!Object.hasOwn(after, path)) {
      result.set(path, 'deleted')
    } else if (before[path] !== after[path]) {
      result.set(path, 'modified')
    }
  }
  return result
}

export function MemoryDiffLoadError({
  loading,
  reload
}: {
  loading: boolean
  reload: () => Promise<void>
}): React.JSX.Element {
  const t = useMessages()
  return (
    <div className="memory-diff-state">
      <ResourceLoadError
        message={t('memoryDiffLoadFailed')}
        actions={
          <Button variant="default" loading={loading} onClick={() => void reload()}>
            {t('retry')}
          </Button>
        }
      />
    </div>
  )
}

interface DiffProps {
  version: number
  predecessorVersion: number | null
  fullPage?: boolean
}

export function MemoryVersionDiffContent(props: DiffProps): React.JSX.Element {
  return <VersionDiff key={`${props.version}:${props.predecessorVersion}`} {...props} />
}

function useVersionFiles(version: number | null) {
  return useResource(async (signal) => {
    if (version === null) {
      return {}
    }
    const content = await api<MemoryTreeContentResponse>(`/memory/versions/${version}/content`, {
      signal
    })
    return content.files
  })
}

function VersionDiff(props: DiffProps): React.JSX.Element {
  const { version, predecessorVersion } = props
  const t = useMessages()
  // After a restore, the recorded parent may be older than version - 1.
  const before = useVersionFiles(predecessorVersion)
  const after = useVersionFiles(version)
  React.useEffect(() => {
    void before.reload()
    void after.reload()
  }, [before.reload, after.reload])
  // A failed read on one side must not hide a later session expiry on the other.
  throwIfUnauthorized(before.error)
  throwIfUnauthorized(after.error)
  if (before.error !== undefined || after.error !== undefined) {
    const retryable = [before, after].filter((side) => side.error !== undefined && !side.loading)
    const retry = async () => {
      await Promise.all(retryable.map((side) => side.reload()))
    }
    return <MemoryDiffLoadError loading={retryable.length === 0} reload={retry} />
  }
  if (before.data === undefined || after.data === undefined) {
    return (
      <div className="memory-diff-state">
        <LoadingState message={t('loading')} />
      </div>
    )
  }
  return <DiffWorkspace before={before.data} after={after.data} {...props} />
}

function DiffWorkspace({
  before,
  after,
  version,
  predecessorVersion,
  fullPage
}: DiffProps & {
  before: Record<string, string>
  after: Record<string, string>
}): React.JSX.Element {
  const t = useMessages()
  const changes = React.useMemo(() => changedFiles(before, after), [after, before])
  const [selectedFile, setSelectedFile] = React.useState(() =>
    changes.has('MEMORY.md') ? 'MEMORY.md' : ([...changes.keys()].sort()[0] ?? '')
  )
  const [mode, setMode] = React.useState<'side-by-side' | 'unified'>('side-by-side')
  // Deleted files must remain selectable even though they no longer exist in the new archive.
  const files = React.useMemo(
    () => Object.fromEntries([...changes.keys()].map((path) => [path, after[path] ?? ''])),
    [after, changes]
  )
  const markers = React.useMemo(
    () =>
      Object.fromEntries(
        [...changes].map(([path, kind]) => [
          path,
          {
            label: t(
              kind === 'added' ? 'diffAdded' : kind === 'deleted' ? 'diffDeleted' : 'diffModified'
            ),
            color: kind === 'added' ? 'green' : kind === 'deleted' ? 'red' : 'yellow'
          }
        ])
      ),
    [changes, t]
  )
  const predecessorLabel =
    predecessorVersion === null
      ? t('emptyWorkspace')
      : t('versionReference', { version: String(predecessorVersion) })
  const versionLabel = t('versionReference', { version: String(version) })

  if (changes.size === 0) {
    return (
      <div className="memory-diff-state">
        <Alert color="gray">{t('memoryDiffEmpty')}</Alert>
      </div>
    )
  }

  return (
    <FileWorkspace
      files={files}
      selectedFile={selectedFile}
      onSelectFile={setSelectedFile}
      fileMarkers={markers}
      className="memory-diff-workspace"
      toolbar={
        <Group gap="sm" wrap="nowrap">
          <SegmentedControl
            value={mode}
            onChange={(value) => setMode(value)}
            data={[
              { label: t('diffSideBySide'), value: 'side-by-side' },
              { label: t('diffUnified'), value: 'unified' }
            ]}
          />
          {!fullPage && (
            <Tooltip label={t('openFullPage')}>
              <ActionIcon
                component="a"
                href={`/memory/versions/${version}/diff`}
                target="_blank"
                rel="noreferrer"
                variant="default"
                size="lg"
                aria-label={t('openFullPage')}
              >
                <IconExternalLink size={ICON_SIZE.lg} />
              </ActionIcon>
            </Tooltip>
          )}
        </Group>
      }
      content={
        selectedFile ? (
          <DiffEditor
            key={`${selectedFile}-${mode}`}
            before={before[selectedFile] ?? ''}
            after={after[selectedFile] ?? ''}
            mode={mode}
            language={languageFor(selectedFile)}
            beforeLabel={`${predecessorLabel} · ${selectedFile}`}
            afterLabel={`${versionLabel} · ${selectedFile}`}
          />
        ) : null
      }
    />
  )
}

export function MemoryVersionDiffViewer({
  target,
  onClose
}: {
  target: MemoryTreeVersion | undefined
  onClose: () => void
}): React.JSX.Element {
  return (
    <Modal
      opened={target !== undefined}
      onClose={onClose}
      title={
        target ? (
          <MemoryVersionDiffTitle
            version={target.version}
            predecessorVersion={target.predecessor_version}
          />
        ) : null
      }
      size="calc(100vw - 64px)"
      classNames={{ body: 'file-workspace-modal' }}
    >
      {target && (
        <MemoryVersionDiffContent
          version={target.version}
          predecessorVersion={target.predecessor_version}
        />
      )}
    </Modal>
  )
}
