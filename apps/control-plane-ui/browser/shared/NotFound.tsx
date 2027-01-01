import { Button, Stack, Text, Title } from '@mantine/core'
import type React from 'react'
import { Link } from 'react-router-dom'

import { useMessages } from './i18n.tsx'

export function NotFound(): React.JSX.Element {
  const t = useMessages()
  return (
    <div className="error-fallback">
      <Stack align="center" gap="sm">
        <Title order={1}>404</Title>
        <Text ta="center" c="dimmed">
          {t('pageNotFound')}
        </Text>
        <Button component={Link} to="/runs" mt="xs">
          {t('backToRuns')}
        </Button>
      </Stack>
    </div>
  )
}
