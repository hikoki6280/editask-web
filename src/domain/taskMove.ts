import { classifyDocumentLines } from './documentStructure'

export type PendingTaskMove = { destination: string; line: string; id: number }

export function parseTaskMoveLine(line: string) {
  const text = line.trim()
  const match = /^move([0-9]):\s*(.+)$/.exec(text)
  if (!match) return undefined

  const destination = match[2].trim().replace(/\.txt$/i, '')
  if (!destination) return undefined
  return { key: match[1], destination, from: line.length - line.trimStart().length, length: text.length }
}

export function taskMoveRoutes(text: string): Map<string, string> {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const kinds = classifyDocumentLines(lines.join('\n'))
  const routes = new Map<string, string>()
  lines.forEach((line, index) => {
    if (kinds[index] !== 'memoBody') return
    const route = parseTaskMoveLine(line)
    if (route) routes.set(route.key, route.destination)
  })
  return routes
}

export function taskAppendIndex(lines: readonly string[]): number {
  const kinds = classifyDocumentLines(lines.join('\n'))
  const delimiters = kinds.flatMap((kind, index) => kind === 'memoDelimiter' ? [index] : [])
  // Insert before an unfinished memo so the moved lines remain tasks.
  return delimiters.length % 2 === 1
    ? delimiters[delimiters.length - 1]
    : lines.length - Number(lines.at(-1) === '')
}

export function appendMovedTasks(content: string, lines: string[]): string {
  const newline = content.includes('\r\n') ? '\r\n' : content.includes('\r') ? '\r' : '\n'
  const sourceLines = content.split(/\r\n|\r|\n/)
  const index = taskAppendIndex(sourceLines)
  return sourceLines.slice(0, index).concat(lines, sourceLines.slice(index)).join(newline)
}
