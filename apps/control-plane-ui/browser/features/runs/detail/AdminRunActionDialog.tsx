import { Button, Group, Modal, Stack, Text, Textarea, TextInput } from '@mantine/core'
import { useMutation } from '@tanstack/react-query'
import React from 'react'

import { useMessages, type Message } from '../../../shared/i18n.tsx'
import { adminRunAction, type AdminRunAction } from '../api.ts'
import { abandonFailureMessageKey } from '../format.ts'

/** What one operator decision says about itself; everything else is shared. */
export interface AdminRunActionConfig {
  action: AdminRunAction
  title: Message
  explainer: Message
  /** A sentence this run's shape adds after the explainer, already translated. */
  extraExplainer?: string
  confirmLabel: Message
  /** A decision that concludes a run says so; a resumption does not. */
  confirmColor?: string
  /** Whether the decision records a written reason beside the credential. */
  requiresReason: boolean
  testId?: string
}

export function AdminRunActionDialog({
  runId,
  config,
  onClose,
  onDone
}: {
  runId: string
  config: AdminRunActionConfig
  onClose: () => void
  onDone: () => void | Promise<void>
}): React.JSX.Element {
  const t = useMessages()
  const [reason, setReason] = React.useState('')
  // Each decision requires a fresh credential. Closing unmounts the input, and
  // keeping the token out of mutation variables prevents retention in history.
  const token = React.useRef<HTMLInputElement>(null)
  const [hasToken, setHasToken] = React.useState(false)
  const { mutate, isPending, error } = useMutation({
    mutationFn: () =>
      adminRunAction(runId, config.action, {
        adminToken: token.current!.value.trim(),
        ...(config.requiresReason ? { reason: reason.trim() } : {})
      }),
    onSuccess: async () => {
      await onDone()
      onClose()
    }
  })
  const incomplete = !hasToken || (config.requiresReason && reason.trim() === '')

  return (
    <Modal
      opened
      onClose={onClose}
      withCloseButton={!isPending}
      closeOnEscape={!isPending}
      closeOnClickOutside={!isPending}
      title={t(config.title)}
      centered
    >
      <Stack gap="sm">
        <Text size="sm">
          {t(config.explainer)}
          {config.extraExplainer && ` ${config.extraExplainer}`}
        </Text>
        <Text size="xs" ff="monospace" c="dimmed">
          {runId}
        </Text>
        {config.requiresReason && (
          <Textarea
            label={t('abandonReasonLabel')}
            description={t('abandonReasonHint')}
            disabled={isPending}
            value={reason}
            onChange={(event) => setReason(event.currentTarget.value)}
            autosize
            minRows={2}
            required
          />
        )}
        <TextInput
          label={t('abandonTokenLabel')}
          description={t('abandonTokenHint')}
          type="password"
          ref={token}
          disabled={isPending}
          onChange={(event) => setHasToken(event.currentTarget.value.trim() !== '')}
          required
        />
        {error !== null && (
          <Text role="alert" c="red" size="sm">
            {t(abandonFailureMessageKey(error))}
          </Text>
        )}
        <Group justify="flex-end" gap="xs">
          <Button variant="default" disabled={isPending} onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            {...(config.confirmColor === undefined ? {} : { color: config.confirmColor })}
            loading={isPending}
            disabled={incomplete}
            onClick={() => mutate()}
            {...(config.testId === undefined ? {} : { 'data-testid': config.testId })}
          >
            {t(config.confirmLabel)}
          </Button>
        </Group>
      </Stack>
    </Modal>
  )
}
