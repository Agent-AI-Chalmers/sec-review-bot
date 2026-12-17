import React from 'react'

// Keep manual choices across virtual row unmounts.
export const MessageSections = React.createContext<{
  seq: number
  choices: Map<string, boolean>
} | null>(null)

export function useSectionOpen(kind: string, initial: boolean, force: number) {
  const sections = React.useContext(MessageSections)
  const key = `${sections?.seq}:${kind}`
  const choices = sections?.choices
  const [manual, setManual] = React.useState(() => ({ choices, opened: choices?.get(key) }))
  const opened =
    (manual.choices === choices ? manual.opened : choices?.get(key)) ??
    (force === 0 ? initial : force > 0)
  const toggle = () => {
    choices?.set(key, !opened)
    setManual({ choices, opened: !opened })
  }
  return { opened, toggle }
}
