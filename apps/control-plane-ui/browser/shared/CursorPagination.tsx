import { Button, Group, Pagination, Select, Text } from '@mantine/core'
import type React from 'react'

import { useMessages } from './i18n.tsx'

const PAGE_SIZES: readonly number[] = [10, 20, 50, 100]

/** Previous/next pager for forward-only cursor APIs, with a page-size selector. */
export function CursorPagination({
  pageSize,
  onPageSizeChange,
  onFirstPage,
  onPreviousPage,
  onNextPage
}: {
  pageSize: number
  onPageSizeChange: (value: string) => void
  onFirstPage?: (() => void) | null
  onPreviousPage: (() => void) | null
  onNextPage: (() => void) | null
}): React.JSX.Element {
  const t = useMessages()
  // Mantine only needs the current position among the immediately reachable pages.
  const position = onPreviousPage ? 2 : 1
  const pageSizeOptions = PAGE_SIZES.includes(pageSize)
    ? PAGE_SIZES
    : [...PAGE_SIZES, pageSize].sort((left, right) => left - right)
  // Keep page size and navigation on the same baseline; single-page results still offer page size.
  return (
    <Group justify="space-between" align="center" mt="md" wrap="wrap" gap="md">
      <Group gap={6} align="center" wrap="nowrap">
        <Text size="sm" c="var(--muted)">
          {t('perPage')}
        </Text>
        <Select
          aria-label={t('perPage')}
          size="xs"
          w={72}
          value={String(pageSize)}
          allowDeselect={false}
          comboboxProps={{ withinPortal: true }}
          data={pageSizeOptions.map((size) => String(size))}
          onChange={(value) => {
            if (value !== null) {
              onPageSizeChange(value)
            }
          }}
        />
      </Group>
      <Group gap="xs">
        {onFirstPage && (
          <Button size="xs" variant="default" onClick={onFirstPage}>
            {t('firstPage')}
          </Button>
        )}
        {(onPreviousPage || onNextPage) && (
          <Pagination.Root
            total={onNextPage ? position + 1 : position}
            value={position}
            onPreviousPage={() => onPreviousPage?.()}
            onNextPage={() => onNextPage?.()}
          >
            <Group gap="xs" justify="center">
              <Pagination.Previous aria-label={t('previousPage')} />
              <Pagination.Next aria-label={t('nextPage')} />
            </Group>
          </Pagination.Root>
        )}
      </Group>
    </Group>
  )
}
