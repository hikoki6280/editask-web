import { describe, expect, it } from 'vitest'
import { addCalendarTask, calendarDates, calendarTasksByDay, completeCalendarTask, readCalendarTasks, shiftCalendarMonth } from './calendarTasks'

const today = { year: 2027, month: 1, day: 1 }

describe('calendar dates', () => {
  it('starts on Mondays and handles year boundaries and leap days', () => {
    expect(shiftCalendarMonth({ year: 2026, month: 12 }, 1)).toEqual({ year: 2027, month: 1 })
    expect(shiftCalendarMonth({ year: 2027, month: 1 }, -1)).toEqual({ year: 2026, month: 12 })
    const days = calendarDates({ year: 2028, month: 2 })
    expect(days[0]).toEqual({ year: 2028, month: 1, day: 31 })
    expect(days[1]).toEqual({ year: 2028, month: 2, day: 1 })
    expect(days[29]).toEqual({ year: 2028, month: 2, day: 29 })
    expect(days.at(-1)).toEqual({ year: 2028, month: 3, day: 5 })
    expect(days.length % 7).toBe(0)
  })
})

describe('calendar tasks', () => {
  it('uses saved dates and source lines while omitting memo text and attribute syntax', () => {
    const text = [
      '"""', '2027/01/02 土 Hidden', '"""',
      '2027/01/02 土 -- Separator', 'n+1 r:週次レビュー を確認する m:20 rep:7',
      'Date inherited',
    ].join('\r\n')
    const tasks = readCalendarTasks(text, today)
    expect(tasks.map(({ title, date, sourceLine }) => [title, date.day, sourceLine])).toEqual([
      ['週次レビュー を確認する', 2, 5], ['Date inherited', 2, 6],
    ])
  })

  it('gives pending non-recurring tasks priority and uses the effective recurrence interval', () => {
    const text = [
      '2027/01/02 A annual rep:1 days:2 months:1',
      '2027/01/02 B weekly rep:7',
      '2027/01/02 Z daily rep:1',
      '09:00 09:00 2027/01/02 Done',
      ...Array.from({ length: 11 }, (_, index) => `2027/01/02 Normal ${String(index + 1).padStart(2, '0')}`),
    ].join('\n')
    const tasks = calendarTasksByDay(readCalendarTasks(text, today), calendarDates(today), today).get('2027/01/02') ?? []
    expect(tasks).toHaveLength(15)
    expect(tasks[0]?.title).toBe('Normal 01')
    expect(tasks.slice(11).map(({ title }) => title)).toEqual(['Z daily', 'B weekly', 'A annual', 'Done'])
    expect(tasks.at(-1)?.done).toBe(true)
  })

  it('projects only the visible dates from unfinished tasks and prefers saved instances', () => {
    const text = [
      '2026/12/28 Weekly rep:1 days:月', '2027/01/04 Weekly rep:1 days:月',
      '09:00 09:00 2027/01/02 Finished rep:1',
    ].join('\n')
    const tasks = readCalendarTasks(text, today)
    const dates = calendarDates(today)
    const group = calendarTasksByDay(tasks, dates, today)
    expect([...group.keys()].sort()).toEqual(['2026/12/28', '2027/01/02', '2027/01/04', '2027/01/11', '2027/01/18', '2027/01/25'])
    expect(group.get('2027/01/04')).toMatchObject([{ title: 'Weekly', sourceLine: 2 }])
    expect(group.get('2027/01/11')).toHaveLength(1)
    expect(group.get('2027/01/11')?.[0]?.sourceLine).toBeUndefined()
    expect([...calendarTasksByDay(tasks, calendarDates({ year: 2027, month: 2 }), today).keys()])
      .toEqual(['2027/02/01', '2027/02/08', '2027/02/15', '2027/02/22'])

    const withoutForecasts = calendarTasksByDay(tasks, dates, today, false)
    expect([...withoutForecasts.keys()].sort()).toEqual(['2026/12/28', '2027/01/02', '2027/01/04'])
    expect(withoutForecasts.get('2027/01/02')).toMatchObject([{ title: 'Finished', done: true }])
    expect(withoutForecasts.get('2027/01/04')).toMatchObject([{ title: 'Weekly', sourceLine: 2 }])
  })

  it('shows saved tasks and predictions in adjacent months without mixing up matching day numbers', () => {
    const month = { year: 2028, month: 2 }
    const now = { ...month, day: 1 }
    const content = [
      '09:00 09:30 2028/01/31 Previous month', '2028/02/01 Current month',
      '2028/02/28 Routine rep:2', '2028/03/01 Routine rep:2', '2028/03/06 Beyond the visible days',
    ].join('\n')
    const group = calendarTasksByDay(readCalendarTasks(content, now), calendarDates(month), now)
    expect(group.get('2028/01/31')).toMatchObject([{ title: 'Previous month', done: true }])
    expect(group.get('2028/02/01')).toMatchObject([{ title: 'Current month' }])
    expect(group.get('2028/03/01')).toMatchObject([{ title: 'Routine', sourceLine: 4 }])
    expect(group.get('2028/03/01')).toHaveLength(1)
    expect(group.get('2028/03/05')).toHaveLength(1)
    expect(group.get('2028/03/05')?.[0].sourceLine).toBeUndefined()
    expect(group.has('2028/03/06')).toBe(false)
  })

  it('adds a task to the selected date and keeps it outside an unfinished memo', () => {
    const text = '2027/01/01 Existing\n"""\nMemo'
    expect(addCalendarTask(text, { year: 2026, month: 12, day: 31 }, '  Read notes  '))
      .toBe('2027/01/01 Existing\n            2026/12/31 木 Read notes\n"""\nMemo')
    expect(addCalendarTask(text, today, '   ')).toBeUndefined()
  })

  it('records both times and the completion date in JST, keeping the scheduled recurrence', () => {
    const text = '08:00       2027/02/01 月 Review m:20 rep:7\n2027/02/02 Next task'
    const now = new Date('2026-12-31T16:05:00Z')
    const completed = completeCalendarTask(text, 1, now)
    expect(completed).toBe([
      '01:05 01:05 2027/01/01 金 Review m:20 rep:7',
      '            2027/02/08 月 Review m:20 rep:7', '2027/02/02 Next task',
    ].join('\n'))
    expect(completeCalendarTask(completed!, 1, now)).toBeUndefined()
  })

  it('uses today for overdue recurrence and skips a next occurrence already saved', () => {
    const now = new Date('2026-12-31T23:10:00Z')
    const text = '2026/12/29 Daily rep:1'
    expect(completeCalendarTask(text, 1, now))
      .toBe('08:10 08:10 2027/01/01 金 Daily rep:1\n            2027/01/02 土 Daily rep:1')
    expect(completeCalendarTask(`${text}\n2027/01/02 Daily rep:1`, 1, now))
      .toBe('08:10 08:10 2027/01/01 金 Daily rep:1\n2027/01/02 Daily rep:1')
  })

  it('keeps the date of a following task that inherited it from the completed one', () => {
    const text = '2027/02/01 月 Review rep:7\nInherited\nAlso inherited'
    const now = new Date('2026-12-31T23:10:00Z')
    const result = completeCalendarTask(text, 1, now)!
    expect(readCalendarTasks(result, today).map(({ title, date }) => [title, date.month, date.day])).toEqual([
      ['Review', 1, 1], ['Review', 2, 8], ['Inherited', 2, 1], ['Also inherited', 2, 1],
    ])
  })
})
