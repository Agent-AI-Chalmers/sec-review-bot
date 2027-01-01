import { Paper, Text } from '@mantine/core'
import React from 'react'

import { useMessages } from '../../shared/i18n.tsx'
import {
  MAX_MINIMAP_MARKS,
  MINIMAP_HEIGHT,
  minimapBuckets,
  minimapMarkWidth,
  minimapTicks,
  nearestSegment
} from './trajectory-minimap.ts'
import type { TrajectoryMessageView } from './trajectory-model.ts'
import { messageKey, scrollParent, type TimelineAnchors } from './trajectory-navigation.ts'
import { rolePresentation } from './trajectory-roles.tsx'

export type MinimapPlacement = 'viewport' | 'container'

function messagePreview(message: TrajectoryMessageView): string {
  const value = message.content || message.reasoning || message.name || message.role
  const preview = value.replaceAll(/\s+/g, ' ').trim().slice(0, 120)
  return preview || message.role
}

const MinimapMark = React.memo(function MinimapMark({
  top,
  width,
  current,
  preview
}: {
  top: number
  width: number
  current: boolean
  preview: boolean
}): React.JSX.Element {
  return (
    <span
      className="trajectory-minimap-segment"
      data-current={current ? 'true' : undefined}
      data-preview={preview ? 'true' : undefined}
      style={{ top: `${top}px`, width: `${width}px` }}
    />
  )
})

