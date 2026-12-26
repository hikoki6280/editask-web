import { invertedEffects, isolateHistory } from '@codemirror/commands'
import { StateEffect, type EditorState, type Transaction } from '@codemirror/state'
import { classifyDocumentLines } from '../domain/documentStructure'
import { isSeparatorLine } from '../domain/separatorLine'
import type { PendingTaskMove } from '../domain/taskMove'
import {
  editorTaskLines, replaceEditorTaskLines, selectedTaskLineNumbers, serializeEditorTaskLine, taskAttributeRows, type EditorTaskLine,
} from './taskAttributeState'

type TaskMovePosition = { position: number; previousId?: number; nextId?: number }
type TaskMoveEntry = TaskMovePosition & { move: PendingTaskMove }
export type RestoredTaskRow = TaskMovePosition & { row: EditorTaskLine }
export type TaskMoveAction = { entries: readonly TaskMoveEntry[]; remove: boolean }

export const taskMoveEffect = StateEffect.define<TaskMoveAction>({
  map: (value, changes) => ({
    ...value,
    // Keep each position at the start of the next surviving line.
    entries: value.entries.map((entry) => ({ ...entry, position: changes.mapPos(entry.position, 1) })),
  }),
})

export const taskMoveHistory = invertedEffects.of((transaction) =>
  transaction.effects.flatMap((effect) => effect.is(taskMoveEffect)
    ? [taskMoveEffect.of({ ...effect.value, remove: !effect.value.remove })]
    : []),
)

// The effect survives document replacements when saving or changing the filter.
// The editor applies the corresponding line edit against its current document.
export function moveSelectedTasksTransaction(state: EditorState, destination: string): Transaction | undefined {
  const kinds = classifyDocumentLines(state.doc.toString())
  const rows = state.field(taskAttributeRows)
  const entries: TaskMoveEntry[] = selectedTaskLineNumbers(state).flatMap((number) => {
    const line = state.doc.line(number)
    if (kinds[number - 1] !== 'content' || !line.text.trim() || isSeparatorLine(line.text)) return []
    const row = rows[number - 1]
    return [{ move: { destination, line: serializeEditorTaskLine({ ...row, body: line.text }), id: row.id }, position: line.from }]
  })
  if (!entries.length) return undefined

  // Remember the untouched neighbors so undo can distinguish an empty line
  // left by the move from the editor's placeholder for an empty document.
  const byId = new Map(entries.map((entry) => [entry.move.id, entry]))
  let previousId: number | undefined
  for (const { id } of rows) {
    const entry = byId.get(id)
    if (entry) entry.previousId = previousId
    else previousId = id
  }
  let nextId: number | undefined
  for (let index = rows.length - 1; index >= 0; index--) {
    const { id } = rows[index]
    const entry = byId.get(id)
    if (entry) entry.nextId = nextId
    else nextId = id
  }
  return state.update({
    effects: taskMoveEffect.of({ entries, remove: true }),
    annotations: isolateHistory.of('full'),
  })
}

export function restoreMovedTaskRows(state: EditorState, restored: readonly RestoredTaskRow[]) {
  const { doc } = state
  const rows = editorTaskLines(state)
  if (!doc.length && !restored.some(({ previousId, nextId }) => previousId === rows[0].id || nextId === rows[0].id)) {
    rows.length = 0
  }
  const indices = new Map(rows.map(({ id }, index) => [id, index]))
  const safeIndices = [0]
  let memoStart: number | undefined
  for (const [index, kind] of classifyDocumentLines(doc.toString()).entries()) {
    if (kind === 'memoDelimiter') memoStart = memoStart === undefined ? index : undefined
    safeIndices.push(memoStart ?? index + 1)
  }

  const insertions = new Map<number, EditorTaskLine[]>()
  let first = rows.length
  for (const { row, position, previousId, nextId } of restored) {
    const previous = previousId === undefined ? undefined : indices.get(previousId)
    const next = nextId === undefined ? undefined : indices.get(nextId)
    const mapped = position >= doc.length ? rows.length : doc.lineAt(position).number - 1
    const boundary = next ?? (previous === undefined ? mapped : previous + 1)
    const index = safeIndices[boundary]
    first = Math.min(first, index)
    const batch = insertions.get(index) ?? []
    batch.push(row)
    insertions.set(index, batch)
  }

  const nextRows = rows.flatMap((row, index) => [...(insertions.get(index) ?? []), row])
    .concat(insertions.get(rows.length) ?? [])
  const edit = replaceEditorTaskLines(state, nextRows)
  const docAfter = state.changes(edit.changes).apply(doc)
  return { ...edit, selection: { anchor: docAfter.line(first + 1).from } }
}
