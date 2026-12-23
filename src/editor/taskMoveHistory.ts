import { invertedEffects, isolateHistory } from '@codemirror/commands'
import { StateEffect, type EditorState, type Transaction } from '@codemirror/state'
import type { PendingTaskMove } from '../domain/taskMove'

export type TaskMoveAction = { move: PendingTaskMove; remove: boolean; position: number }

export const taskMoveEffect = StateEffect.define<TaskMoveAction>({
  map: (value, changes) => ({ ...value, position: changes.mapPos(value.position, -1) }),
})

export const taskMoveHistory = invertedEffects.of((transaction) =>
  transaction.effects.flatMap((effect) => effect.is(taskMoveEffect)
    ? [taskMoveEffect.of({ ...effect.value, remove: !effect.value.remove })]
    : []),
)

// The effect survives document replacements when saving or changing the filter.
// The editor applies the corresponding line edit against its current document.
export function moveTaskTransaction(state: EditorState, move: PendingTaskMove, position: number): Transaction {
  return state.update({
    effects: taskMoveEffect.of({ move, remove: true, position }),
    annotations: isolateHistory.of('full'),
  })
}