export function TrajectoryMinimap({
  messages,
  timelineRef,
  timelineId,
  anchors,
  placement
}: {
  messages: TrajectoryMessageView[]
  timelineRef: React.RefObject<HTMLDivElement | null>
  timelineId: string
  anchors: TimelineAnchors
  placement: MinimapPlacement
}): React.JSX.Element {
  const t = useMessages()

  const [current, setCurrent] = React.useState(0)
  const [hovered, setHovered] = React.useState<number | null>(null)
  const [topOffset, setTopOffset] = React.useState<number | null>(null)

  const keyboardIndex = React.useRef<number | null>(null)

  // A layout effect measures the scrollport before the first paint, so the
  // modal rail never shows its 50vh fallback for a frame.
  React.useLayoutEffect(() => {
    keyboardIndex.current = null
    const timeline = timelineRef.current
    if (!timeline) {
      return
    }
    const scroller = scrollParent(timeline)
    const scrollTarget = scroller ?? window
    let frame = 0
    const indices = new Map(messages.map((message, index) => [messageKey(message), index]))
    // Marks span the filtered document. Only mounted rows have real geometry.
    const update = () => {
      frame = 0
      const height = scroller?.clientHeight ?? window.innerHeight
      setTopOffset(Math.max(8, (height - MINIMAP_HEIGHT) / 2))
      const center = (scroller?.getBoundingClientRect().top ?? 0) + height / 2
      const rows = Array.from(
        timeline.querySelectorAll<HTMLElement>('[data-trajectory-message-key]')
      )
      const nearest = nearestSegment(
        rows.map((row) => row.getBoundingClientRect()),
        center
      )
      const key = rows[nearest]?.dataset.trajectoryMessageKey
      if (key) {
        setCurrent(indices.get(key) ?? 0)
      }
    }
    const schedule = () => {
      if (!frame) {
        frame = requestAnimationFrame(update)
      }
    }
    const resetKeyboard = () => {
      keyboardIndex.current = null
    }
    scrollTarget.addEventListener('wheel', resetKeyboard, { passive: true })
    scrollTarget.addEventListener('pointerdown', resetKeyboard)
    const observer = new ResizeObserver(schedule)
    observer.observe(timeline)
    if (scroller) {
      observer.observe(scroller)
    }
    scrollTarget.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    update()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      scrollTarget.removeEventListener('wheel', resetKeyboard)
      scrollTarget.removeEventListener('pointerdown', resetKeyboard)
      scrollTarget.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
    }
  }, [messages, timelineRef])

  const ticks = minimapTicks(messages.length)
  if (messages.length === 0) {
    return (
      <nav
        className={`trajectory-minimap trajectory-minimap-${placement}`}
        aria-label={t('trajectoryMinimap')}
        style={{
          height: MINIMAP_HEIGHT,
          top: topOffset ?? `calc(50vh - ${MINIMAP_HEIGHT / 2}px)`
        }}
      />
    )
  }

  const active = Math.min(current, messages.length - 1)
  const dense = messages.length > MAX_MINIMAP_MARKS
  const buckets = dense ? minimapBuckets(messages.length, ticks) : []
  const currentBucket = dense
    ? buckets.find((bucket) => bucket.start <= active && active <= bucket.end)
    : undefined
  const hoveredIndex = hovered === null ? null : Math.min(hovered, messages.length - 1)
  const hoveredMessage = hoveredIndex === null ? undefined : messages[hoveredIndex]
  const currentMessage = messages[active]
  const currentLabel = currentMessage
    ? `${t(rolePresentation(currentMessage.role).key)}: ${messagePreview(currentMessage)}`
    : undefined

  const indexAt = (clientY: number, rect: DOMRect): number => {
    if (ticks.gap === 0) {
      return 0
    }
    return Math.max(
      0,
      Math.min(messages.length - 1, Math.round((clientY - rect.top - ticks.start) / ticks.gap))
    )
  }

  const navigate = (index: number): void => {
    const message = messages[index]
    if (!message) {
      return
    }
    keyboardIndex.current = index
    const target = anchors.messages.get(message.id)
    if (target) {
      anchors.navigate(target, 'auto')
    }
  }

  return (
    <nav
      className={`trajectory-minimap trajectory-minimap-${placement}`}
      aria-label={t('trajectoryMinimap')}
      style={{
        height: MINIMAP_HEIGHT,
        top: topOffset ?? `calc(50vh - ${MINIMAP_HEIGHT / 2}px)`
      }}
    >
      <div
        className="trajectory-minimap-track"
        role="slider"
        tabIndex={0}
        aria-label={t('trajectoryMinimapPosition')}
        aria-controls={timelineId}
        aria-orientation="vertical"
        aria-valuemin={1}
        aria-valuemax={messages.length}
        aria-valuenow={active + 1}
        aria-valuetext={currentLabel}
        onClick={(event) => {
          navigate(indexAt(event.clientY, event.currentTarget.getBoundingClientRect()))
        }}
        onMouseMove={(event) => {
          setHovered(indexAt(event.clientY, event.currentTarget.getBoundingClientRect()))
        }}
        onMouseLeave={() => setHovered(null)}
        onFocus={() => setHovered(active)}
        onBlur={() => {
          keyboardIndex.current = null
          setHovered(null)
        }}
        onKeyDown={(event) => {
          if (event.key === 'PageUp' || event.key === 'PageDown') {
            // Native paging moves the viewport independently of the last rail target.
            keyboardIndex.current = null
            setHovered(null)
            return
          }
          // Key repeats can arrive before the previous row is mounted.
          const from = keyboardIndex.current ?? active
          const last = messages.length - 1
          let next: number | undefined
          if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
            next = Math.max(0, from - 1)
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
            next = Math.min(last, from + 1)
          } else if (event.key === 'Home') {
            next = 0
          } else if (event.key === 'End') {
            next = last
          } else if (event.key === 'Enter' || event.key === ' ') {
            next = active
          }
          if (next === undefined) {
            return
          }
          event.preventDefault()
          setHovered(next)
          navigate(next)
        }}
      >
        <div className="trajectory-minimap-marks" aria-hidden="true">
          {dense ? (
            <>
              {buckets.map((bucket) => {
                const preview =
                  hoveredIndex !== null &&
                  bucket.start <= hoveredIndex &&
                  hoveredIndex <= bucket.end
                return (
                  <MinimapMark
                    key={`bucket-${bucket.start}`}
                    top={bucket.top}
                    width={minimapMarkWidth(false, preview)}
                    current={false}
                    preview={preview}
                  />
                )
              })}
              {currentMessage && (
                <MinimapMark
                  key="current"
                  top={currentBucket?.top ?? ticks.start + active * ticks.gap}
                  width={minimapMarkWidth(true, false)}
                  current
                  preview={false}
                />
              )}
            </>
          ) : (
            messages.map((message, index) => {
              const preview = index === hoveredIndex
              return (
                <MinimapMark
                  key={messageKey(message)}
                  top={ticks.start + index * ticks.gap}
                  width={minimapMarkWidth(index === active, preview)}
                  current={index === active}
                  preview={preview}
                />
              )
            })
          )}
        </div>
      </div>
      {hoveredMessage && hoveredIndex !== null && (
        <Paper
          withBorder
          p="xs"
          className="trajectory-minimap-preview"
          aria-hidden="true"
          style={{ top: `${ticks.start + hoveredIndex * ticks.gap}px` }}
        >
          <Text size="xs" fw={700}>
            {t(rolePresentation(hoveredMessage.role).key)}
          </Text>
          <Text size="xs" lineClamp={3} c="dimmed">
            {messagePreview(hoveredMessage)}
          </Text>
        </Paper>
      )}
    </nav>
  )
}
