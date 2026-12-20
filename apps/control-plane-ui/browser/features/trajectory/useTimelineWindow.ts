import { useVirtualizer, useWindowVirtualizer } from '@tanstack/react-virtual'
import React from 'react'

import type { TrajectoryMessageView } from './trajectory-model.js'
import { messageKey, scrollParent } from './trajectory-navigation.js'

export function useTimelineWindow(
  timeline: React.RefObject<HTMLDivElement | null>,
  messages: TrajectoryMessageView[],
  inDialog: boolean,
  force: number
) {
  // Short lists scroll more smoothly without mounting rows on demand.
  const enabled = messages.length >= 100
  const [margin, setMargin] = React.useState(0)
  const getScroller = React.useCallback(
    () => (timeline.current ? (scrollParent(timeline.current) ?? null) : null),
    [timeline]
  )
  const options = {
    count: messages.length,
    getItemKey: React.useCallback((index: number) => messageKey(messages[index]!), [messages]),
    scrollMargin: margin,
    estimateSize: () => 260,
    gap: 12,
    overscan: 5
  }
  const page = useWindowVirtualizer<HTMLDivElement>({ ...options, enabled: enabled && !inDialog })
  const dialog = useVirtualizer<HTMLElement, HTMLDivElement>({
    ...options,
    enabled: enabled && inDialog,
    getScrollElement: getScroller
  })
  const list = inDialog ? dialog : page

  React.useLayoutEffect(() => {
    const node = timeline.current
    if (!enabled || !node) {
      return
    }
    const parent = inDialog ? getScroller() : null
    // The upload editor collapses above the timeline after the first render.
    const measure = () => {
      if (!node.getClientRects().length) {
        return
      }
      const origin = parent
        ? parent.getBoundingClientRect().top + parent.clientTop - parent.scrollTop
        : -window.scrollY
      setMargin(node.getBoundingClientRect().top - origin)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(node.ownerDocument.body)
    if (node.parentElement?.parentElement) {
      observer.observe(node.parentElement.parentElement)
    }
    measure()
    return () => observer.disconnect()
  }, [enabled, timeline, inDialog, getScroller])
  const previousForce = React.useRef(force)
  React.useLayoutEffect(() => {
    if (enabled && previousForce.current !== force) {
      list.measure()
    }
    previousForce.current = force
  }, [list, enabled, force])
  React.useLayoutEffect(() => () => list.cancelScroll(), [list, messages])
  return enabled ? list : undefined
}
