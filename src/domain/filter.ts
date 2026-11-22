import { splitDocumentRegions } from './documentStructure'
import { isSeparatorLine } from './separatorLine'

export type FilterParts = {
  parkedText: string
  visibleText: string
  visibleCount: number
}

export type FilterMatcher = (line: string) => boolean

function joinLines(lines: string[]): string {
  return lines.join('\n')
}

function splitLines(text: string): string[] {
  return text.split(/\r\n|\n|\r/)
}

export function joinFilterParts(parkedText: string, visibleText: string): string {
  if (!parkedText) return visibleText
  if (!visibleText) return parkedText
  return `${parkedText}\n${visibleText}`
}

export function splitForFilter(text: string, query: string | FilterMatcher): FilterParts {
  const matcher: FilterMatcher | undefined =
    typeof query === 'function' ? query : query.trim() ? (line) => line.includes(query.trim()) : undefined
  if (!matcher) {
    return {
      parkedText: '',
      visibleText: text,
      visibleCount: text ? text.split(/\r?\n/).length : 0,
    }
  }

  const parked: string[] = []
  const visible: string[] = []

  splitDocumentRegions(text).forEach((region) => {
    const lines = splitLines(region.text).filter((line, index, all) => line !== '' || index < all.length - 1)
    if (region.kind === 'memo') {
      parked.push(...lines)
      return
    }

    lines.forEach((line) => {
      const isSeparator = isSeparatorLine(line)
      const isMatch = matcher(line)

      if (isSeparator || isMatch) {
        visible.push(line)
      } else {
        parked.push(line)
      }
    })
  })

  return {
    parkedText: joinLines(parked),
    visibleText: joinLines(visible),
    visibleCount: visible.length,
  }
}
