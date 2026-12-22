import { describe, expect, it } from 'vitest'
import { appendMovedTasks, taskMoveRoutes } from './taskMove'

describe('taskMoveRoutes', () => {
  it('reads per-file routes from memo bodies, including keys 0 and 9', () => {
    const text = [
      '2026/12/22 task move5:ignored',
      '"""',
      'move0:あとでやる',
      'move9:projects/site.txt',
      'move0:次にやる',
      'move10:ignored',
      '"""',
    ].join('\r\n')
    expect([...taskMoveRoutes(text)]).toEqual([['0', '次にやる'], ['9', 'projects/site']])
  })
})

describe('appendMovedTasks', () => {
  it('preserves the destination contents and appends each task verbatim', () => {
    const text = '"""\r\nmove1:project\r\n"""\r\n2026/12/22 existing\r\n'
    expect(appendMovedTasks(text, ['09:00       2026/12/22 task rep:7 ']))
      .toBe(text + '09:00       2026/12/22 task rep:7 \r\n')
    expect(appendMovedTasks('', ['2026/12/22 new'])).toBe('2026/12/22 new\n')
  })

  it('keeps moved tasks outside an unfinished memo', () => {
    expect(appendMovedTasks('2026/12/22 existing\n"""\nunfinished', ['2026/12/22 new']))
      .toBe('2026/12/22 existing\n2026/12/22 new\n"""\nunfinished')
  })
})
