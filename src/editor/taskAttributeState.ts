import { invertedEffects, isolateHistory } from '@codemirror/commands'
import { ChangeSet, EditorState, StateEffect, StateField, Text, type Line, type TransactionSpec } from '@codemirror/state'
import { classifyDocumentLines } from '../domain/documentStructure'
import { parseTaskLine, taskDateOffset, toggleTaskStartEndLineWithNext, withTaskTimePrefix } from '../domain/editaskText'
import { joinTaskAttributes, matchTaskAttributeName, serializeDraftTaskLine, serializeTaskLine, splitTaskAttributes } from '../domain/taskAttributes'

let nextTaskId = 0
const newTaskId = () => ++nextTaskId

export type EditorTaskRow = { id: number; attributes: readonly string[]; timePrefix?: string }
export type EditorTaskLine = EditorTaskRow & { body: string }

type PositionedRow = EditorTaskRow & { position: number }
type RowPatch = { positions: readonly PositionedRow[]; remove: readonly number[] }

const patchRows = StateEffect.define<RowPatch>({
  map: ({ positions, remove }, changes) => ({
    positions: positions.map((row) => ({ ...row, position: changes.mapPos(row.position, 1) })),
    remove,
  }),
})
const resetRows = StateEffect.define<readonly EditorTaskRow[]>()
type AttributeEdit = { name: string; from: readonly string[]; to: readonly string[] }
type TaskRowEdit = {
  id: number
  edits?: readonly AttributeEdit[]
  time?: { from: string | undefined; to: string | undefined }
}

export const editTaskRow = StateEffect.define<TaskRowEdit>()

function applyAttributeEdits(
  attributes: readonly string[],
  edits: readonly AttributeEdit[],
): readonly string[] {
  let next = [...attributes]
  for (const { name, from, to } of edits) {
    const matches = (token: string) => matchTaskAttributeName(token) === name
    const existing = next.filter(matches)
    if (existing.length !== from.length || existing.some((token, index) => token !== from[index])) continue
    const index = next.findIndex(matches)
    next = next.filter((token) => !matches(token))
    next.splice(index < 0 ? next.length : index, 0, ...to)
  }
  return next
}

export function applyTaskRowEdit<Row extends EditorTaskRow>(row: Row, { edits, time }: TaskRowEdit): Row {
  const attributes = edits ? applyAttributeEdits(row.attributes, edits) : row.attributes
  const timePrefix = time && time.from === row.timePrefix ? time.to : row.timePrefix
  return attributes === row.attributes && timePrefix === row.timePrefix ? row : { ...row, attributes, timePrefix }
}

function mapRows(rows: readonly EditorTaskRow[], oldDoc: Text, doc: Text, changes: ChangeSet, patch?: RowPatch) {
  const mapped = new Map<number, EditorTaskRow>()
  const excluded = new Set(patch?.remove)
  const insertionsAbove = new Map<number, number>()
  changes.iterChanges((from, to, _newFrom, newTo, inserted) => {
    if (from === to && inserted.lines > 1) insertionsAbove.set(from, newTo)
    const first = oldDoc.lineAt(from)
    const last = oldDoc.lineAt(to)
    if (first.number === last.number) {
      if (from === first.from && to === first.to && inserted.length === 0 && from < to) {
        excluded.add(rows[first.number - 1].id)
      }
      return
    }
    for (let number = first.number; number <= last.number; number++) {
      const line = oldDoc.line(number)
      if (from <= line.from && (to > line.to || (from < line.from && to === line.to))) {
        excluded.add(rows[number - 1].id)
      }
    }
  })
  for (const [index, row] of rows.entries()) {
    if (excluded.has(row.id)) continue
    const original = oldDoc.line(index + 1)
    // An insertion above a row leaves the identity with the original text.
    const position = insertionsAbove.get(original.from) ?? changes.mapPos(original.from, -1)
    const number = doc.lineAt(position).number
    if (!mapped.has(number)) mapped.set(number, row)
  }
  for (const { position, ...row } of patch?.positions ?? []) {
    mapped.set(doc.lineAt(Math.min(position, doc.length)).number, row)
  }
  return mapped
}

