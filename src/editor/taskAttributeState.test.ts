import { history, redo, undo } from '@codemirror/commands'
import { EditorState, Transaction } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { pushTaskAttributes, serializeDraftTaskLine, serializeTaskLine, splitTaskAttributes } from '../domain/taskAttributes'
import {
  editorTaskLines,
  editorTaskRowsText,
  editorTaskText,
  parseEditorTaskLines,
  pushRowAttributes,
  reconcileEditorTaskLines,
  replaceEditorTaskLines,
  replaceTaskText,
  taskAttributeHistory,
  taskAttributeRows,
} from './taskAttributeState'

function setup(text: string) {
  let state = EditorState.create({ extensions: [taskAttributeRows, taskAttributeHistory, history()] })
  const editor = {
    get state() { return state },
    dispatch(transaction: Transaction) { state = transaction.state },
  }
  editor.dispatch(state.update(replaceEditorTaskLines(state, parseEditorTaskLines(text)),
    { annotations: Transaction.addToHistory.of(false) }))
  return editor
}

describe('task attribute editing', () => {
  it('moves legacy tokens after the body and keeps literal text and URLs', () => {
    const row = splitTaskAttributes('2099/01/01 木 ref:project Read https://example.com/path/m:30 rep:7 notes')
    expect(row).toEqual({
      body: '2099/01/01 木 Read https://example.com/path/m:30 notes',
      attributes: ['ref:project', 'rep:7'],
    })
    const body = row.body + ' m:15'
    expect(splitTaskAttributes(serializeTaskLine(body, row.attributes))).toEqual({ body, attributes: row.attributes })
  })

  it('validates pushes and accepts empty values for multiple deletions', () => {
    expect(pushTaskAttributes(['ref:project', 'hold:0'], 'r: hold: m : 1h1m')).toEqual(['m:1h1m'])
    expect(() => pushTaskAttributes([], 'm:bad rep:7')).toThrow('m:')
  })

  it('promotes valid inline drafts on save and keeps typed text until then', () => {
    const editor = setup('2099/01/01 木 Task m:30 ref:project')
    const id = editorTaskLines(editor.state)[0].id
    const end = editor.state.doc.length
    editor.dispatch(editor.state.update({ changes: { from: end, insert: ' m:10 rep:1 days:999 \\m:15' } }))
    expect(editor.state.doc.toString()).toContain('m:10 rep:1')
    const rows = editorTaskLines(editor.state)
    const saved = editorTaskRowsText(rows, serializeDraftTaskLine)
    expect(saved).toBe('2099/01/01 木 Task \\days:999 \\\\m:15 ref:project m:10 rep:1')
    const [savedRow] = reconcileEditorTaskLines(rows, saved, (line) => line)
    expect(savedRow).toEqual({
      id, body: '2099/01/01 木 Task days:999 \\m:15', attributes: ['ref:project', 'm:10', 'rep:1'],
    })
  })

  it('keeps separate identities for identical titles and undoes a push after hiding its row', () => {
    const editor = setup('2099/01/01 One ref:a\n2099/01/01 One ref:b')
    const [first, second] = editorTaskLines(editor.state)
    editor.dispatch(editor.state.update({
      effects: pushRowAttributes.of({ id: first.id, edits: [{ name: 'ref', from: ['ref:a'], to: ['ref:c'] }] }),
    }))
    editor.dispatch(editor.state.update(replaceEditorTaskLines(editor.state, [second]),
      { annotations: Transaction.addToHistory.of(false) }))
    expect(undo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe('2099/01/01 One ref:b')
  })

  it('restores attributes when a deletion is undone and copies attributes onto a new row', () => {
    const editor = setup('2099/01/01 One ref:a\n2099/01/01 Two rep:7')
    const initial = editorTaskText(editor.state)
    const first = editor.state.doc.line(1)
    editor.dispatch(editor.state.update({ changes: { from: first.from, to: first.to + 1 } }))
    expect(editorTaskText(editor.state)).toBe('2099/01/01 Two rep:7')
    expect(undo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe(initial)
    expect(redo(editor)).toBe(true)
    const other = editor.state.doc.line(1)
    editor.dispatch(editor.state.update(replaceTaskText(editor.state, [
      { from: other.to, insert: '\n2099/01/01 Two rep:7' },
    ])))
    expect(editor.state.doc.toString()).toBe('2099/01/01 Two\n2099/01/01 Two')
    expect(editorTaskText(editor.state)).toBe('2099/01/01 Two rep:7\n2099/01/01 Two rep:7')
    expect(undo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe('2099/01/01 Two rep:7')
    expect(redo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe('2099/01/01 Two rep:7\n2099/01/01 Two rep:7')
  })
})
