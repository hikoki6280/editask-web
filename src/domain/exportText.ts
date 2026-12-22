import { classifyDocumentLines } from './documentStructure'
import { parseTaskLine, taskAttributePattern, todayJst } from './editaskText'
import { findHttpUrls } from './httpUrls'
import { isSeparatorLine } from './separatorLine'

export type ExportOptions = {
  omitAttributes: boolean
  namesOnly: boolean
  todayOnly: boolean
  doneOnly: boolean
}

function stripAttributes(text: string): string {
  const urls = findHttpUrls(text)
  let result = ''
  let from = 0
  for (const match of text.matchAll(taskAttributePattern)) {
    if (urls.some((url) => match.index >= url.from && match.index < url.to)) continue
    result += text.slice(from, match.index).trimEnd()
    from = match.index + match[0].length
  }
  return (result + text.slice(from)).trimEnd()
}

export function buildExportText(text: string, options: ExportOptions, today = todayJst()): string {
  const { omitAttributes, namesOnly, todayOnly, doneOnly } = options
  if (!omitAttributes && !namesOnly && !todayOnly && !doneOnly) return text

  const lines = text.split(/\r\n|\r|\n/)
  const kinds = classifyDocumentLines(lines.join('\n'))
  const tasksOnly = namesOnly || todayOnly || doneOnly
  return lines.flatMap((line, index) => {
    if (kinds[index] !== 'content') return tasksOnly ? [] : [line]

    const { date, end, desc } = parseTaskLine(line)
    const separator = isSeparatorLine(line)
    if (tasksOnly && (!date || separator)) return []
    if (todayOnly && (date?.year !== today.year || date.month !== today.month || date.day !== today.day)) return []
    if (doneOnly && !end) return []

    if (namesOnly) {
      const name = stripAttributes(desc).trim()
      return name ? [name] : []
    }
    if (omitAttributes && date && desc) {
      return [(line.slice(0, line.lastIndexOf(desc)) + stripAttributes(desc)).trimEnd()]
    }
    if (omitAttributes) return [stripAttributes(line)]
    return [line]
  }).join('\n')
}