export const taskAttributeRows = StateField.define<readonly EditorTaskRow[]>({
  create: (state) => Array.from({ length: state.doc.lines }, () => ({ id: newTaskId(), attributes: [] })),
  update(rows, transaction) {
    const reset = transaction.effects.find((effect) => effect.is(resetRows))
    const patch = transaction.effects.find((effect) => effect.is(patchRows))
    let next = reset?.value ?? rows

    if (!reset && (transaction.docChanged || patch)) {
      const doc = transaction.newDoc
      const mapped = mapRows(rows, transaction.startState.doc, doc, transaction.changes, patch?.value)
      next = Array.from({ length: doc.lines }, (_, index) =>
        mapped.get(index + 1) ?? { id: newTaskId(), attributes: [] },
      )
    }

    const edits = new Map(transaction.effects.flatMap((effect) => effect.is(editTaskRow) ? [[effect.value.id, effect.value] as const] : []))
    if (!edits.size) return next
    return next.map((row) => edits.has(row.id) ? applyTaskRowEdit(row, edits.get(row.id)!) : row)
  },
})

export const taskAttributeHistory = invertedEffects.of((transaction) => {
  const effects: StateEffect<unknown>[] = transaction.effects.flatMap((effect) => {
    if (!effect.is(editTaskRow)) return []
    const { id, edits, time } = effect.value
    return [editTaskRow.of({
      id,
      edits: edits?.map(({ name, from, to }) => ({ name, from: to, to: from })),
      time: time && { from: time.to, to: time.from },
    })]
  })
  if (!transaction.docChanged) return effects

  const previous = transaction.startState.field(taskAttributeRows)
  const next = transaction.state.field(taskAttributeRows)
  if (previous === next || (previous.length === next.length && previous.every((row, index) => row === next[index]))) {
    return effects
  }
  const before = transaction.startState.doc
  const natural = mapRows(next, transaction.newDoc, before, transaction.changes.invert(before))
  const remove = new Set<number>()
  const restoredIds = new Set(previous.map(({ id }) => id))
  const positions = previous.flatMap((row, index) => {
    const replacement = natural.get(index + 1)
    if (row.id === replacement?.id && row.attributes === replacement.attributes && row.timePrefix === replacement.timePrefix) return []
    remove.add(row.id)
    if (replacement && !restoredIds.has(replacement.id)) remove.add(replacement.id)
    return [{ ...row, position: before.line(index + 1).from }]
  })
  if (positions.length) effects.push(patchRows.of({ positions, remove: [...remove] }))
  return effects
})

export function editorTaskLines(state: EditorState): EditorTaskLine[] {
  return state.field(taskAttributeRows).map((row, index) => ({ ...row, body: state.doc.line(index + 1).text }))
}

export function selectedTaskLineNumbers({ doc, selection }: EditorState): number[] {
  const numbers = new Set<number>()
  for (const { from, to } of selection.ranges) {
    const first = doc.lineAt(from).number
    const last = doc.lineAt(Math.max(from, to - 1)).number
    for (let number = first; number <= last; number++) numbers.add(number)
  }
  return [...numbers].sort((a, b) => a - b)
}

export function editorTaskLineText(state: EditorState, line: Line): string {
  if (classifyDocumentLines(state.doc.toString())[line.number - 1] !== 'content') return line.text
  const row = state.field(taskAttributeRows)[line.number - 1]
  return serializeEditorTaskLine({ ...row, body: line.text })
}

export function editorTaskText(state: EditorState, serialize = serializeTaskLine): string {
  return editorTaskRowsText(editorTaskLines(state), serialize)
}

export function serializeEditorTaskLine(row: Omit<EditorTaskLine, 'id'>, serialize = serializeTaskLine): string {
  return serialize(withTaskTimePrefix(row.body, row.timePrefix), row.attributes)
}

