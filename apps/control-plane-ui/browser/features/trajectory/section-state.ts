import React from 'react'

// Keep manual choices across virtual row unmounts.
export const MessageSections = React.createContext<{
  seq: number
  choices: Map<string, boolean>
} | null>(null)

export function useSectionOpen(kind: string, initial: boolean, force: number) {
  const sections = React.useContext(MessageSections)
  const key = `${sections?.seq}:${kind}`
  const [opened, setOpened] = React.useState(
    () => sections?.choices.get(key) ?? (force === 0 ? initial : force > 0)
  )
  const previousForce = React.useRef(force)
  React.useEffect(() => {
    if (previousForce.current !== force) {
      previousForce.current = force
      setOpened(force > 0)
    }
  }, [force])
  const toggle = () => {
    sections?.choices.set(key, !opened)
    setOpened(!opened)
  }
  return { opened, toggle }
}
