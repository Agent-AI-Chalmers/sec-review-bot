import { Alert, Button, Group, Modal } from '@mantine/core'
import React from 'react'

import { isMemoryContentPath } from '../../../shared/memory-tree-path.ts'
import { useMessages } from '../../shared/i18n.tsx'
import { FileWorkspace } from '../workspace/FileWorkspace.tsx'

function sameFiles(left: Record<string, string>, right: Record<string, string>): boolean {
  const names = Object.keys(left)
  return (
    names.length === Object.keys(right).length && names.every((name) => left[name] === right[name])
  )
}

export function MemoryEditorDialog({
  files,
  initialFiles,
  busy,
  error,
  onFilesChange,
  onClose,
  onCommit
}: {
  files: Record<string, string>
  initialFiles: Record<string, string>
  busy: boolean
  error: 'memoryVersionConflict' | 'memoryEditFailed' | undefined
  onFilesChange: (files: Record<string, string>) => void
  onClose: () => void
  onCommit: () => void
}): React.JSX.Element {
  const t = useMessages()
  const [selectedFile, setSelectedFile] = React.useState('MEMORY.md')
  const [discardOpen, setDiscardOpen] = React.useState(false)
  const dirty = !sameFiles(files, initialFiles)
  const modifiedFiles = React.useMemo(
    () => new Set(Object.keys(files).filter((name) => files[name] !== initialFiles[name])),
    [files, initialFiles]
  )

  const requestClose = (): void => {
    if (busy) {
      return
    }
    if (dirty) {
      setDiscardOpen(true)
    } else {
      onClose()
    }
  }

  return (
    <>
      <Modal
        opened
        onClose={requestClose}
        withCloseButton={!busy}
        title={t('editMemoryTreeTitle')}
        size="calc(100vw - 64px)"
        classNames={{ body: 'file-workspace-editor-modal' }}
      >
        <div inert={busy}>
          <FileWorkspace
            files={files}
            selectedFile={selectedFile}
            onSelectFile={setSelectedFile}
            editable
            fixedPath="MEMORY.md"
            validatePath={(path) =>
              isMemoryContentPath(path) ? undefined : t('memoryInvalidTopicPath')
            }
            onFilesChange={onFilesChange}
            modifiedFiles={modifiedFiles}
            className="file-workspace-editor"
          />
        </div>
        {error && (
          <Alert color="red" mb="md">
            {t(error)}
          </Alert>
        )}
        <Group justify="end" className="file-workspace-editor-actions">
          <Button variant="default" disabled={busy} onClick={requestClose}>
            {t('cancel')}
          </Button>
          <Button
            loading={busy}
            disabled={!dirty || error === 'memoryVersionConflict'}
            onClick={onCommit}
          >
            {t('commitVersion')}
          </Button>
        </Group>
      </Modal>
      <Modal
        opened={discardOpen}
        onClose={() => setDiscardOpen(false)}
        title={t('discardMemoryChangesTitle')}
        centered
      >
        <Alert color="yellow">{t('discardMemoryChangesWarning')}</Alert>
        <Group justify="end" mt="md">
          <Button variant="default" onClick={() => setDiscardOpen(false)}>
            {t('continueEditing')}
          </Button>
          <Button
            color="red"
            onClick={() => {
              setDiscardOpen(false)
              onClose()
            }}
          >
            {t('discardChanges')}
          </Button>
        </Group>
      </Modal>
    </>
  )
}

export function MemoryRestoreDialog({
  version,
  busy,
  error,
  onClose,
  onConfirm
}: {
  version: number | undefined
  busy: boolean
  error: 'memoryRestoreConflict' | 'memoryRestoreFailed' | undefined
  onClose: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const t = useMessages()

  return (
    <Modal
      opened={version !== undefined}
      withCloseButton={!busy}
      closeOnEscape={!busy}
      closeOnClickOutside={!busy}
      onClose={onClose}
      title={t('restoreVersionTitle', { version: String(version ?? '') })}
      centered
    >
      {error && (
        <Alert color="red" mb="md">
          {t(error)}
        </Alert>
      )}
      <Alert color="yellow" mb="md">
        {t('restoreVersionWarning', { version: String(version ?? '') })}
      </Alert>
      <Group justify="end" mt="md">
        <Button variant="default" disabled={busy} onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button loading={busy} disabled={error === 'memoryRestoreConflict'} onClick={onConfirm}>
          {t('confirmRestore')}
        </Button>
      </Group>
    </Modal>
  )
}