export function splitEditorTaskLine(line: string): Omit<EditorTaskLine, 'id'> {
  const parsed = splitTaskAttributes(line)
  const offset = parseTaskLine(parsed.body).date ? taskDateOffset(parsed.body) : 0
  if (!offset) return parsed
  return { ...parsed, body: parsed.body.slice(offset), timePrefix: parsed.body.slice(0, offset) }
}

export const compactPastedTaskTimes = EditorState.transactionFilter.of((transaction) => {
  if (!transaction.docChanged || !transaction.isUserEvent('input.paste') ||
    transaction.effects.some((effect) => effect.is(patchRows) || effect.is(resetRows))) return transaction

  const doc = transaction.newDoc
  const kinds = classifyDocumentLines(doc.toString())
  const prefixes = new Map<number, { line: Line; text: string; replacesLine: boolean }>()
  transaction.changes.iterChanges((_from, _to, from, to) => {
    const last = doc.lineAt(to).number
    for (let number = doc.lineAt(from).number; number <= last; number++) {
      const line = doc.line(number)
      if (kinds[number - 1] !== 'content' || line.from < from || line.from >= to) continue
      const offset = taskDateOffset(line.text)
      if (offset && line.from + offset <= to && parseTaskLine(line.text).date) {
        prefixes.set(number, { line, text: line.text.slice(0, offset), replacesLine: to >= line.to })
      }
    }
  })
  if (!prefixes.size) return transaction

  const rows = transaction.state.field(taskAttributeRows)
  const changes = []
  const positions: PositionedRow[] = []
  let removed = 0
  for (const { line, text, replacesLine } of prefixes.values()) {
    const row = rows[line.number - 1]
    const timePrefix = replacesLine || text.trim() ? text : row.timePrefix ?? text
    positions.push({ ...row, timePrefix, position: line.from - removed })
    changes.push({ from: line.from, to: line.from + text.length })
    removed += text.length
  }
  return [transaction, { changes, effects: patchRows.of({ positions, remove: [] }), sequential: true }]
})

export function toggleSelectedTaskTimes(state: EditorState, now?: string) {
  const rows = editorTaskLines(state)
  const kinds = classifyDocumentLines(state.doc.toString())
  const effects: StateEffect<TaskRowEdit>[] = []
  const recurring: EditorTaskLine[] = []
  let changedBody = false
  for (const number of selectedTaskLineNumbers(state)) {
    const index = number - 1
    if (kinds[index] !== 'content') continue
    const row = rows[index]
    const text = serializeEditorTaskLine(row)
    const result = toggleTaskStartEndLineWithNext(text, now)
    if (result.line === text && !result.nextLine) continue
    const { timePrefix } = splitEditorTaskLine(result.line)
    effects.push(editTaskRow.of({ id: row.id, time: { from: row.timePrefix, to: timePrefix } }))
    if (result.nextLine) recurring.push(...parseEditorTaskLines(result.nextLine))

    const offset = taskDateOffset(row.body)
    if (offset) {
      rows[index] = { ...row, body: row.body.slice(offset) }
      changedBody = true
    }
  }
  if (!effects.length) return undefined
  const replacement = changedBody || recurring.length ? replaceEditorTaskLines(state, rows.concat(recurring)) : {}
  return state.update(replacement, { effects, annotations: isolateHistory.of('full') })
}

export function editorTaskRowsText(rows: readonly EditorTaskLine[], serialize = serializeTaskLine): string {
  const kinds = classifyDocumentLines(rows.map((row) => row.body).join('\n'))
  return rows.map((row, index) => kinds[index] === 'content'
    ? serializeEditorTaskLine(row, serialize)
    : joinTaskAttributes(row.body, row.attributes)).join('\n')
}

export function parseEditorTaskLines(text: string): EditorTaskLine[] {
  const normalized = text.replace(/\r\n?/g, '\n')
  const kinds = classifyDocumentLines(normalized)
  return normalized.split('\n').map((line, index) => {
    const parsed = kinds[index] === 'content' ? splitEditorTaskLine(line) : { body: line, attributes: [] }
    return { ...parsed, id: newTaskId() }
  })
}

