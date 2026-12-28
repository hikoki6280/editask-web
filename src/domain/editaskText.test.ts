import { describe, expect, it } from 'vitest'
import {
  aggregateTaskLines,
  collectFileRefs,
  formatEstimateMinutes,
  formatWorkForecast,
  getRefValueFromLine,
  isCompletedTaskLine,
  isStartedTaskLine,
  nextRecurringDate,
  normalizeDocumentText,
  parseEstimateMinutes,
  parseTaskLine,
  remainingTaskEstimateMinutes,
  replaceSourceTaskLine,
  shiftTaskDateLine,
  summarizeTodayTasks,
  taskDisplaySection,
  toggleTaskStartEndLine,
  toggleTaskStartEndLineWithNext,
} from './editaskText'

const MON = '\u6708'
const TUE = '\u706b'
const THU = '\u6728'
const FRI = '\u91d1'
const SAT = '\u571f'
const WED = '\u6c34'

describe('toggleTaskStartEndLine', () => {
  it('cycles start, end, and clear for a task line', () => {
    const initial = `            2026/06/25 ${THU} task`
    const started = toggleTaskStartEndLine(initial, '09:10')
    const ended = toggleTaskStartEndLine(started, '10:20')
    const cleared = toggleTaskStartEndLine(ended, '11:30')

    expect(started).toContain('09:10')
    expect(started).not.toContain('10:20')
    expect(ended).toContain('09:10 10:20')
    expect(cleared).toBe(initial)
  })
})

describe('isCompletedTaskLine', () => {
  it('uses the end time regardless of the task date', () => {
    expect(isCompletedTaskLine(`09:10 10:20 2026/06/25 ${THU} task`)).toBe(true)
    expect(isCompletedTaskLine(`09:10 10:20 2099/01/01 ${THU} task`)).toBe(true)
    expect(isCompletedTaskLine(`09:10       2099/01/01 ${THU} task`)).toBe(false)
  })
})

describe('isStartedTaskLine', () => {
  it('detects a started task without an end time', () => {
    expect(isStartedTaskLine(`09:10       2026/06/26 ${FRI} task`)).toBe(true)
    expect(isStartedTaskLine(`09:10 10:20 2026/06/26 ${FRI} task`)).toBe(false)
    expect(isStartedTaskLine(`            2026/06/26 ${FRI} task`)).toBe(false)
  })
})

describe('shiftTaskDateLine', () => {
  it('moves an unpadded date before the document has been saved', () => {
    const today = { year: 2027, month: 1, day: 1 }
    expect(shiftTaskDateLine('09:10       2027/1/3 task m:30', 1, today)).toEqual({
      line: '09:10       2027/01/04 月 task m:30',
      changed: true,
    })
  })

  it('moves a task date and updates the weekday', () => {
    const result = shiftTaskDateLine(`            2026/06/25 ${THU} task`, 1, {
      year: 2026,
      month: 6,
      day: 25,
    })

    expect(result.changed).toBe(true)
    expect(result.line).toContain(`2026/06/26 ${FRI}`)
  })

  it('does not move a task date before today', () => {
    const result = shiftTaskDateLine(`            2026/06/26 ${FRI} task`, -1, {
      year: 2026,
      month: 6,
      day: 26,
    })

    expect(result.changed).toBe(false)
    expect(result.line).toContain(`2026/06/26 ${FRI}`)
  })
})

describe('summarizeTodayTasks', () => {
  it('counts today remaining tasks excluding separators and memo blocks', () => {
    const summary = summarizeTodayTasks(
      [
        `            2026/06/26 ${FRI} task`,
        `09:10 10:20 2026/06/26 ${FRI} done`,
        `            2026/06/26 ${FRI} -- section`,
        `            2026/06/27 ${SAT} future`,
        '"""',
        `            2026/06/26 ${FRI} memo task`,
        '"""',
      ].join('\n'),
      { year: 2026, month: 6, day: 26 },
    )

    expect(summary).toEqual({ remaining: 1, completed: 1, estimatedMinutes: 5 })
  })

  it('sums valid m estimates for today remaining tasks', () => {
    const summary = summarizeTodayTasks(
      [
        '            2026/06/26 task m:10m',
        '            2026/06/26 task m:2h',
        '            2026/06/26 task m:2h10m',
        '            2026/06/26 task m:70m',
        '            2026/06/26 task m:1h70m',
        '            2026/06/26 task m:30',
        '            2026/06/26 task m : 30',
        '            2026/06/26 task m:0',
        '            2026/06/26 task m: overdue:2',
        '            2026/06/26 task m:abc',
        '09:10 10:20 2026/06/26 done m:10m',
        '            2026/06/27 future m:10m',
        '"""',
        '            2026/06/26 memo m:10m',
        '"""',
      ].join('\n'),
      { year: 2026, month: 6, day: 26 },
    )

    expect(summary.estimatedMinutes).toBe(10 + 120 + 130 + 70 + 130 + 30 + 30)
  })
})

