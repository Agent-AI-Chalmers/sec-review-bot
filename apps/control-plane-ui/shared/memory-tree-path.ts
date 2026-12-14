export function isMemoryContentPath(path: string): boolean {
  return (
    path === 'MEMORY.md' ||
    (path.startsWith('topics/') &&
      path.endsWith('.md') &&
      !path.includes('\\') &&
      !path.includes('\0') &&
      path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'))
  )
}
