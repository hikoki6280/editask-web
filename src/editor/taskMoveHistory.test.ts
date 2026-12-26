import { history, redo, undo } from '@codemirror/commands'
import { EditorSelection, EditorState, Transaction } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { editorTaskLines, editorTaskText, parseEditorTaskLines, replaceEditorTaskLines, splitEditorTaskLine, taskAttributeRows } from './taskAttributeState'
import { moveSelectedTasksTransaction, restoreMovedTaskRows, taskMoveEffect, taskMoveHistory } from './taskMoveHistory'

function setup(text: string) {
  let state = EditorState.create({ extensions: [taskAttributeRows, taskMoveHistory, history()] })
  const withoutHistory = Transaction.addToHistory.of(false)
  state = state.update(replaceEditorTaskLines(state, parseEditorTaskLines(text)), { annotations: withoutHistory }).state
  const editor = {
    get state() { return state },
    dispatch(transaction: Transaction) {
      state = transaction.state
      for (const effect of transaction.effects) {
        if (!effect.is(taskMoveEffect)) continue
        const { entries, remove } = effect.value
        const ids = new Set(entries.map(({ move }) => move.id))
        const edit = remove
          ? replaceEditorTaskLines(state, editorTaskLines(state).filter(({ id }) => !ids.has(id)))
          : restoreMovedTaskRows(state, entries.map(({ move, ...position }) => ({
            row: { id: move.id, ...splitEditorTaskLine(move.line) }, ...position,
          })))
        state = state.update(edit, { annotations: withoutHistory }).state
      }
    },
  }
  return editor
}

describe('task move selection and history', () => {
  it('moves the touched task rows in document order and undoes them together', () => {
    const lines = [
      '2099/01/01 Keep above',
      '09:00       2099/01/01 First ref:folder/notes',
      '2099/01/01 Second m:20',
      '',
      '"""',
      'move9:main',
      'Memo',
      '"""',
      '2099/01/01 -- Divider',
      '2099/01/01 Third rep:7',
      '2099/01/01 Keep below',
    ]
    const original = lines.join('\n')
    const editor = setup(original)
    const { doc } = editor.state
    editor.dispatch(editor.state.update({ selection: EditorSelection.range(doc.line(11).from, doc.line(2).from + 12) }))
    const transaction = moveSelectedTasksTransaction(editor.state, 'main')!
    const moves = transaction.effects.find((effect) => effect.is(taskMoveEffect))!.value.entries
    expect(moves.map(({ move }) => [move.destination, move.line])).toEqual([
      ['main', lines[1]], ['main', lines[2]], ['main', lines[9]],
    ])
    editor.dispatch(transaction)
    const remaining = lines.filter((_, index) => ![1, 2, 9].includes(index)).join('\n')
    expect(editorTaskText(editor.state)).toBe(remaining)
    expect(undo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe(original)
    expect(redo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe(remaining)
    expect(undo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe(original)
  })

  it('restores all selected tasks in order when the move empties the editor', () => {
    const original = '2099/01/01 First\n2099/01/01 Second\n2099/01/01 Third'
    const editor = setup(original)
    editor.dispatch(editor.state.update({ selection: EditorSelection.range(0, editor.state.doc.length) }))
    editor.dispatch(moveSelectedTasksTransaction(editor.state, 'main')!)
    expect(editorTaskText(editor.state)).toBe('')
    expect(undo(editor)).toBe(true)
    expect(editorTaskText(editor.state)).toBe(original)
  })

  it.each(['\n2099/01/01 First\n2099/01/01 Second', '2099/01/01 First\n2099/01/01 Second\n'])(
    'preserves an empty line at the edge when undo restores the selected tasks',
    (original) => {
      const editor = setup(original)
      editor.dispatch(editor.state.update({ selection: EditorSelection.range(0, editor.state.doc.length) }))
      editor.dispatch(moveSelectedTasksTransaction(editor.state, 'main')!)
      expect(undo(editor)).toBe(true)
      expect(editorTaskText(editor.state)).toBe(original)
    },
  )
})
