import {
  addDays, compareDate, currentJstTimeText, deriveDow, formatDate, formatTaskLine, isSingleFileRef,
  nextDateWithAttrs, nextRecurringTaskLine, parseTaskLine, readDocumentTaskLines, replaceSourceTaskLine, taskAttributeTokens, todayJst,
  type DateOnly, type TaskAttrs,
} from './editaskText'
import { appendMovedTasks } from './taskMove'

export type CalendarMonth = Pick<DateOnly, 'year' | 'month'>

export const calendarWeekdays = ['月', '火', '水', '木', '金', '土', '日'] as const
const millisecondsPerDay = 86_400_000

export function shiftCalendarMonth({ year, month }: CalendarMonth, offset: number): CalendarMonth {
  const index = year * 12 + month - 1 + offset
  return { year: Math.floor(index / 12), month: index % 12 + 1 }
}

export function calendarDates(month: CalendarMonth): (DateOnly | null)[] {
  const first = { ...month, day: 1 }
  const nextMonth = { ...shiftCalendarMonth(month, 1), day: 1 }
  const offset = calendarWeekdays.indexOf(deriveDow(first))
  const count = addDays(nextMonth, -1).day
  const slots = Math.ceil((offset + count) / 7) * 7
  return Array.from({ length: slots }, (_, index) => {
    const date = addDays(first, index - offset)
    return date.year >= 100 && date.year <= 9999 ? date : null
  })
}

export type CalendarTask = {
  key: string
  title: string
  done: boolean
  recurring: boolean
  sourceLine?: number
}

type RankedTask = CalendarTask & { interval: number }

function calendarTitle(desc: string): string {
  let title = desc
  for (const { from, to, escapes, name, value } of taskAttributeTokens(desc).reverse()) {
    if (escapes) title = title.slice(0, from - 1) + title.slice(from)
    else if (name === 'ref' && isSingleFileRef(value)) title = title.slice(0, from) + value + title.slice(to)
    else title = title.slice(0, from).trimEnd() + title.slice(to)
  }
  return title.trim()
}

function recurrenceKey(date: DateOnly, title: string, attrs: TaskAttrs): string {
  const { rep, days, monthDays, months } = attrs
  return JSON.stringify([
    formatDate(date), title, rep, [...(days ?? [])].sort(),
    [...(monthDays ?? [])].sort((a, b) => a - b), [...(months ?? [])].sort((a, b) => a - b),
  ])
}

export function readCalendarTasks(content: string, today = todayJst()) {
  return readDocumentTaskLines(content, today).flatMap(({ task, sourceLine, inheritedFrom }) => {
    if (!task.date || !task.desc || task.desc.startsWith('--')) return []
    return [{ ...task, date: task.date, sourceLine, inheritedFrom, title: calendarTitle(task.desc) }]
  })
}

function firstPrediction(date: DateOnly, attrs: TaskAttrs, from: DateOnly): DateOnly | undefined {
  if (attrs.rep && !attrs.days && !attrs.monthDays && !attrs.months) {
    const days = compareDate(from, date) / millisecondsPerDay
    const first = addDays(date, Math.max(1, Math.ceil(days / attrs.rep)) * attrs.rep)
    return Number.isFinite(first.year) && first.year <= 9999 ? first : undefined
  }
  let next = nextDateWithAttrs(date, attrs)
  while (next && compareDate(next, from) < 0) next = nextDateWithAttrs(next, attrs)
  return next
}

function recurrenceInterval(date: DateOnly, next: DateOnly | undefined): number {
  return next ? compareDate(next, date) / millisecondsPerDay : Infinity
}

export function calendarTasksByDay(
  tasks: ReturnType<typeof readCalendarTasks>, dates: readonly (DateOnly | null)[],
  today = todayJst(), showRoutineForecasts = true,
): Map<string, CalendarTask[]> {
  const byDay = new Map<string, RankedTask[]>()
  const first = dates.find((date) => date !== null)
  const last = dates.findLast((date) => date !== null)
  if (!first || !last) return byDay

  const firstForecast = compareDate(today, first) > 0 ? today : first
  const occurrences = new Set<string>()
  const add = (date: DateOnly, task: RankedTask) => {
    const key = formatDate(date)
    const list = byDay.get(key)
    if (list) list.push(task)
    else byDay.set(key, [task])
  }

  for (const { date, sourceLine, title, attrs, end: completion } of tasks) {
    if (compareDate(date, first) < 0 || compareDate(date, last) > 0) continue
    if (showRoutineForecasts && attrs.rep) occurrences.add(recurrenceKey(date, title, attrs))
    add(date, {
      key: `saved:${sourceLine}`, title: title || '無題のタスク', sourceLine,
      done: Boolean(completion), recurring: Boolean(attrs.rep),
      interval: recurrenceInterval(date, nextDateWithAttrs(date, attrs)),
    })
  }

  if (showRoutineForecasts && compareDate(firstForecast, last) <= 0) {
    for (const { date, title, attrs, end: completion } of tasks) {
      if (completion || !attrs.rep || compareDate(date, last) >= 0) continue
      let next = firstPrediction(date, attrs, firstForecast)
      while (next && compareDate(next, last) <= 0) {
        const key = recurrenceKey(next, title, attrs)
        const after = nextDateWithAttrs(next, attrs)
        if (!occurrences.has(key)) {
          add(next, {
            key, title: title || '無題のタスク', done: false, recurring: true, interval: recurrenceInterval(next, after),
          })
          occurrences.add(key)
        }
        next = after
      }
    }
  }

  for (const list of byDay.values()) {
    list.sort((a, b) => Number(a.done) - Number(b.done) || Number(a.recurring) - Number(b.recurring) ||
      a.interval - b.interval || a.title.localeCompare(b.title, 'ja'))
  }
  return byDay
}

export function addCalendarTask(content: string, date: DateOnly, name: string): string | undefined {
  const desc = name.trim().replace(/\r\n?|\n/g, ' ')
  if (!desc || desc.startsWith('--')) return undefined
  const line = formatTaskLine({ date, dow: deriveDow(date), desc, attrs: {} })
  return appendMovedTasks(content, [line])
}

export function completeCalendarTask(content: string, sourceLine: number, now = new Date()): string | undefined {
  const today = todayJst(now)
  const tasks = readCalendarTasks(content, today)
  const task = tasks.find((item) => item.sourceLine === sourceLine)
  if (!task || task.end) return undefined
  const time = currentJstTimeText(now)
  const line = formatTaskLine({ ...task, date: today, dow: deriveDow(today), start: time, end: time })
  const baseDate = compareDate(task.date, today) < 0 ? today : task.date
  let nextLine = nextRecurringTaskLine({ ...task, date: baseDate })
  if (nextLine) {
    const { date } = parseTaskLine(nextLine)
    const key = date && recurrenceKey(date, task.title, task.attrs)
    if (tasks.some((item) => recurrenceKey(item.date, item.title, item.attrs) === key)) nextLine = undefined
  }
  if (nextLine || compareDate(task.date, today) !== 0) {
    const dateSource = task.inheritedFrom ?? sourceLine
    const dependent = tasks.find((item) => item.sourceLine > sourceLine && item.inheritedFrom === dateSource)
    if (dependent) {
      // Keep later undated rows on the original date after this line changes or inserts a recurrence.
      const parts = content.split(/(\r\n|\n|\r)/)
      parts[(dependent.sourceLine - 1) * 2] = formatTaskLine(dependent)
      content = parts.join('')
    }
  }
  return replaceSourceTaskLine(content, sourceLine, line, nextLine)
}