// Match the saved normalization result against both visible and parked tasks.
// A queue for each full line preserves the identities of duplicate tasks.
export function reconcileEditorTaskLines(
  rows: readonly EditorTaskLine[],
  text: string,
  normalizeLine?: (text: string) => string,
): EditorTaskLine[] {
  const index = new Map<string, EditorTaskLine[]>()
  const kinds = classifyDocumentLines(rows.map(({ body }) => body).join('\n'))
  for (const [number, row] of rows.entries()) {
    const content = kinds[number] === 'content'
    const full = content ? serializeEditorTaskLine(row, normalizeLine ? serializeDraftTaskLine : serializeTaskLine) : row.body
    const key = content && normalizeLine ? normalizeLine(full) : full
    const candidates = index.get(key) ?? []
    candidates.push(row)
    index.set(key, candidates)
  }
  const next = parseEditorTaskLines(text)
  const nextKinds = classifyDocumentLines(next.map(({ body }) => body).join('\n'))
  return next.map((row, number) => {
    const key = nextKinds[number] === 'content' ? serializeEditorTaskLine(row) : row.body
    const match = index.get(key)?.shift()
    return match ? { ...row, id: match.id } : row
  })
}

export function replaceEditorTaskLines(state: EditorState, rows: readonly EditorTaskLine[]): TransactionSpec {
  const oldRows = editorTaskLines(state)
  const doc = Text.of(rows.length ? rows.map((row) => row.body) : [''])
  if (!rows.length) rows = [{ id: newTaskId(), body: '', attributes: [] }]
  if (state.doc.eq(doc)) return { effects: resetRows.of(rows) }

  // Keep in-order tasks as unchanged spans so their text edits remain
  // undoable across a Filter or save that replaces the surrounding rows.
  const indices = new Map(oldRows.map((row, index) => [row.id, index + 1]))
  const changes = []
  let oldFrom = 0
  let newFrom = 0
  for (const [index, row] of rows.entries()) {
    const number = indices.get(row.id)
    if (number === undefined) continue
    const oldLine = state.doc.line(number)
    if (oldLine.from < oldFrom || oldLine.text !== row.body) continue
    const newLine = doc.line(index + 1)
    if (oldFrom !== oldLine.from || newFrom !== newLine.from) {
      changes.push({ from: oldFrom, to: oldLine.from, insert: doc.slice(newFrom, newLine.from) })
    }
    oldFrom = oldLine.to
    newFrom = newLine.to
  }
  if (oldFrom !== state.doc.length || newFrom !== doc.length) {
    changes.push({ from: oldFrom, to: state.doc.length, insert: doc.slice(newFrom) })
  }
  return { changes: ChangeSet.of(changes, state.doc.length), effects: resetRows.of(rows) }
}
export function replaceTaskText(
  state: EditorState,
  changes: readonly { from: number; to?: number; insert: string }[],
  preserveIds = false,
) {
  const edits = changes.map(({ from, to, insert }) => ({ from, to, rows: parseEditorTaskLines(insert) }))
  const edit = state.changes(edits.map(({ from, to, rows }) => ({ from, to, insert: Text.of(rows.map((row) => row.body)) })))
  const positions: PositionedRow[] = []
  const remove: number[] = []
  let difference = 0
  for (const { from, to, rows } of edits) {
    const oldLine = state.doc.lineAt(from)
    const old = state.field(taskAttributeRows)[oldLine.number - 1]
    let position = from + difference
    for (const [index, row] of rows.entries()) {
      const boundary = index === 0 && from !== oldLine.from
      const preservesOriginal = !preserveIds && from === (to ?? from) && index === rows.length - 1 && !row.body
      if (!boundary && !preservesOriginal) {
        positions.push({ ...row, id: preserveIds && index === 0 ? old.id : row.id, position })
      }
      position += row.body.length + 1
    }
    difference = position - 1 - (to ?? from)
    if (preserveIds) remove.push(old.id)
  }
  return { changes: edit, effects: patchRows.of({ positions, remove }) }
}

export const createEditorTaskId = newTaskId
