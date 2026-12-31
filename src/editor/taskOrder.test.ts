import { history, redo, undo } from '@codemirror/commands'
import { EditorState, Transaction } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { aggregateTaskLines, normalizeDocumentText, parseTaskLine, shiftTaskDateLine, taskOrderRank, toggleTaskStartEndLineWithNext } from '../domain/editaskText'
import { editorTaskLines, parseEditorTaskLines, replaceEditorTaskLines, serializeEditorTaskLine, taskAttributeRows } from './taskAttributeState'
import { applyTaskOrder, mergeFilteredTaskRows, planTaskOrder, taskOrderEffect, taskOrderHistory } from './taskOrder'

const today = { year: 2099, month: 1, day: 1 }

describe('task order', () => {
  it('stores ranks on unfinished tasks on the selected day, preserving titles, time fields and other rows', () => {
    const rows = parseEditorTaskLines([
      '08:00 08:30 2099/01/01 木 Done',
      '09:00       2099/01/01 木 01 First rep:7',
      '2099/01/01 木 -- Divider',
      '2099/01/01 木 Second r:週次レビュー overdue:3',
      '2099/01/02 金 Another day',
      '"""',
      '2099/01/01 木 Memo line',
      '"""',
    ].join('\n'))
    const action = planTaskOrder(rows, new Set(rows.map(({ id }) => id)), rows[1].id, rows[1].body.length, 1)!
    const result = applyTaskOrder(rows, action)!
    expect(result).toEqual([
      rows[0], { ...rows[3], attributes: ['overdue:3', 'order:1@2099/01/01'] }, rows[2],
      { ...rows[1], attributes: ['rep:7', 'order:2@2099/01/01'] }, ...rows.slice(4),
    ])
    expect(action.column).toBe(rows[1].body.length)
    expect(planTaskOrder(rows, new Set(rows.map(({ id }) => id)), rows[0].id, 0, 1)).toBeUndefined()
  })

  it('retains the position of filtered tasks while numbering and swapping visible neighbors', () => {
    const original = parseEditorTaskLines('2099/01/01 A\n2099/01/01 H\n2099/01/01 Z')
    const [first, hidden, last] = original
    const rows = mergeFilteredTaskRows(original.map(({ id }) => id), [first, last], [hidden])
    const action = planTaskOrder(rows, new Set([first.id, last.id]), last.id, 0, -1)!
    const result = applyTaskOrder(rows, action)!
    expect(result.map((row) => serializeEditorTaskLine(row))).toEqual([
      '2099/01/01 Z order:1@2099/01/01', '2099/01/01 H order:2@2099/01/01', '2099/01/01 A order:3@2099/01/01',
    ])
    expect(result[1].id).toBe(hidden.id)
  })

  it.each([98, 99, 101])('stores numeric order for %i tasks without title prefixes', (count) => {
    const rows = parseEditorTaskLines(Array.from({ length: count }, (_, index) => `2099/01/01 99 Task ${index}`).join('\n'))
    const action = planTaskOrder(rows, new Set(rows.map(({ id }) => id)), rows[0].id, 0, -1)!
    const result = applyTaskOrder(rows, action)!
    expect(result.map(({ body }) => body)).toEqual(rows.map(({ body }) => body))
    expect(result[0].attributes).toEqual(['order:1@2099/01/01'])
    expect(result.at(-1)?.attributes).toEqual([`order:${count}@2099/01/01`])
    expect(action.positions).toBeUndefined()
  })

  it('undoes and redoes renumbering and swapping as one operation', () => {
    const original = '2099/01/01 First order:1@2099/01/01\n2099/01/01 Second order:2@2099/01/01'
    const initialState = EditorState.create({ extensions: [taskAttributeRows, taskOrderHistory, history()] })
    let state = initialState.update(replaceEditorTaskLines(initialState, parseEditorTaskLines(original)), {
      annotations: Transaction.addToHistory.of(false),
    }).state
    const editor = {
      get state() { return state },
      dispatch(transaction: Transaction) {
        state = transaction.state
        for (const effect of transaction.effects) {
          if (!effect.is(taskOrderEffect)) continue
          const rows = applyTaskOrder(editorTaskLines(state), effect.value)!
          state = state.update(replaceEditorTaskLines(state, rows), { annotations: Transaction.addToHistory.of(false) }).state
        }
      },
    }
    const rows = editorTaskLines(state)
    const action = planTaskOrder(rows, new Set(rows.map(({ id }) => id)), rows[0].id, 0, 1)!
    editor.dispatch(state.update({ effects: taskOrderEffect.of(action) }))
    const fullText = () => editorTaskLines(state).map((row) => serializeEditorTaskLine(row)).join('\n')
    const swapped = '2099/01/01 Second order:1@2099/01/01\n2099/01/01 First order:2@2099/01/01'
    expect(fullText()).toBe(swapped)
    expect(undo(editor)).toBe(true)
    expect(fullText()).toBe(original)
    expect(redo(editor)).toBe(true)
    expect(fullText()).toBe(swapped)

    const reordered = editorTaskLines(state)
    const reset = planTaskOrder(reordered, new Set(reordered.map(({ id }) => id)), rows[0].id, 0, 'reset')!
    editor.dispatch(state.update({ effects: taskOrderEffect.of(reset) }))
    expect(fullText()).toBe('2099/01/01 First\n2099/01/01 Second')
    expect(undo(editor)).toBe(true)
    expect(fullText()).toBe(swapped)
  })

  it('sorts ranks numerically before unranked tasks in saved files and integrated views', () => {
    const lines = [
      '2099/01/01 A unranked',
      '2099/01/01 B order:10@2099/01/01',
      '2099/01/01 Z order:2@2099/01/01 overdue:3',
      '09:00 10:00 2099/01/01 Done order:20@2099/01/01',
      '2099/01/02 Later order:1@2099/01/02',
    ]
    const labels = (content: string) => content.split('\n').map((line) => parseTaskLine(line).desc.split(' ')[0])
    const normalized = normalizeDocumentText(lines.join('\n'), today)
    const integrated = aggregateTaskLines([
      { name: 'a', content: lines.slice(0, 2).join('\n') },
      { name: 'b', content: lines.slice(2).join('\n') },
    ], today)
    expect(labels(normalized)).toEqual(['Done', 'Z', 'B', 'A', 'Later'])
    expect(labels(integrated.map(({ line }) => line).join('\n'))).toEqual(['Done', 'Z', 'B', 'A', 'Later'])
    expect(taskOrderRank(parseTaskLine(integrated[0].line))).toBeUndefined()
  })

  it('places hold rows ahead of ranked tasks within the same day', () => {
    const lines = [
      '2099/01/01 Ranked order:1@2099/01/01',
      '2099/01/01 -- Divider hold:0',
      '2099/01/01 Weekday hold:木 order:10@2099/01/01',
      '2099/01/02 Next hold:1',
    ]
    const labels = (content: string) => content.split('\n').map((line) => parseTaskLine(line).desc.split(' ')[0])
    expect(labels(normalizeDocumentText(lines.join('\n'), today))).toEqual(['--', 'Weekday', 'Ranked', 'Next'])
    const integrated = aggregateTaskLines([
      { name: 'a', content: lines[0] },
      { name: 'b', content: lines.slice(1).join('\n') },
    ], today)
    expect(labels(integrated.map(({ line }) => line).join('\n'))).toEqual(['Weekday', 'Ranked', 'Next'])
    expect(taskOrderRank(parseTaskLine(integrated[0].line))).toBeUndefined()
  })

  it('keeps hold rows fixed while reordering and resetting other tasks', () => {
    const rows = parseEditorTaskLines([
      '2099/01/01 Hold hold:0',
      '2099/01/01 A',
      '2099/01/01 Z',
    ].join('\n'))
    const [hold, first, last] = rows
    const visible = new Set(rows.map(({ id }) => id))
    expect(planTaskOrder(rows, visible, hold.id, 0, 1)).toBeUndefined()
    expect(planTaskOrder(rows, visible, first.id, 0, -1)?.positions).toBeUndefined()
    const result = applyTaskOrder(rows, planTaskOrder(rows, visible, first.id, 0, 1)!)!
    expect(result.map(({ id }) => id)).toEqual([hold.id, last.id, first.id])
    expect(result[0]).toBe(hold)
    const reset = planTaskOrder(result, visible, last.id, 0, 'reset')!
    expect(applyTaskOrder(result, reset)).toEqual(rows)
  })

  it('drops the order when a task is edited, postponed, rolled forward or repeated on another date', () => {
    const source = '2099/01/01 task rep:7 order:1@2099/01/01'
    const [row] = parseEditorTaskLines(source)
    expect(serializeEditorTaskLine({ ...row, body: '2099/01/02 task' })).toBe('2099/01/02 task rep:7')
    expect(shiftTaskDateLine(source, 1, today).line).not.toContain('order:')
    expect(normalizeDocumentText(source, { ...today, day: 2 })).not.toContain('order:')
    const completion = toggleTaskStartEndLineWithNext(`08:00 ${source}`, '08:30')
    expect(completion.nextLine).toContain('2099/01/08')
    expect(completion.nextLine).not.toContain('order:')
  })
})
