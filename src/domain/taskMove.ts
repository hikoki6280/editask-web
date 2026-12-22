import { classifyDocumentLines } from './documentStructure'

export type PendingTaskMove = { destination: string; line: string }

export function taskMoveRoutes(text: string): Map<string, string> {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const kinds = classifyDocumentLines(lines.join('\n'))
  const routes = new Map<string, string>()
  lines.forEach((line, index) => {
    if (kinds[index] !== 'memoBody') return
    const match = /^\s*move([0-9]):\s*(.+?)\s*$/.exec(line)
    const destination = match?.[2].trim().replace(/\.txt$/i, '')
    if (match && destination) routes.set(match[1], destination)
  })
  return routes
}

export function appendMovedTasks(content: string, lines: string[]): string {
  const newline = content.includes('\r\n') ? '\r\n' : content.includes('\r') ? '\r' : '\n'
  const sourceLines = content.split(/\r\n|\r|\n/)
  const kinds = classifyDocumentLines(sourceLines.join('\n'))
  const delimiters = kinds.flatMap((kind, index) => kind === 'memoDelimiter' ? [index] : [])
  // Insert before an unfinished memo so the moved lines remain tasks.
  const insertAt = delimiters.length % 2 === 1
    ? delimiters[delimiters.length - 1]
    : sourceLines.length - Number(sourceLines.at(-1) === '')
  sourceLines.splice(insertAt, 0, ...lines)
  return sourceLines.join(newline)
}
