import type { TrajectoryMessageView } from './trajectory-model.js'

// Message IDs only identify a record within one trajectory. A hidden Viewer
// and the Memory dialog can have the same recording mounted simultaneously.
export function timelineAnchors(timelineId: string, visible: TrajectoryMessageView[]) {
  const messages = new Map<string, string>()
  const calls = new Map<string, string>()
  for (const message of visible) {
    messages.set(message.id, `${timelineId}-message-${message.seq}`)
    for (const call of message.toolCalls) {
      calls.set(call.anchorId, `${timelineId}-${call.anchorId}`)
    }
  }
  return { messages, calls }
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
