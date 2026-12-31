import { splitDocumentRegions } from './documentStructure'
import { classifyDocumentLines } from './documentStructure'
import { findHttpUrls } from './httpUrls'
import { isSeparatorLine } from './separatorLine'
import { parseViewRef } from './viewRef'

type Weekday = '月' | '火' | '水' | '木' | '金' | '土' | '日'

export type TaskAttrs = {
  rep?: number
  days?: Set<Weekday>
  monthDays?: number[]
  months?: number[]
  hold?: number
  holdDow?: Weekday
  ref?: string
  estimateMinutes?: number
  overdue?: number
  order?: { rank: number; date: string }
}

export type Task = {
  date?: DateOnly
  dow?: Weekday
  start?: string
  end?: string
  desc: string
  attrs: TaskAttrs
  raw?: string
}

export type DateOnly = {
  year: number
  month: number
  day: number
}

export type TodayTaskSummary = {
  remaining: number
  completed: number
  estimatedMinutes: number
}

export const DEFAULT_TASK_ESTIMATE_MINUTES = 5

export type SourcedTaskLine = {
  line: string
  source: string
  sourceLineNumber: number
}

const LINE_RE =
  /^(?<prefix>\s*(?:(?<start>\d{2}:\d{2}|-)(?:\s+(?<end>\d{2}:\d{2}|-))?\s+)?)(?<date>\d{4}\/\d{1,2}\/\d{1,2})(?:\s+(?<dow>[月火水木金土日]))?(?:\s+(?<rest>.*?))?\s*$/
export const taskAttributePattern =
  /\b(?:(?<estimate>m)[ \t]*:(?:[ \t]*(?!\w+[ \t]*:)(?<estimateValue>\S+))?|(?<order>order):(?<orderValue>[1-9]\d*@\d{4}\/\d{2}\/\d{2})(?=\s|$)|(?<key>rep|days|months|hold|ref|r|overdue):(?<val>\S+))/g

export function taskAttributeTokens(text: string) {
  const urls = findHttpUrls(text)
  return [...text.matchAll(taskAttributePattern)].flatMap((match) => {
    const from = match.index
    if (urls.some((url) => url.from <= from && from < url.to)) return []
    const escapes = /\\+$/.exec(text.slice(0, from))?.[0].length ?? 0
    const name = match.groups?.estimate ?? match.groups?.order ?? match.groups?.key ?? ''
    return [{
      from, to: from + match[0].length, escapes,
      name: name === 'r' ? 'ref' : name,
      value: match.groups?.estimateValue ?? match.groups?.orderValue ?? match.groups?.val ?? '',
      text: match[0],
    }]
  })
}
const POSITIVE_PRODUCT_RE = /^\d+(?:\*\d+)*$/
const DATE_OFFSET_RE = /(?<y>\d{4})\/(?<m>\d{1,2})\/(?<d>\d{1,2})(?<off>[+-]\d+)/g
const SHORT_N_RE = /^\s*n(?<off>[+-]\d+)?\s+(?<desc>.+)$/
const SHORT_MMDD_RE = /^\s*(?<m>\d{1,2})\/(?<d>\d{1,2})(?:\s+(?<desc>.*))?$/

const WEEKDAYS: Weekday[] = ['日', '月', '火', '水', '木', '金', '土']

export function todayJst(now = new Date()): DateOnly {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value)
  return { year: get('year'), month: get('month'), day: get('day') }
}

function toDate(date: DateOnly): Date {
  return new Date(Date.UTC(date.year, date.month - 1, date.day))
}

function fromDate(date: Date): DateOnly {
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  }
}

export function addDays(date: DateOnly, days: number): DateOnly {
  const next = toDate(date)
  next.setUTCDate(next.getUTCDate() + days)
  return fromDate(next)
}

export function compareDate(a: DateOnly, b: DateOnly): number {
  return toDate(a).getTime() - toDate(b).getTime()
}

function dateOrdinal(date?: DateOnly): number {
  return date ? Math.floor(toDate(date).getTime() / 86400000) : 1_000_000_000
}

export function formatDate(date: DateOnly): string {
  return `${date.year.toString().padStart(4, '0')}/${date.month.toString().padStart(2, '0')}/${date.day
    .toString()
    .padStart(2, '0')}`
}

