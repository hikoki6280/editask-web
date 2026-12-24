import { invertedEffects } from '@codemirror/commands'
import { ChangeSet, StateEffect, StateField, Text, type EditorState, type Line, type TransactionSpec } from '@codemirror/state'
import { classifyDocumentLines } from '../domain/documentStructure'
import { joinTaskAttributes, matchTaskAttributeName, serializeDraftTaskLine, serializeTaskLine, splitTaskAttributes } from '../domain/taskAttributes'

let nextTaskId = 0
const newTaskId = () => ++nextTaskId

export type EditorTaskRow = { id: number; attributes: readonly string[] }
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

export const pushRowAttributes = StateEffect.define<{
  id: number
  edits: readonly AttributeEdit[]
}>()

export function applyAttributeEdits(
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
    if (reset) return reset.value
    const patch = transaction.effects.find((effect) => effect.is(patchRows))
    let next = rows

    if (transaction.docChanged || patch) {
      const doc = transaction.newDoc
      const mapped = mapRows(rows, transaction.startState.doc, doc, transaction.changes, patch?.value)
      next = Array.from({ length: doc.lines }, (_, index) =>
        mapped.get(index + 1) ?? { id: newTaskId(), attributes: [] },
      )
    }

    const pushes = transaction.effects.filter((effect) => effect.is(pushRowAttributes))
    if (!pushes.length) return next
    const edits = new Map(pushes.map(({ value }) => [value.id, value.edits]))
    return next.map((row) => edits.has(row.id) ? { ...row, attributes: applyAttributeEdits(row.attributes, edits.get(row.id)!) } : row)
  },
})

export const taskAttributeHistory = invertedEffects.of((transaction) => {
  const effects: StateEffect<unknown>[] = transaction.effects.flatMap((effect) => effect.is(pushRowAttributes)
    ? [pushRowAttributes.of({ id: effect.value.id, edits: effect.value.edits.map(({ name, from, to }) => ({ name, from: to, to: from })) })]
    : [])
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
    if (row.id === replacement?.id && row.attributes === replacement.attributes) return []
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

export function editorTaskLineText(state: EditorState, line: Line): string {
  if (classifyDocumentLines(state.doc.toString())[line.number - 1] !== 'content') return line.text
  const row = state.field(taskAttributeRows)[line.number - 1]
  return serializeTaskLine(line.text, row.attributes)
}

export function editorTaskText(state: EditorState): string {
  return editorTaskRowsText(editorTaskLines(state))
}

export function editorTaskRowsText(rows: readonly EditorTaskLine[], serialize = serializeTaskLine): string {
  const kinds = classifyDocumentLines(rows.map((row) => row.body).join('\n'))
  return rows.map((row, index) => kinds[index] === 'content'
    ? serialize(row.body, row.attributes)
    : joinTaskAttributes(row.body, row.attributes)).join('\n')
}

export function parseEditorTaskLines(text: string): EditorTaskLine[] {
  const normalized = text.replace(/\r\n?/g, '\n')
  const kinds = classifyDocumentLines(normalized)
  return normalized.split('\n').map((line, index) => {
    const parsed = kinds[index] === 'content' ? splitTaskAttributes(line) : { body: line, attributes: [] }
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
    const full = content ? (normalizeLine ? serializeDraftTaskLine : serializeTaskLine)(row.body, row.attributes) : row.body
    const key = content && normalizeLine ? normalizeLine(full) : full
    const candidates = index.get(key) ?? []
    candidates.push(row)
    index.set(key, candidates)
  }
  const next = parseEditorTaskLines(text)
  const nextKinds = classifyDocumentLines(next.map(({ body }) => body).join('\n'))
  return next.map((row, number) => {
    const key = nextKinds[number] === 'content' ? serializeTaskLine(row.body, row.attributes) : row.body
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
