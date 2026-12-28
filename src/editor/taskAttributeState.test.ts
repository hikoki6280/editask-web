import { deleteCharBackward, history, redo, undo } from '@codemirror/commands'
import { EditorSelection, EditorState, Transaction } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { isCompletedTaskLine } from '../domain/editaskText'
import { buildExportText } from '../domain/exportText'
import {
  pushTaskAttributes, pushTaskLineAttributes, serializeDraftTaskLine, serializeTaskLine, serializeTaskLineWithTimeColumns, splitTaskAttributes,
} from '../domain/taskAttributes'
import {
  compactPastedTaskTimes,
  editTaskRow,
  editorTaskLines,
  editorTaskRowsText,
  editorTaskText,
  parseEditorTaskLines,
  reconcileEditorTaskLines,
  replaceEditorTaskLines,
  replaceTaskText,
  taskAttributeHistory,
  taskAttributeRows,
  toggleSelectedTaskTimes,
} from './taskAttributeState'

function setup(text: string) {
  let state = EditorState.create({ extensions: [taskAttributeRows, taskAttributeHistory, compactPastedTaskTimes, history()] })
  const editor = {
    get state() { return state },
    dispatch(transaction: Transaction) { state = transaction.state },
  }
  editor.dispatch(state.update(replaceEditorTaskLines(state, parseEditorTaskLines(text)),
    { annotations: Transaction.addToHistory.of(false) }))
  return editor
}

