/** Browser preferences are optional. Components keep their current values in React state. */
export function readPreference(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function writePreference(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Restricted browsing contexts and exhausted quotas can prevent persistence.
  }
}