function parseDate(value: string): DateOnly | undefined {
  const [year, month, day] = value.split('/').map(Number)
  if (!year || !month || !day) return undefined
  const parsed = toDate({ year, month, day })
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== day
  ) {
    return undefined
  }
  return { year, month, day }
}

export function deriveDow(date: DateOnly): Weekday {
  return WEEKDAYS[toDate(date).getUTCDay()]
}

function parseDow(value: string): Weekday | undefined {
  return WEEKDAYS.includes(value as Weekday) ? (value as Weekday) : undefined
}

export function parseEstimateMinutes(value: string): number | undefined {
  if (/^\d+$/.test(value)) {
    const minutes = Number(value)
    return Number.isSafeInteger(minutes) ? minutes : undefined
  }

  const match = /^(?:(?<hours>\d+)h)?(?:(?<minutes>\d+)m)?$/.exec(value)
  if (!match?.groups || (!match.groups.hours && !match.groups.minutes)) return undefined

  const hours = match.groups.hours ? Number(match.groups.hours) : 0
  const minutes = match.groups.minutes ? Number(match.groups.minutes) : 0
  const total = hours * 60 + minutes
  return Number.isSafeInteger(total) ? total : undefined
}

export function formatEstimateMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes}分`
  return `${Math.floor(minutes / 60)}時間${minutes % 60}分`
}

export function formatWorkForecast(estimatedMinutes: number, now = new Date()): string {
  const completion = new Date(now)
  completion.setMinutes(completion.getMinutes() + estimatedMinutes)

  const time = `${completion.getHours().toString().padStart(2, '0')}:${completion
    .getMinutes()
    .toString()
    .padStart(2, '0')}`
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const completionStart = new Date(
    completion.getFullYear(),
    completion.getMonth(),
    completion.getDate(),
  ).getTime()
  const daysLater = Math.round((completionStart - todayStart) / 86_400_000)
  const dayLabel = daysLater === 0 ? '' : daysLater === 1 ? '翌日 ' : `${daysLater}日後 `

  return `${dayLabel}${time} (残り${formatEstimateMinutes(estimatedMinutes)})`
}

export function parseRecurrenceNumberList(value: string, max: number): number[] | undefined {
  if (!/^\d+(?:,\d+)*$/.test(value)) return undefined
  const numbers = [...new Set(value.split(',').map(Number))]
  return numbers.every((number) => number >= 1 && number <= max) ? numbers : undefined
}

export function parseRecurrenceWeekdays(value: string): Set<Weekday> | undefined {
  const days = new Set<Weekday>()
  for (const character of value) {
    const day = parseDow(character)
    if (!day) return undefined
    days.add(day)
  }
  return days.size ? days : undefined
}

function parseAttrs(text: string): TaskAttrs {
  const attrs: TaskAttrs = {}
  for (const { name: key, value: val, escapes } of taskAttributeTokens(text)) {
    if (escapes) continue

    if (key === 'rep') {
      const rep = parsePositiveProduct(val)
      if (rep !== undefined) attrs.rep = rep
    } else if (key === 'days') {
      const monthDays = parseRecurrenceNumberList(val, 31)
      const weekdays = parseRecurrenceWeekdays(val)
      if (monthDays) attrs.monthDays = monthDays
      if (weekdays) attrs.days = weekdays
    } else if (key === 'months') {
      const months = parseRecurrenceNumberList(val, 12)
      if (months) attrs.months = months
    } else if (key === 'hold') {
      if (/^\d+$/.test(val)) {
        attrs.hold = Number(val)
      } else {
        const dow = parseDow(val)
        if (dow) attrs.holdDow = dow
      }
    } else if (key === 'm') {
      attrs.estimateMinutes = parseEstimateMinutes(val)
    } else if (key === 'overdue') {
      const overdue = Number(val)
      if (Number.isInteger(overdue) && overdue >= 1) attrs.overdue = overdue
    } else if (key === 'order') {
      const [rankText, date] = val.split('@')
      const rank = Number(rankText)
      if (Number.isSafeInteger(rank)) attrs.order = { rank, date }
    } else if (key === 'ref') {
      attrs.ref = val
    }
  }
  return attrs
}

function parsePositiveProduct(value: string): number | undefined {
  if (!POSITIVE_PRODUCT_RE.test(value)) return undefined
  let product = 1
  for (const factorText of value.split('*')) {
    const factor = Number(factorText)
    product *= factor
    if (!Number.isSafeInteger(product) || factor < 1) return undefined
  }
  return product
}

export function parseTaskLine(line: string): Task {
  const match = LINE_RE.exec(line)
  const date = match?.groups ? parseDate(match.groups.date) : undefined
  if (!match?.groups || !date) {
    return { desc: line.trim(), attrs: {}, raw: line.replace(/\r?\n$/, '') }
  }

  const start = match.groups.start && match.groups.start !== '-' ? match.groups.start : undefined
  const end = match.groups.end && match.groups.end !== '-' ? match.groups.end : undefined
  const desc = match.groups.rest ?? ''

  return {
    date,
    dow: match.groups.dow ? parseDow(match.groups.dow) : undefined,
    start,
    end,
    desc,
    attrs: parseAttrs(desc),
  }
}

export function taskDateOffset(line: string): number {
  return LINE_RE.exec(line)?.groups?.prefix.length ?? 0
}

export function formatTaskOrderAttribute(date: DateOnly, rank: number): string {
  return `order:${rank}@${formatDate(date)}`
}

export function taskOrderAttributeMatchesDate(attribute: string, date: DateOnly): boolean {
  return attribute.slice(attribute.indexOf('@') + 1) === formatDate(date)
}

export function hasTaskHold(task: Task): boolean {
  return task.attrs.hold !== undefined || task.attrs.holdDow !== undefined
}

export function taskOrderRank(task: Task): number | undefined {
  if (task.end || !task.date || hasTaskHold(task) || task.desc.startsWith('--')) return undefined
  const order = task.attrs.order
  return order?.date === formatDate(task.date) ? order.rank : undefined
}

function taskSortOrder(task: Task): number {
  return !task.end && hasTaskHold(task) ? -Infinity : taskOrderRank(task) ?? Infinity
}

export function formatTaskTimePrefix(start?: string, end?: string): string {
  return `${(start ?? (end ? '-' : '')).padEnd(5, ' ')} ${(end ?? '').padEnd(5, ' ')} `
}

export function withTaskTimePrefix(line: string, prefix?: string): string {
  if (!prefix) return line
  const fields = LINE_RE.exec(line)?.groups
  return fields && !fields.start && !fields.end && parseDate(fields.date) ? prefix + line : line
}

export function formatTaskLine(task: Task): string {
  if (task.raw !== undefined) return task.raw

  const parts = []
  if (task.date) parts.push(formatDate(task.date))
  if (task.dow) parts.push(task.dow)
  const date = task.date
  const desc = date ? descriptionWithout(task.desc, (name, token) =>
    name === 'order' && !taskOrderAttributeMatchesDate(token, date), 'order:') : task.desc.trim()
  if (desc) parts.push(desc)
  const times = formatTaskTimePrefix(task.start, task.end)
  return parts.length ? times + parts.join(' ') : times.slice(0, -1)
}

export type TaskDisplaySection = 'todayDone' | 'todayTodo' | 'futureTodo' | 'pastDone'

// This is the display grouping used by both ordinary files and execution views.
// It intentionally mirrors the date adjustments applied by sortTasks on save.
export function taskDisplaySection(
  line: string,
  today = todayJst(),
): TaskDisplaySection | undefined {
  if (isSeparatorLine(line)) return undefined
  const task = parseTaskLine(line)
  if (task.raw !== undefined || !task.date) return undefined

  const dateCompare = compareDate(task.date, today)
  if (task.end) return dateCompare < 0 ? 'pastDone' : 'todayDone'
  return dateCompare > 0 ? 'futureTodo' : 'todayTodo'
}

function nearestFutureDate(month: number, day: number, today: DateOnly): DateOnly | undefined {
  for (let offset = 0; offset < 5; offset += 1) {
    const candidate = parseDate(
      `${today.year + offset}/${month.toString().padStart(2, '0')}/${day.toString().padStart(2, '0')}`,
    )
    if (candidate && compareDate(candidate, today) >= 0) return candidate
  }
  return undefined
}

function nearestWeekdayDate(today: DateOnly, targetDow: Weekday): DateOnly {
  let current = today
  for (let i = 0; i < 7; i += 1) {
    if (deriveDow(current) === targetDow) return current
    current = addDays(current, 1)
  }
  return today
}

type DocumentTaskLine = { task: Task; sourceLine: number; inheritedFrom?: number }

export function readDocumentTaskLines(text: string, today = todayJst()): DocumentTaskLine[] {
  const lines = text.split(/\r\n|\n|\r/)
  const kinds = classifyDocumentLines(lines.join('\n'))
  const out: DocumentTaskLine[] = []
  let dateSource: { date: DateOnly; sourceLine: number } | undefined

  for (const [index, source] of lines.entries()) {
    if (kinds[index] !== 'content') {
      dateSource = undefined
      continue
    }
    let line = source
    let inheritedFrom: number | undefined
    if (!line.trim()) continue

    line = line.replace(DATE_OFFSET_RE, (...args: unknown[]) => {
      const groups = args.at(-1) as { y: string; m: string; d: string; off: string }
      const base = parseDate(`${groups.y}/${groups.m}/${groups.d}`)
      return base ? formatDate(addDays(base, Number(groups.off))) : String(args[0])
    })

    const stripped = line.trim()
    let converted = false
    const nMatch = SHORT_N_RE.exec(stripped)
    const mmddMatch = SHORT_MMDD_RE.exec(stripped)

    if (nMatch?.groups) {
      const base = nMatch.groups.off ? addDays(today, Number(nMatch.groups.off)) : today
      line = formatTaskLine({ date: base, dow: deriveDow(base), desc: nMatch.groups.desc.trim(), attrs: {} })
      converted = true
    } else if (mmddMatch?.groups?.m && mmddMatch.groups.d) {
      const base = nearestFutureDate(Number(mmddMatch.groups.m), Number(mmddMatch.groups.d), today)
      if (base) {
        line = formatTaskLine({
          date: base,
          dow: deriveDow(base),
          desc: (mmddMatch.groups.desc ?? '').trim(),
          attrs: {},
        })
        converted = true
      }
    }

    if (!converted) {
      const parsed = parseTaskLine(line)
      if (parsed.raw === undefined && parsed.date) {
        line = formatTaskLine({ ...parsed, dow: deriveDow(parsed.date) })
        dateSource = { date: parsed.date, sourceLine: index + 1 }
        out.push({ task: parseTaskLine(line), sourceLine: index + 1 })
        continue
      }
      if (dateSource && !LINE_RE.test(line)) {
        inheritedFrom = dateSource.sourceLine
        line = formatTaskLine({ date: dateSource.date, dow: deriveDow(dateSource.date), desc: stripped, attrs: {} })
      }
    }

    const parsed = parseTaskLine(line)
    if (parsed.date && inheritedFrom === undefined) dateSource = { date: parsed.date, sourceLine: index + 1 }
    out.push({ task: parsed, sourceLine: index + 1, inheritedFrom })
  }

  return out
}

function classifySection(date: DateOnly | undefined, today: DateOnly): number {
  if (!date) return 3
  const compared = compareDate(date, today)
  if (compared === 0) return 0
  return compared > 0 ? 1 : 2
}

function daysBetween(from: DateOnly, to: DateOnly): number {
  return Math.max(0, Math.floor((toDate(to).getTime() - toDate(from).getTime()) / 86_400_000))
}

function descriptionWithout(desc: string, remove: (name: string, token: string) => boolean, ...markers: string[]): string {
  if (!markers.some((marker) => desc.includes(marker))) return desc.trim()
  for (const token of taskAttributeTokens(desc).reverse()) {
    if (!token.escapes && remove(token.name, token.text)) {
      desc = desc.slice(0, token.from).trimEnd() + desc.slice(token.to)
    }
  }
  return desc.trim()
}

export function taskSortText(task: Task): string {
  return task.raw === undefined
    ? descriptionWithout(task.desc, (name) => name === 'overdue' || name === 'order', 'overdue:', 'order:')
    : task.desc.trim()
}

function withOverdue(task: Task, overdue: number | undefined): Task {
  const desc = descriptionWithout(task.desc, (name) => name === 'overdue', 'overdue:')
  const nextDesc = overdue === undefined ? desc : `${desc}${desc ? ' ' : ''}overdue:${overdue}`
  return { ...task, desc: nextDesc, attrs: { ...task.attrs, overdue } }
}

function sortTasks(tasks: Task[], today = todayJst()): Task[] {

  const adjusted = tasks.map((task) => {
    if (task.raw !== undefined) return task
    let base: DateOnly | undefined
    if (task.attrs.hold !== undefined) base = addDays(today, task.attrs.hold)
    else if (task.attrs.holdDow) base = nearestWeekdayDate(today, task.attrs.holdDow)
    return base ? { ...task, date: base, dow: deriveDow(base) } : task
  })

  const promoted = adjusted.map((task) => {
    if (task.raw === undefined && task.date && compareDate(task.date, today) < 0 && !task.end) {
      return withOverdue(
        { ...task, date: today, dow: deriveDow(today) },
        (task.attrs.overdue ?? 0) + daysBetween(task.date, today),
      )
    }
    if (task.raw === undefined && task.date && compareDate(task.date, today) > 0 && task.attrs.overdue) {
      return withOverdue(task, undefined)
    }
    return task
  })

  const normalizedDone = promoted.map((task) => {
    if (task.raw === undefined && task.date && compareDate(task.date, today) > 0 && task.end) {
      return { ...task, date: today, dow: deriveDow(today) }
    }
    return task
  })

  return normalizedDone
    .map((task, index) => ({
      task,
      index,
      sortText: taskSortText(task),
      order: taskSortOrder(task),
    }))
    .sort((a, b) => {
      const sectionA = classifySection(a.task.date, today)
      const sectionB = classifySection(b.task.date, today)
      if (sectionA !== sectionB) return sectionA - sectionB

      const innerA = sectionA === 0 && a.task.end ? 0 : sectionA === 0 ? 1 : 0
      const innerB = sectionB === 0 && b.task.end ? 0 : sectionB === 0 ? 1 : 0
      if (innerA !== innerB) return innerA - innerB

      const dateA = dateOrdinal(a.task.date)
      const dateB = dateOrdinal(b.task.date)
      if (dateA !== dateB) return dateA - dateB

      if (a.order !== b.order) return a.order - b.order
      const descCompare = a.sortText.localeCompare(b.sortText, 'ja')
      if (descCompare !== 0) return descCompare
      return a.index - b.index
    })
    .map(({ task }) => task)
}

function renderTasks(tasks: Task[]): string {
  return tasks.map(formatTaskLine).join('\n')
}

const jstClockFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Tokyo',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

export function currentJstTimeText(now = new Date()): string {
  const parts = jstClockFormat.formatToParts(now)
  const hour = parts.find((part) => part.type === 'hour')?.value ?? '00'
  const minute = parts.find((part) => part.type === 'minute')?.value ?? '00'
  return `${hour}:${minute}`
}

export function formatJstCompletionTime(minutes: number, now: Date): string {
  const [hours, currentMinutes] = currentJstTimeText(now).split(':').map(Number)
  const total = hours * 60 + currentMinutes + minutes
  const days = Math.floor(total / (24 * 60))
  const hour = Math.floor(total / 60) % 24
  const minute = total % 60
  const dayLabel = days === 0 ? '' : days === 1 ? '翌日 ' : `${days}日後 `
  return `${dayLabel}${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

export function remainingTaskEstimateMinutes(task: Task, now = new Date()): number | undefined {
  const estimate = task.attrs.estimateMinutes
  if (estimate === undefined || !task.start || task.end || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(task.start)) {
    return undefined
  }
  const [startHour, startMinute] = task.start.split(':').map(Number)
  const [hour, minute] = currentJstTimeText(now).split(':').map(Number)
  // The text format stores only a clock time. Use its most recent occurrence in JST.
  const minutesPerDay = 24 * 60
  const elapsed = (hour * 60 + minute - (startHour * 60 + startMinute) + minutesPerDay) % minutesPerDay
  return estimate - elapsed
}

export function toggleTaskStartEndLine(line: string, nowText = currentJstTimeText()): string {
  const task = parseTaskLine(line)
  if (task.raw !== undefined) return line

  if (!task.start && !task.end) {
    return formatTaskLine({ ...task, start: nowText })
  }
  if (task.start && !task.end) {
    return formatTaskLine({ ...task, end: nowText })
  }
  return formatTaskLine({ ...task, start: undefined, end: undefined })
}

export function shiftTaskDateLine(
  line: string,
  deltaDays: number,
  today = todayJst(),
): { line: string; changed: boolean } {
  const task = parseTaskLine(line)
  if (task.raw !== undefined || !task.date) return { line, changed: false }

  let nextDate = addDays(task.date, deltaDays)
  if (compareDate(nextDate, today) < 0) nextDate = today
  if (compareDate(nextDate, task.date) === 0) return { line, changed: false }

  const shifted = { ...task, date: nextDate, dow: deriveDow(nextDate), raw: undefined }
  const separator = !task.desc.trim() && /\s$/.test(line) ? ' ' : ''
  return {
    line: `${formatTaskLine(
      compareDate(nextDate, today) > 0 && task.attrs.overdue ? withOverdue(shifted, undefined) : shifted,
    )}${separator}`,
    changed: true,
  }
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function nextDateWithAttrs(base: DateOnly, attrs: TaskAttrs): DateOnly | undefined {
  if (!attrs.rep || attrs.rep < 1) return undefined

  const earliest = addDays(base, attrs.rep)
  if (!Number.isFinite(earliest.year) || earliest.year > 9999) return undefined

  // Include the same month next year in case all of this month's candidates passed.
  for (let offset = 0; offset <= 12; offset += 1) {
    const monthIndex = earliest.month - 1 + offset
    const month = monthIndex % 12 + 1
    const year = earliest.year + Math.floor(monthIndex / 12)
    if (year > 9999) return undefined
    if (attrs.months && !attrs.months.includes(month)) continue

    const firstDay = offset === 0 ? earliest.day : 1
    const lastDay = daysInMonth(year, month)
    const monthDays = attrs.monthDays?.map((day) => Math.min(day, lastDay))
    for (let day = firstDay; day <= lastDay; day += 1) {
      const date = { year, month, day }
      if (monthDays ? monthDays.includes(day) : !attrs.days || attrs.days.has(deriveDow(date))) return date
    }
  }
  return undefined
}

export function nextRecurringDate(line: string): DateOnly | undefined {
  const task = parseTaskLine(line)
  return task.raw === undefined && task.date ? nextDateWithAttrs(task.date, task.attrs) : undefined
}

export function nextRecurringTaskLine(task: Task): string | undefined {
  const date = task.date && nextDateWithAttrs(task.date, task.attrs)
  if (!date) return undefined
  return formatTaskLine({ ...task, date, dow: deriveDow(date), start: undefined, end: undefined })
}

export function formatDateWithWeekday(date: DateOnly): string {
  return `${formatDate(date)} ${deriveDow(date)}`
}

export type ToggleTaskStartEndResult = {
  line: string
  ended: boolean
  nextLine?: string
}

export function toggleTaskStartEndLineWithNext(
  line: string,
  nowText = currentJstTimeText(),
): ToggleTaskStartEndResult {
  const task = parseTaskLine(line)
  if (task.raw !== undefined) return { line, ended: false }

  if (!task.start && !task.end) {
    return { line: formatTaskLine({ ...task, start: nowText }), ended: false }
  }

  if (task.start && !task.end) {
    return {
      line: formatTaskLine({ ...task, end: nowText }),
      ended: true,
      nextLine: nextRecurringTaskLine(task),
    }
  }

  return { line: formatTaskLine({ ...task, start: undefined, end: undefined }), ended: false }
}

export function isCompletedTaskLine(line: string): boolean {
  const task = parseTaskLine(line)
  return Boolean(task.date && task.end)
}

export function isStartedTaskLine(line: string): boolean {
  const task = parseTaskLine(line)
  return task.raw === undefined && Boolean(task.start) && !task.end
}

export function summarizeTodayTasks(text: string, today = todayJst()): TodayTaskSummary {
  let remaining = 0
  let completed = 0
  let estimatedMinutes = 0

  for (const region of splitDocumentRegions(text)) {
    if (region.kind === 'memo') continue

    for (const line of region.text.split(/\r?\n/)) {
      const task = parseTaskLine(line)
      if (task.raw !== undefined || !task.date || compareDate(task.date, today) !== 0) continue
      const separator = isSeparatorLine(line)

      if (task.end) {
        if (!separator) completed += 1
      } else {
        if (!separator) remaining += 1
        const defaultMinutes = !separator && !('estimateMinutes' in task.attrs) ? DEFAULT_TASK_ESTIMATE_MINUTES : 0
        estimatedMinutes += task.attrs.estimateMinutes ?? defaultMinutes
      }
    }
  }

  return { remaining, completed, estimatedMinutes }
}

export function normalizeDocumentText(text: string, today = todayJst()): string {
  return splitDocumentRegions(text)
    .map((region) => {
      if (region.kind === 'memo') return region.text
      if (!region.text.trim()) return ''
      const tasks = readDocumentTaskLines(region.text, today).map(({ task }) => task)
      const sortedText = renderTasks(sortTasks(tasks, today))
      return region.text.match(/[\r\n]$/) && sortedText ? `${sortedText}\n` : sortedText
    })
    .join('')
}

export function getRefValueFromLine(line: string, offset?: number): string | undefined {
  return taskAttributeTokens(line).find(({ name, escapes, from, to }) =>
    name === 'ref' && !escapes && (offset === undefined || (from <= offset && offset < to)),
  )?.value
}

export function isUrlRef(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value.trim())
}

export function isSingleFileRef(value: string): boolean {
  return Boolean(value) && !isUrlRef(value) && !parseViewRef(value)
}

export function aggregateTaskLines(
  files: Array<{ name: string; content: string }>,
  today = todayJst(),
): SourcedTaskLine[] {
  const tasks: Array<SourcedTaskLine & { task: Task; sortText: string; order: number }> = []
  for (const file of files) {
    const lines = file.content.split(/\r\n|\n|\r/)
    const lineKinds = classifyDocumentLines(file.content)
    for (const [index, line] of lines.entries()) {
      if (lineKinds[index] !== 'content') continue
      const task = parseTaskLine(line)
      if (
        task.raw !== undefined ||
        !task.date ||
        (!task.end && compareDate(task.date, today) < 0) ||
        isSeparatorLine(line)
      ) {
        continue
      }
      tasks.push({
        line: formatTaskLine(task), source: file.name, sourceLineNumber: index + 1, task,
        sortText: taskSortText(task), order: taskSortOrder(task),
      })
    }
  }

  return tasks
    .sort((a, b) => {
      // Keep the execution view aligned with the ordinary document order:
      // today's completed tasks, unfinished tasks, then older completed tasks.
      // A completed future task is treated like today's completed task here;
      // normalizing an ordinary document moves it to today as well.
      const section = (task: Task): number => {
        if (!task.end) return 1
        return compareDate(task.date!, today) < 0 ? 2 : 0
      }
      const sectionCompare = section(a.task) - section(b.task)
      if (sectionCompare !== 0) return sectionCompare
      const dateCompare = compareDate(a.task.date!, b.task.date!)
      if (dateCompare !== 0) return dateCompare
      if (a.order !== b.order) return a.order - b.order
      const descCompare = a.sortText.localeCompare(b.sortText, 'ja')
      if (descCompare !== 0) return descCompare
      return a.source.localeCompare(b.source, 'ja')
    })
    .map(({ line, source, sourceLineNumber }) => ({ line, source, sourceLineNumber }))
}

export function replaceSourceTaskLine(content: string, lineNumber: number, line: string, nextLine?: string): string {
  const newline = content.includes('\r\n') ? '\r\n' : content.includes('\r') ? '\r' : '\n'
  const lines = content.split(/\r\n|\n|\r/)
  if (lineNumber < 1 || lineNumber > lines.length) return content
  lines[lineNumber - 1] = line
  if (nextLine) lines.splice(lineNumber, 0, nextLine)
  return lines.join(newline)
}

export function replaceSourceTaskLines(content: string, replacements: ReadonlyMap<number, string>): string {
  const parts = content.split(/(\r\n|\n|\r)/)
  for (const [lineNumber, line] of replacements) {
    const index = (lineNumber - 1) * 2
    if (index >= 0 && index < parts.length) parts[index] = line
  }
  return parts.join('')
}

export function collectFileRefs(text: string): Set<string> {
  const refs = new Set<string>()
  for (const region of splitDocumentRegions(text)) {
    if (region.kind === 'memo') continue
    for (const line of region.text.split(/\r?\n/)) {
      const task = parseTaskLine(line)
      if (!task.date) continue
      for (const { name, value, escapes } of taskAttributeTokens(task.desc)) {
        if (name !== 'ref' || escapes || isUrlRef(value)) continue
        const selectors = parseViewRef(value)
        if (selectors) selectors.forEach((selector) => refs.add(selector))
        else refs.add(value.replace(/\.txt$/i, '') || 'main')
      }
    }
  }
  return refs
}