describe('parseEstimateMinutes', () => {
  it('parses supported estimate formats', () => {
    expect(parseEstimateMinutes('0m')).toBe(0)
    expect(parseEstimateMinutes('0h10m')).toBe(10)
    expect(parseEstimateMinutes('2h0m')).toBe(120)
    expect(parseEstimateMinutes('70m')).toBe(70)
    expect(parseEstimateMinutes('1h70m')).toBe(130)
  })

  it('rejects unsupported estimate formats', () => {
    expect(parseEstimateMinutes('h10m')).toBeUndefined()
    expect(parseEstimateMinutes('2.5h')).toBeUndefined()
    expect(parseEstimateMinutes('abc')).toBeUndefined()
  })
})

describe('taskDisplaySection', () => {
  it('groups lines as today done, today todo, future todo, and past done', () => {
    const today = { year: 2026, month: 6, day: 26 }
    expect(taskDisplaySection(`09:10 10:20 2026/06/26 ${FRI} done`, today)).toBe('todayDone')
    expect(taskDisplaySection(`            2026/06/26 ${FRI} todo`, today)).toBe('todayTodo')
    expect(taskDisplaySection(`            2026/06/27 ${SAT} later`, today)).toBe('futureTodo')
    expect(taskDisplaySection(`09:10 10:20 2026/06/25 ${THU} old done`, today)).toBe('pastDone')
  })

  it('uses the save-time grouping for past todos and future done tasks', () => {
    const today = { year: 2026, month: 6, day: 26 }
    expect(taskDisplaySection(`            2026/06/25 ${THU} overdue`, today)).toBe('todayTodo')
    expect(taskDisplaySection(`09:10 10:20 2026/06/27 ${SAT} early done`, today)).toBe('todayDone')
    expect(taskDisplaySection(`            2026/06/26 ${FRI} -- divider`, today)).toBeUndefined()
  })
})

describe('getRefValueFromLine', () => {
  it('opens the reference at the cursor and skips escaped references and URL contents', () => {
    const line = 'Open \\r:literal https://example.com/r:guide r:週次レビュー then ref:next'
    expect(getRefValueFromLine(line)).toBe('週次レビュー')
    expect(getRefValueFromLine(line, line.indexOf('next'))).toBe('next')
    expect(getRefValueFromLine(line, line.indexOf('literal'))).toBeUndefined()
    expect(getRefValueFromLine(line, line.indexOf('guide'))).toBeUndefined()
  })
})

describe('collectFileRefs', () => {
  it('collects local refs and excludes URLs and memo blocks', () => {
    const refs = collectFileRefs(
      [
        '            2026/06/26 task r:projectA ref:https://example.com',
        '            2026/06/26 task ref:projectB.txt',
        '            2026/06/26 task ref:https://example.com',
        '"""',
        '            2026/06/26 memo r:hidden',
        '"""',
      ].join('\n'),
    )

    expect(refs).toEqual(new Set(['projectA', 'projectB']))
  })
})

describe('aggregateTaskLines', () => {
  it('sorts tasks across sources lexically without using the overdue attribute', () => {
    const tasks = aggregateTaskLines([
      { name: 'a', content: `2026/06/26 ${FRI} alpha details overdue:10` },
      { name: 'b', content: `2026/06/26 ${FRI} alpha overdue:3` },
      { name: 'c', content: `2026/06/26 ${FRI} beta` },
    ], { year: 2026, month: 6, day: 26 })

    expect(tasks.map(({ source }) => source)).toEqual(['b', 'a', 'c'])
  })

  it('sorts today\'s done tasks, todos, then older done tasks and preserves their source', () => {
    const tasks = aggregateTaskLines([
      { name: 'home/b', content: `            2026/06/27 ${SAT} later` },
      {
        name: 'home/a',
        content: [
          `10:00 10:30 2026/06/25 ${THU} past done`,
          `10:00 10:30 2026/06/26 ${FRI} done`,
          `            2026/06/26 ${FRI} earlier`,
          `            2026/06/26 ${FRI} -- section`,
        ].join('\n'),
      },
    ], { year: 2026, month: 6, day: 26 })

    expect(tasks).toEqual([
      { line: `10:00 10:30 2026/06/26 ${FRI} done`, source: 'home/a', sourceLineNumber: 2 },
      { line: `            2026/06/26 ${FRI} earlier`, source: 'home/a', sourceLineNumber: 3 },
      { line: `            2026/06/27 ${SAT} later`, source: 'home/b', sourceLineNumber: 1 },
      { line: `10:00 10:30 2026/06/25 ${THU} past done`, source: 'home/a', sourceLineNumber: 1 },
    ])
  })
})

