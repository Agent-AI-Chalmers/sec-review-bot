import type { TrajectoryMessageView } from './trajectory-model.js'

// Message IDs only identify a record within one trajectory. A hidden Viewer
// and the Memory dialog can have the same recording mounted simultaneously.
export function timelineAnchors(
  timelineId: string,
  visible: TrajectoryMessageView[],
  jump?: (index: number, onCallReady?: () => void) => void
) {
  const messages = new Map<string, string>()
  const calls = new Map<string, string>()
  const indices = new Map<string, { index: number; call: boolean }>()
  for (const [index, message] of visible.entries()) {
    const id = `${timelineId}-message-${message.seq}`
    messages.set(message.id, id)
    indices.set(id, { index, call: false })
    for (const call of message.toolCalls) {
      const callId = `${timelineId}-${call.anchorId}`
      calls.set(call.anchorId, callId)
      indices.set(callId, { index, call: true })
    }
  }
  return {
    messages,
    calls,
    navigate: (id: string, behavior?: ScrollBehavior) => {
      const target = indices.get(id)
      if (!jump || !target) {
        scrollToTrajectoryElement(id, behavior)
        return
      }
      // Tool calls can be deep inside the row. Wait for its actual layout.
      jump(target.index, target.call ? () => scrollToTrajectoryElement(id, 'instant') : undefined)
    }
  }
}

export type TimelineAnchors = ReturnType<typeof timelineAnchors>

export function scrollToTrajectoryElement(id: string, behavior?: ScrollBehavior): void {
  const target = document.getElementById(id)
  // A collapsed tool list still has a visible parent message.
  const visible = target?.getClientRects().length ? target : target?.closest('.trajectory-message')
  visible?.scrollIntoView({
    behavior:
      behavior ??
      (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'),
    block: 'center'
  })
}

export function messageKey(message: TrajectoryMessageView): string {
  return `${message.seq}:${message.id}:${message.role}`
}

export function scrollParent(element: HTMLElement): HTMLElement | undefined {
  let ancestor = element.parentElement
  while (ancestor) {
    const style = getComputedStyle(ancestor)
    if (/(auto|scroll)/.test(style.overflowY)) {
      return ancestor
    }
    ancestor = ancestor.parentElement
  }
  return undefined
}
