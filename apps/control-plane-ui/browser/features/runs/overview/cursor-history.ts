// Review Runs only returns a next cursor. Remember the previous cursor for each
// visited page so a trip to a run detail and back preserves Previous.
const CURSOR_PARENTS_KEY = 'runs:cursor-parents'
const MAX_CURSOR_PARENTS = 256

// An empty parent leads to page one. A missing parent ends the known history.
type CursorParents = Readonly<Record<string, string | undefined>>

function cursorKey(scope: string, cursor: string) {
  return JSON.stringify([scope, cursor])
}

export function loadCursorParents(): CursorParents {
  try {
    const stored: unknown = JSON.parse(window.sessionStorage.getItem(CURSOR_PARENTS_KEY) ?? '{}')
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) {
      return {}
    }
    return Object.fromEntries(
      Object.entries(stored)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        .slice(-MAX_CURSOR_PARENTS)
    )
  } catch {
    return {}
  }
}

export function saveCursorParents(parents: CursorParents): void {
  try {
    window.sessionStorage.setItem(CURSOR_PARENTS_KEY, JSON.stringify(parents))
  } catch {
    // Navigation still works in memory when storage is unavailable or full.
  }
}

/** Walk from the current page back to the first page or the start of a shared link. */
export function cursorTrail(parents: CursorParents, scope: string, cursor: string): string[] {
  const trail = new Set<string>()
  let current: string | undefined = cursor
  while (current !== undefined) {
    if (trail.has(current)) {
      // Discard a loop left in session storage by an earlier visit.
      return [cursor]
    }
    trail.add(current)
    current = current ? parents[cursorKey(scope, current)] : undefined
  }
  return [...trail]
}

export function rememberNextPage(
  parents: CursorParents,
  scope: string,
  trail: string[],
  target: string
): CursorParents {
  const chain = new Map<string, string>()
  let child = target
  for (const parent of trail) {
    chain.set(cursorKey(scope, child), parent)
    child = parent
  }

  // Keep the active chain newest, with its nearest pages last, when trimming history.
  const first = cursorKey(scope, child)
  const older = Object.entries(parents).filter(([key]) => key !== first && !chain.has(key))
  return Object.fromEntries([...older, ...Array.from(chain).reverse()].slice(-MAX_CURSOR_PARENTS))
}