describe('formatEstimateMinutes', () => {
  it('formats estimate minutes for the status bar', () => {
    expect(formatEstimateMinutes(0)).toBe('\u0030\u5206')
    expect(formatEstimateMinutes(10)).toBe('\u0031\u0030\u5206')
    expect(formatEstimateMinutes(60)).toBe('\u0031\u6642\u9593\u0030\u5206')
    expect(formatEstimateMinutes(130)).toBe('\u0032\u6642\u9593\u0031\u0030\u5206')
  })
})

describe('formatWorkForecast', () => {
  it('shows the completion time and remaining estimate', () => {
    expect(formatWorkForecast(70, new Date(2026, 5, 26, 20, 0))).toBe('21:10 (残り1時間10分)')
  })

  it('marks a completion time on the following day', () => {
    expect(formatWorkForecast(50, new Date(2026, 5, 26, 23, 20))).toBe('翌日 00:10 (残り50分)')
  })
})

describe('remainingTaskEstimateMinutes', () => {
  it('uses JST elapsed time and keeps negative remaining minutes after midnight', () => {
    const task = parseTaskLine('23:58       2026/06/26 金 task m:5')
    expect(remainingTaskEstimateMinutes(task, new Date('2026-06-26T14:59:00Z'))).toBe(4)
    expect(remainingTaskEstimateMinutes(task, new Date('2026-06-26T15:05:00Z'))).toBe(-2)
  })

  it('only reports remaining time for a started task with an explicit estimate', () => {
    const now = new Date('2026-06-26T15:00:00Z')
    expect(remainingTaskEstimateMinutes(parseTaskLine('00:00 2026/06/27 土 task m:0'), now)).toBe(0)
    expect(remainingTaskEstimateMinutes(parseTaskLine('00:00 2026/06/27 土 task'), now)).toBeUndefined()
    expect(remainingTaskEstimateMinutes(parseTaskLine('23:58 00:00 2026/06/26 金 task m:5'), now)).toBeUndefined()
  })
})

describe('normalizeDocumentText', () => {
  it('pads dates and updates weekdays while preserving task text and attributes', () => {
    const today = { year: 2027, month: 1, day: 1 }
    const input = ['2027/1/23 task A', '09:10       2027/01/3 火 task B r:work', '2027/1/3+1 task C'].join('\n')
    expect(normalizeDocumentText(input, today).split('\n')).toEqual([
      '09:10       2027/01/03 日 task B r:work',
      '            2027/01/04 月 task C',
      '            2027/01/23 土 task A',
    ])
  })

  it('preserves invalid dates and dates written inside memo blocks', () => {
    const today = { year: 2027, month: 1, day: 1 }
    const input = '2027/01/03 日 task\n2027/2/30 invalid\n"""\n2027/1/3 memo\n"""'
    expect(normalizeDocumentText(input, today)).toBe(`            ${input}`)
  })

  it('promotes overdue todos and sorts them lexically with other todos', () => {
    const normalized = normalizeDocumentText(
      [
        `            2026/06/25 ${THU} yellow`,
        `            2026/06/23 ${TUE} red`,
        `            2026/06/26 ${FRI} z overdue:10`,
        `            2026/06/26 ${FRI} red details`,
        `            2026/06/26 ${FRI} normal`,
      ].join('\n'),
      { year: 2026, month: 6, day: 26 },
    )

    expect(normalized.split('\n')).toEqual([
      `            2026/06/26 ${FRI} normal`,
      `            2026/06/26 ${FRI} red overdue:3`,
      `            2026/06/26 ${FRI} red details`,
      `            2026/06/26 ${FRI} yellow overdue:1`,
      `            2026/06/26 ${FRI} z overdue:10`,
    ])
  })

  it('clears overdue when a task is explicitly rescheduled to the future', () => {
    expect(
      shiftTaskDateLine(`            2026/06/26 ${FRI} task overdue:3`, 1, {
        year: 2026,
        month: 6,
        day: 26,
      }).line,
    ).not.toContain('overdue:')
  })

  it('removes blank content lines and keeps at most one trailing newline', () => {
    expect(
      normalizeDocumentText(
        [
          '            2026/07/01 task b',
          '',
          '   ',
          '            2026/07/01 task a',
          '',
          '',
        ].join('\n'),
        { year: 2026, month: 7, day: 1 },
      ),
    ).toBe(`            2026/07/01 ${WED} task a\n            2026/07/01 ${WED} task b\n`)
  })

  it('keeps blank lines inside memo blocks', () => {
    expect(normalizeDocumentText(['"""', 'memo', '', 'body', '"""'].join('\n'))).toBe(
      ['"""', 'memo', '', 'body', '"""'].join('\n'),
    )
  })
})

