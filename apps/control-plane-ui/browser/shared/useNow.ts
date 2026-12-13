import React from 'react'

/** A low-frequency clock for elapsed times. Pass null to pause it. */
export function useNow(intervalMs: number | null = 30_000): number {
  const [now, setNow] = React.useState(() => Date.now())
  const wasPaused = React.useRef(false)
  React.useEffect(() => {
    if (intervalMs === null) {
      wasPaused.current = true
      return
    }
    const tick = (): void => setNow(Date.now())
    if (wasPaused.current) {
      wasPaused.current = false
      tick()
    }
    const interval = window.setInterval(tick, intervalMs)
    return (): void => {
      window.clearInterval(interval)
    }
  }, [intervalMs])
  return now
}