describe('task attribute editing', () => {
  it('preserves inline file references and compacts other attributes', () => {
    const row = splitTaskAttributes('2099/01/01 木 Open r:週次レビュー now https://example.com/path/m:30 rep:7 ref:https://example.com r:work/*')
    expect(row).toEqual({
      body: '2099/01/01 木 Open r:週次レビュー now https://example.com/path/m:30',
      attributes: ['rep:7', 'ref:https://example.com', 'r:work/*'],
    })
    const body = row.body + ' m:15'
    expect(splitTaskAttributes(serializeTaskLine(body, row.attributes))).toEqual({ body, attributes: row.attributes })
  })

  it('validates pushes and accepts empty values for multiple deletions', () => {
    expect(pushTaskAttributes(['ref:project', 'hold:0'], 'r: hold: m : 1h1m')).toEqual(['m:1h1m'])
    expect(() => pushTaskAttributes([], 'm:bad rep:7')).toThrow('m:')
  })

  it('edits file references in place through Push and supports switching to a compact URL', () => {
    const body = '2099/01/01 木 Open r:週次レビュー now'
    expect(pushTaskLineAttributes(body, ['rep:7'], 'ref:月次レビュー m:15')).toEqual({
      body: '2099/01/01 木 Open ref:月次レビュー now', attributes: ['rep:7', 'm:15'],
    })
    expect(pushTaskLineAttributes(body, ['rep:7'], 'r:https://example.com')).toEqual({
      body: '2099/01/01 木 Open now', attributes: ['ref:https://example.com', 'rep:7'],
    })
    const compact = splitTaskAttributes('2099/01/01 木 Review ref:https://example.com')
    expect(pushTaskLineAttributes(compact.body, compact.attributes, 'r:週次レビュー')).toEqual({
      body: '2099/01/01 木 Review ref:週次レビュー', attributes: [],
    })
  })

  it('keeps the original spelling of reference-only and escaped file links', () => {
    const rows = [
      '2099/01/01 木 r:週次レビュー rep:7',
      '2099/01/01 木 Use \\ref:literal then ref:folder/entry.txt m:15',
    ].join('\n')
    const editor = setup(rows)
    expect(editor.state.doc.toString()).toBe([
      '2099/01/01 木 r:週次レビュー',
      '2099/01/01 木 Use \\ref:literal then ref:folder/entry.txt',
    ].join('\n'))
    expect(editorTaskText(editor.state)).toBe(rows)
  })

  it('promotes valid inline drafts on save and keeps typed text until then', () => {
    const editor = setup('2099/01/01 木 Task m:30 ref:project')
    const id = editorTaskLines(editor.state)[0].id
    const end = editor.state.doc.length
    editor.dispatch(editor.state.update({ changes: { from: end, insert: ' m:10 rep:1 days:999 \\m:15' } }))
    expect(editor.state.doc.toString()).toContain('m:10 rep:1')
    const rows = editorTaskLines(editor.state)
    const saved = editorTaskRowsText(rows, serializeDraftTaskLine)
    expect(saved).toBe('2099/01/01 木 Task ref:project \\days:999 \\\\m:15 m:10 rep:1')
    const [savedRow] = reconcileEditorTaskLines(rows, saved, (line) => line)
    expect(savedRow).toEqual({
      id, body: '2099/01/01 木 Task ref:project days:999 \\m:15', attributes: ['m:10', 'rep:1'],
    })
  })

  it('keeps separate identities for identical titles and undoes a push after hiding its row', () => {
    const editor = setup('2099/01/01 One ref:https://a.example\n2099/01/01 One ref:https://b.example')
    const [first, second] = editorTaskLines(editor.state)
    editor.dispatch(editor.state.update({
      effects: editTaskRow.of({ id: first.id, edits: [{ name: 'ref', from: ['ref:https://a.example'], to: ['ref:https://c.example'] }] }),
    }))
    editor.dispatch(editor.state.update(replaceEditorTaskLines(editor.state, [second]),
      { annotations: Transaction.addToHistory.of(false) }))
    expect(undo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe('2099/01/01 One ref:https://b.example')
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

describe('task time columns', () => {
  it('keeps time columns outside the editor document and restores them for text output', () => {
    const text = [
      '            2099/01/01 木 Later',
      '09:10       2099/01/01 木 Started r:guide',
      '10:20 10:30 2099/01/01 木 Done m:15',
      '"""',
      '09:00 09:10 2099/01/01 Memo',
      '"""',
    ].join('\n')
    const editor = setup(text)
    expect(editor.state.doc.toString()).toBe([
      '2099/01/01 木 Later',
      '2099/01/01 木 Started r:guide',
      '2099/01/01 木 Done',
      '"""',
      '09:00 09:10 2099/01/01 Memo',
      '"""',
    ].join('\n'))
    expect(editorTaskText(editor.state)).toBe(text)
  })

  it('fills both time columns in exports, including unsaved tasks without a prefix', () => {
    const editor = setup('2099/01/01 Pending\n09:00 2099/01/01 Started\n10:00 10:30 2099/01/01 Done m:30\n- 11:30 2099/01/01 End only')
    const text = editorTaskText(editor.state, serializeTaskLineWithTimeColumns)
    expect(text).toBe([
      '            2099/01/01 Pending', '09:00       2099/01/01 Started',
      '10:00 10:30 2099/01/01 Done m:30', '-     11:30 2099/01/01 End only',
    ].join('\n'))
    expect(buildExportText(text, { omitAttributes: true, namesOnly: false, todayOnly: false, doneOnly: true }))
      .toBe('10:00 10:30 2099/01/01 Done\n-     11:30 2099/01/01 End only')
  })

  it('deletes down to the start of the date without stepping into a time or blank column', () => {
    const editor = setup('Earlier\n09:10       2099/01/01 木 Task')
    const line = editor.state.doc.line(2)
    editor.dispatch(editor.state.update({ selection: { anchor: line.to } }))
    const pressBackspace = () => deleteCharBackward(editor as Parameters<typeof deleteCharBackward>[0])
    for (let remaining = line.length; remaining; remaining--) {
      expect(pressBackspace()).toBe(true)
      expect(editor.state.doc.line(2).text).toBe(line.text.slice(0, remaining - 1))
    }
    expect(pressBackspace()).toBe(true)
    expect(editor.state.doc.toString()).toBe('Earlier')
  })

  it('changes the selected tasks without changing editor text and can undo the change', () => {
    const body = '2099/01/01 木 Alpha\n2099/01/01 木 Beta\n2099/01/01 木 Gamma'
    const editor = setup(body)
    const { doc } = editor.state
    const selection = EditorSelection.range(12, doc.line(3).from)
    editor.dispatch(editor.state.update({ selection }))
    editor.dispatch(toggleSelectedTaskTimes(editor.state, '09:00')!)
    editor.dispatch(toggleSelectedTaskTimes(editor.state, '10:00')!)
    expect(editor.state.doc.toString()).toBe(body)
    expect(editor.state.selection.main.eq(selection)).toBe(true)
    expect(editorTaskText(editor.state))
      .toBe('09:00 10:00 2099/01/01 木 Alpha\n09:00 10:00 2099/01/01 木 Beta\n2099/01/01 木 Gamma')
    expect(undo(editor)).toBe(true)
    expect(editorTaskText(editor.state))
      .toBe('09:00       2099/01/01 木 Alpha\n09:00       2099/01/01 木 Beta\n2099/01/01 木 Gamma')
    expect(undo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe(body)
  })

  it('adds a recurring task without editable time cells and undoes its completion and creation together', () => {
    const original = '09:00       2099/01/01 木 Review rep:1'
    const editor = setup(original)
    editor.dispatch(toggleSelectedTaskTimes(editor.state, '09:30')!)
    expect(editor.state.doc.toString()).toBe('2099/01/01 木 Review\n2099/01/02 金 Review')
    const text = editorTaskText(editor.state)
    expect(text).toBe('09:00 09:30 2099/01/01 木 Review rep:1\n            2099/01/02 金 Review rep:1')
    expect(text.split('\n').map((line) => isCompletedTaskLine(line))).toEqual([true, false])
    expect(undo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe(original)
  })

  it('compacts pasted time columns while keeping the recorded times and leaving pasted memo text alone', () => {
    const editor = setup('2099/01/01 Keep')
    const text = '\n09:10       2099/01/01 First\n10:00 10:10 2099/01/01 Second\n"""\n08:00       2099/01/01 Memo\n"""'
    editor.dispatch(editor.state.update({ changes: { from: editor.state.doc.length, insert: text }, userEvent: 'input.paste' }))
    expect(editor.state.doc.toString()).toBe('2099/01/01 Keep\n2099/01/01 First\n2099/01/01 Second\n"""\n08:00       2099/01/01 Memo\n"""')
    expect(editorTaskText(editor.state)).toBe(`2099/01/01 Keep${text}`)
    expect(undo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe('2099/01/01 Keep')
    expect(redo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe(`2099/01/01 Keep${text}`)
  })
})