describe('toggleTaskStartEndLineWithNext', () => {
  it('creates the next routine line when a rep task ends', () => {
    const result = toggleTaskStartEndLineWithNext(`09:10       2026/06/25 ${THU} task rep:7`, '10:20')

    expect(result.ended).toBe(true)
    expect(result.line).toContain('09:10 10:20')
    expect(result.nextLine).toContain('2026/07/02')
    expect(result.nextLine).toContain('task rep:7')
    expect(result.nextLine).not.toContain('09:10')
  })

  it('moves the next routine date forward to a days weekday', () => {
    const result = toggleTaskStartEndLineWithNext(`09:10       2026/06/25 ${THU} task rep:1 days:${MON}`, '10:20')

    expect(result.nextLine).toContain('2026/06/29')
  })

  it('moves the next routine date to the requested day in the next month', () => {
    const result = toggleTaskStartEndLineWithNext(`09:10       2026/06/25 ${THU} task rep:1 days:15`, '10:20')

    expect(result.nextLine).toContain('2026/07/15')
  })

  it('uses the preview date when generating a task with month and day lists', () => {
    const line = '09:10       2026/01/03 土 task rep:1 months:3,1 days:3,1'
    expect(nextRecurringDate(line)).toEqual({ year: 2026, month: 3, day: 1 })
    expect(toggleTaskStartEndLineWithNext(line, '10:20').nextLine)
      .toContain('2026/03/01 日 task rep:1 months:3,1 days:3,1')
  })
})

describe('replaceSourceTaskLine', () => {
  it('writes multiple completions and their next tasks at the line numbers used by the execution view', () => {
    const first = `09:10       2026/06/26 ${FRI} first rep:7`
    const second = `09:20       2026/06/27 ${SAT} second rep:7`
    const untouched = '            2026/06/28 日 untouched'
    const content = [first, second, untouched, ''].join('\r\n')
    const firstCompletion = toggleTaskStartEndLineWithNext(first, '10:20')
    const afterFirst = replaceSourceTaskLine(content, 1, firstCompletion.line, firstCompletion.nextLine)
    const secondCompletion = toggleTaskStartEndLineWithNext(second, '10:20')
    const afterSecond = replaceSourceTaskLine(afterFirst, 3, secondCompletion.line, secondCompletion.nextLine)

    expect(afterSecond.split('\r\n')).toEqual([
      firstCompletion.line, firstCompletion.nextLine, secondCompletion.line, secondCompletion.nextLine, untouched, '',
    ])
  })
})

describe('nextRecurringDate', () => {
  it.each([
    ['2026/06/30 task rep:1 days:1', { year: 2026, month: 7, day: 1 }],
    ['2026/01/01 task rep:1 months:1 days:1,3', { year: 2026, month: 1, day: 3 }],
    ['2026/01/03 task rep:1 months:1 days:1,3', { year: 2027, month: 1, day: 1 }],
    ['2026/11/01 task rep:1 months:11 days:1', { year: 2027, month: 11, day: 1 }],
    ['2026/12/31 task rep:2 months:1', { year: 2027, month: 1, day: 2 }],
    ['2026/12/31 task rep:1 months:2 days:月火', { year: 2027, month: 2, day: 1 }],
    ['2028/01/31 task rep:1 months:2 days:30,31', { year: 2028, month: 2, day: 29 }],
    ['2026/01/31 task rep:1 months:2 days:31', { year: 2026, month: 2, day: 28 }],
  ])('finds the first allowed recurrence for %s', (line, expected) => {
    expect(nextRecurringDate(line)).toEqual(expected)
  })

  it('requires a rep interval even when months and days are present', () => {
    expect(nextRecurringDate('2026/01/03 task months:1,3 days:1,3')).toBeUndefined()
  })
})
