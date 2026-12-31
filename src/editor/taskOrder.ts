import { invertedEffects } from '@codemirror/commands'
import { StateEffect } from '@codemirror/state'
import { classifyDocumentLines } from '../domain/documentStructure'
import { compareDate, formatTaskOrderAttribute, hasTaskHold, parseTaskLine, taskOrderRank, taskSortText, withTaskTimePrefix } from '../domain/editaskText'
import { isSeparatorLine } from '../domain/separatorLine'
import { applyTaskRowEdit, serializeEditorTaskLine, type EditorTaskLine } from './taskAttributeState'

type OrderEdit = { id: number; from: readonly string[]; to: readonly string[] }

export type TaskOrderAction = {
  edits: readonly OrderEdit[]
  positions?: { from: readonly number[]; to: readonly number[] }
  cursorId: number
  column: number
}

export const taskOrderEffect = StateEffect.define<TaskOrderAction>()

export const taskOrderHistory = invertedEffects.of((transaction) =>
  transaction.effects.flatMap((effect) => effect.is(taskOrderEffect) ? [taskOrderEffect.of({
    ...effect.value,
    edits: effect.value.edits.map(({ id, from, to }) => ({ id, from: to, to: from })),
    positions: effect.value.positions && { from: effect.value.positions.to, to: effect.value.positions.from },
  })] : []),
)

export function mergeFilteredTaskRows(
  order: readonly number[], visible: readonly EditorTaskLine[], parked: readonly EditorTaskLine[],
): EditorTaskLine[] {
  const groups = [visible, parked].map((rows) => ({ rows, next: 0 }))
  const positions = new Map(groups.flatMap((group) => group.rows.map(({ id }, index) => [id, { group, index }] as const)))
  const merged: EditorTaskLine[] = []
  for (const id of order) {
    const position = positions.get(id)
    if (!position) continue
    const { group, index } = position
    while (group.next <= index) merged.push(group.rows[group.next++])
  }
  for (const { rows, next } of groups) {
    for (let index = next; index < rows.length; index++) merged.push(rows[index])
  }
  return merged
}

function orderAttributes(row: EditorTaskLine): readonly string[] {
  return row.attributes.filter((token) => token.startsWith('order:'))
}

export function planTaskOrder(
  rows: readonly EditorTaskLine[], visibleIds: ReadonlySet<number>, cursorId: number, column: number, direction: -1 | 1 | 'reset',
): TaskOrderAction | undefined {
  const kinds = classifyDocumentLines(rows.map(({ body }) => body).join('\n'))
  const tasks = rows.flatMap((row, index) => {
    if (kinds[index] !== 'content' || isSeparatorLine(row.body)) return []
    const { date, desc, end } = parseTaskLine(withTaskTimePrefix(row.body, row.timePrefix))
    return date && desc && !end ? [{ row, date }] : []
  })
  const current = tasks.find(({ row }) => row.id === cursorId)
  if (!current) return undefined

  const day = tasks.flatMap(({ row, date }) => {
    if (compareDate(date, current.date) !== 0) return []
    const task = parseTaskLine(serializeEditorTaskLine(row))
    return hasTaskHold(task) ? [] : [{ row, task }]
  })
  const index = day.findIndex(({ row }) => row.id === cursorId)
  if (index < 0) return undefined

  const ranks = day.map(({ task }) => taskOrderRank(task))
  if (direction === 'reset') {
    if (ranks.every((rank) => rank === undefined)) return undefined
    const from = day.map(({ row }) => row.id)
    const to = day.map(({ row, task }) => ({ id: row.id, text: taskSortText(task) }))
      .sort((a, b) => a.text.localeCompare(b.text, 'ja')).map(({ id }) => id)
    const edits = day.flatMap(({ row }) => {
      const from = orderAttributes(row)
      return from.length ? [{ id: row.id, from, to: [] }] : []
    })
    return { edits, positions: { from, to }, cursorId, column }
  }

  const ranksInOrder = ranks.every((rank, index) => rank !== undefined && (index === 0 || rank > ranks[index - 1]!))
  let neighbor = index + direction
  while (day[neighbor] && !visibleIds.has(day[neighbor].row.id)) neighbor += direction
  const adjacent = day[neighbor]
  if (adjacent) [day[index], day[neighbor]] = [adjacent, day[index]]

  const edits = day.flatMap(({ row }, position) => {
    const from = orderAttributes(row)
    const to = formatTaskOrderAttribute(current.date, ranksInOrder ? ranks[position]! : position + 1)
    return from.length === 1 && from[0] === to ? [] : [{ id: row.id, from, to: [to] }]
  })
  const positions = adjacent && { from: [cursorId, adjacent.row.id], to: [adjacent.row.id, cursorId] }
  return { edits, positions, cursorId, column }
}

export function applyTaskOrder(rows: readonly EditorTaskLine[], action: TaskOrderAction): EditorTaskLine[] | undefined {
  const indices = new Map(rows.map(({ id }, index) => [id, index]))
  const ordered = [...rows]
  for (const { id, from, to } of action.edits) {
    const index = indices.get(id)
    if (index === undefined) return undefined
    const row = rows[index]
    const current = orderAttributes(row)
    if (current.length !== from.length || current.some((token, index) => token !== from[index])) return undefined
    ordered[index] = applyTaskRowEdit(row, { id, edits: [{ name: 'order', from, to }] })
  }
  if (action.positions) {
    const from = action.positions.from.map((id) => indices.get(id))
    const to = action.positions.to.map((id) => indices.get(id))
    if (from.some((index) => index === undefined) || to.some((index) => index === undefined)) return undefined
    const moved = to.map((index) => ordered[index!])
    from.forEach((index, position) => { ordered[index!] = moved[position] })
  }
  return ordered
}
