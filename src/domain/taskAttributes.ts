import { classifyDocumentLines } from './documentStructure'
import { addDays, formatTaskTimePrefix, isSingleFileRef, parseTaskLine, taskAttributeTokens, taskDateOffset, taskOrderAttributeMatchesDate } from './editaskText'
import { findHttpUrls } from './httpUrls'

function isInlineRef({ name, value }: { name: string; value: string }): boolean {
  return name === 'ref' && isSingleFileRef(value)
}

export function splitTaskAttributes(line: string, draft = false): { body: string; attributes: readonly string[] } {
  const task = parseTaskLine(line)
  if (!task.date || !task.desc) return { body: line, attributes: [] }

  const start = line.lastIndexOf(task.desc)
  const tokens = taskAttributeTokens(task.desc).filter((token) =>
    !isInlineRef(token) && (!draft || (!token.escapes && isValidAttributeValue(token.name, token.value))))
  const attributes = tokens.filter((token) => !token.escapes).map((token) => token.text)
  let body = line
  for (const token of tokens.reverse()) {
    const from = start + token.from
    if (token.escapes) {
      body = body.slice(0, from - 1) + body.slice(from)
    } else {
      const left = body.slice(0, from)
      const right = body.slice(start + token.to)
      // Preserve the date/weekday boundary if an attribute starts the task name.
      const leadingName = from === start
      const separator = !leadingName && !/\s$/.test(left) && !/^\s/.test(right) && right ? ' ' : ''
      body = leadingName ? left + right.trimStart() : left.trimEnd() + separator + right
    }
  }
  if (attributes.length) body = body.trimEnd() + (parseTaskLine(body).desc ? '' : ' ')
  return { body, attributes }
}

export function serializeTaskLine(body: string, attributes: readonly string[]): string {
  const task = parseTaskLine(body)
  let text = body
  if (task.date && task.desc) {
    const start = text.lastIndexOf(task.desc)
    for (const token of taskAttributeTokens(task.desc).reverse()) {
      if (isInlineRef(token)) continue
      const position = start + token.from
      text = text.slice(0, position) + '\\' + text.slice(position)
    }
  }
  const date = task.date
  const currentAttributes = date ? attributes.filter((token) =>
    !token.startsWith('order:') || taskOrderAttributeMatchesDate(token, date)) : attributes
  return joinTaskAttributes(text, currentAttributes)
}

export function serializeTaskLineWithTimeColumns(body: string, attributes: readonly string[]): string {
  const line = serializeTaskLine(body, attributes)
  const { date, start, end } = parseTaskLine(line)
  return date ? formatTaskTimePrefix(start, end) + line.slice(taskDateOffset(line)) : line
}

export function joinTaskAttributes(body: string, attributes: readonly string[]): string {
  return attributes.length ? `${body.trimEnd()} ${attributes.join(' ')}` : body
}

export function serializeDraftTaskLine(body: string, attributes: readonly string[]): string {
  const draft = splitTaskAttributes(body, true)
  if (!draft.attributes.length) return serializeTaskLine(body, attributes)
  const updated = new Set(draft.attributes.map(matchTaskAttributeName))
  return serializeTaskLine(draft.body, [
    ...attributes.filter((token) => !updated.has(matchTaskAttributeName(token))),
    ...draft.attributes,
  ])
}

export function matchTaskAttributeName(token: string): string {
  const name = token.slice(0, token.indexOf(':')).trim()
  return name === 'r' ? 'ref' : name
}

export function canonicalTaskText(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const kinds = classifyDocumentLines(lines.join('\n'))
  return lines.map((line, index) => {
    if (kinds[index] !== 'content') return line
    const { body, attributes } = splitTaskAttributes(line)
    return serializeTaskLine(body, attributes)
  }).join('\n')
}

const invalidPush = '属性は ref:project、m:30、rep:7 のように入力してください。空の値で削除できます。'
const commandPattern = /(?:^|\s)(rep|days|months|hold|ref|r|overdue|m)\s*:/g

function isValidAttributeValue(key: string, value: string): boolean {
  if (key === 'order') return Number.isSafeInteger(Number(value.split('@')[0]))
  const date = { year: 2099, month: 1, day: 1 }
  const { attrs } = parseTaskLine(`2099/01/01 task ${key}:${value}`)
  switch (key) {
    case 'rep': return attrs.rep !== undefined
    case 'days': return Boolean(attrs.days || attrs.monthDays)
    case 'months': return Boolean(attrs.months)
    case 'hold': return Boolean(attrs.holdDow ||
      (attrs.hold !== undefined && Number.isFinite(addDays(date, attrs.hold).year)))
    case 'overdue': return Number.isSafeInteger(attrs.overdue)
    case 'm': return attrs.estimateMinutes !== undefined
    case 'ref': return Boolean(value && attrs.ref === value)
    default: return false
  }
}

export function pushTaskAttributes(current: readonly string[], input: string): readonly string[] {
  const text = input.trim()
  const urls = findHttpUrls(text)
  const commands = [...text.matchAll(commandPattern)].filter((match) =>
    !urls.some((url) => url.from <= match.index && match.index < url.to))
  if (!commands.length || commands[0].index !== 0) throw new Error(invalidPush)

  let next = [...current]
  for (const [index, command] of commands.entries()) {
    const key = command[1] === 'r' ? 'ref' : command[1]
    const value = text.slice(command.index + command[0].length, commands[index + 1]?.index).trim()
    if (/\s/.test(value)) throw new Error(invalidPush)
    if (value && !isValidAttributeValue(key, value)) throw new Error(`${key}: の値を確認してください。`)
    const existing = next.findIndex((token) => matchTaskAttributeName(token) === key)
    next = next.filter((token) => matchTaskAttributeName(token) !== key)
    if (value) next.splice(existing < 0 ? next.length : existing, 0, `${key}:${value}`)
  }
  return next.length === current.length && next.every((token, index) => token === current[index]) ? current : next
}

export function pushTaskLineAttributes(body: string, attributes: readonly string[], input: string) {
  const inlineRefs = taskAttributeTokens(body).filter((token) => !token.escapes && isInlineRef(token))
  const current = [...inlineRefs.map(({ text }) => text), ...attributes]
  const next = pushTaskAttributes(current, input)
  if (next === current) return { body, attributes }

  const inline = next.filter((token) => isInlineRef({
    name: matchTaskAttributeName(token),
    value: token.slice(token.indexOf(':') + 1),
  }))
  const compact = next.filter((token) => !inline.includes(token))
  if (inline.length === inlineRefs.length && inline.every((text, index) => text === inlineRefs[index].text)) {
    return { body, attributes: compact }
  }

  for (let index = inlineRefs.length - 1; index >= 0; index--) {
    const { from, to } = inlineRefs[index]
    const replacement = inline[index]
    if (replacement) {
      body = body.slice(0, from) + replacement + body.slice(to)
    } else {
      const right = body.slice(to).trimStart()
      body = `${body.slice(0, from).trimEnd()}${right ? ` ${right}` : ''}`
    }
  }
  if (!inlineRefs.length && inline.length) body = joinTaskAttributes(body, inline)
  return { body, attributes: compact }
}
