import { Prec, RangeSetBuilder, StateEffect, type StateField } from '@codemirror/state'
import { Decoration, EditorView, GutterMarker, ViewPlugin, gutter, type ViewUpdate } from '@codemirror/view'
import type { DocumentLineKind } from '../domain/documentStructure'
import {
  addDays,
  formatDateWithWeekday,
  formatEstimateMinutes,
  nextRecurringDate,
  parseTaskLine,
  remainingTaskEstimateMinutes,
  taskDateOffset,
  taskOrderRank,
  todayJst,
} from '../domain/editaskText'
import { isSeparatorLine } from '../domain/separatorLine'
import { serializeEditorTaskLine, taskAttributeRows } from './taskAttributeState'

export type TaskAttributeDetails = { title: string; text: string; id: number }
type Icon = TaskAttributeDetails & { symbol: string }

function formatCompactMinutes(total: number): string {
  const hours = Math.floor(Math.abs(total) / 60)
  const minutes = Math.abs(total) % 60
  return `${total < 0 ? '-' : ''}${hours ? `${hours}h` : ''}${minutes || !hours ? `${minutes}m` : ''}`
}

class AttributeMarker extends GutterMarker {
  readonly icons: Icon[]
  private readonly onDetails: (details: TaskAttributeDetails) => void

  constructor(icons: Icon[], onDetails: (details: TaskAttributeDetails) => void) {
    super()
    this.icons = icons
    this.onDetails = onDetails
  }

  eq(other: AttributeMarker) {
    return this.icons.length === other.icons.length && this.icons.every((icon, index) => {
      const next = other.icons[index]
      return icon.symbol === next.symbol && icon.text === next.text &&
        icon.title === next.title && icon.id === next.id
    })
  }

  toDOM(view: EditorView) {
    const group = view.dom.ownerDocument.createElement('span')
    group.className = 'cm-task-attribute-icons'
    for (const icon of this.icons) {
      const button = group.ownerDocument.createElement('button')
      button.type = 'button'
      button.className = 'cm-task-attribute-button'
      button.textContent = icon.symbol
      button.title = `${icon.title}\n${icon.text}`
      button.setAttribute('aria-label', `${icon.title}の詳細`)
      button.setAttribute('aria-haspopup', 'dialog')
      button.addEventListener('click', () => this.onDetails(icon))
      group.append(button)
    }
    return group
  }
}

const taskOrderMarker = new class extends GutterMarker {
  toDOM(view: EditorView) {
    const marker = view.dom.ownerDocument.createElement('span')
    marker.className = 'cm-task-order-line'
    marker.title = '手動の実行順'
    marker.setAttribute('role', 'img')
    marker.setAttribute('aria-label', marker.title)
    return marker
  }
}()

export function taskAttributeIcons(
  lineKinds: StateField<DocumentLineKind[]>,
  onDetails: (details: TaskAttributeDetails) => void,
) {
  function build(view: EditorView, now = new Date()) {
    const markers = new RangeSetBuilder<GutterMarker>()
    const orderLines = new RangeSetBuilder<GutterMarker>()
    const overdueDates = new RangeSetBuilder<Decoration>()
    const { state } = view
    const kinds = state.field(lineKinds)
    const rows = state.field(taskAttributeRows)
    const today = todayJst()
    let hasCountdown = false
    let lastLine = 0
    for (const range of view.visibleRanges) {
      const first = Math.max(lastLine + 1, state.doc.lineAt(range.from).number)
      const last = state.doc.lineAt(range.to).number
      for (let number = first; number <= last; number++) {
        const line = state.doc.line(number)
        if (kinds[number - 1] !== 'content') continue
        const row = rows[number - 1]
        const { id, attributes } = row
        const fullLine = serializeEditorTaskLine({ ...row, body: line.text })
        const task = parseTaskLine(fullLine)
        if (!task.date) continue
        if (isSeparatorLine(line.text)) {
          if (attributes.length) markers.add(line.from, line.from, new AttributeMarker([
            { symbol: '📅', title: '日付指定', text: attributes.join(' '), id },
          ], onDetails))
          continue
        }
        const isRunning = task.start && !task.end
        if (taskOrderRank(task) !== undefined) orderLines.add(line.from, line.from, taskOrderMarker)
        // Collect icons starting with the one closest to the task text.
        const icons: Icon[] = []
        if (isRunning) {
          const remaining = remainingTaskEstimateMinutes(task, now)
          const countdown = remaining === undefined ? '' : `残り${formatCompactMinutes(remaining)}`
          if (countdown) hasCountdown = true
          icons.push({
            symbol: countdown ? `⏳${countdown}` : '⏳', title: '進行中', id,
            text: [`開始 ${task.start}`, countdown].filter(Boolean).join('\n'),
          })
        }

        const estimate = task.attrs.estimateMinutes
        if (!isRunning && estimate !== undefined) {
          const estimates = attributes.filter((token) => /^m\s*:/.test(token))
          icons.push({
            symbol: `⏱️${formatCompactMinutes(estimate)}`,
            title: '見込み時間', id,
            text: `${formatEstimateMinutes(estimate)}\n${estimates.join('\n')}`,
          })
        }
        const refs = attributes.filter((token) => /^(r|ref):/.test(token))
        if (refs.length) icons.push({ symbol: '🔗', title: '参照先', id, text: refs.join('\n') })
        const repeat = attributes.filter((token) => /^(rep|days|months):/.test(token))
        if (!isRunning && repeat.length) {
          const next = nextRecurringDate(fullLine)
          icons.push({
            symbol: '🔄', title: '繰り返し', id,
            text: repeat.join(' ') + (next ? `\n次回 ${formatDateWithWeekday(next)}` : ''),
          })
        }
        const holds = attributes.filter((token) => token.startsWith('hold:'))
        if (!isRunning && holds.length) icons.push({ symbol: '📅', title: '日付指定', id, text: holds.join(' ') })
        if (icons.length) markers.add(line.from, line.from, new AttributeMarker(icons.reverse(), onDetails))

        const overdue = task.attrs.overdue
        if (!isRunning && overdue) {
          const prior = addDays(today, -overdue)
          const offset = taskDateOffset(line.text)
          const date = /^\d{4}\/\d{1,2}\/\d{1,2}/.exec(line.text.slice(offset))?.[0]
          if (date) overdueDates.add(line.from + offset, line.from + offset + date.length, Decoration.mark({
            class: overdue >= 3 ? 'cm-task-overdue-date cm-task-overdue-date-critical' : 'cm-task-overdue-date',
            attributes: { title: `${overdue} 日超過` + (Number.isFinite(prior.year)
              ? `\n今日から逆算した日付 ${formatDateWithWeekday(prior)}` : '') },
          }))
        }
      }
      lastLine = last
    }
    return {
      markers: markers.finish(),
      orderLines: orderLines.finish(),
      overdueDates: overdueDates.finish(),
      hasCountdown,
    }
  }

  const refreshCountdown = StateEffect.define<null>()
  const plugin = ViewPlugin.fromClass(class {
    ranges: ReturnType<typeof build>
    private timer: number | undefined
    private readonly view: EditorView

    constructor(view: EditorView) {
      this.view = view
      this.ranges = build(view)
      this.scheduleCountdown()
    }

    private scheduleCountdown() {
      const win = this.view.dom.ownerDocument.defaultView
      if (!this.ranges.hasCountdown || this.timer !== undefined || !win) return
      this.timer = win.setTimeout(() => {
        this.timer = undefined
        this.view.dispatch({ effects: refreshCountdown.of(null) })
      }, 60_000 - Date.now() % 60_000)
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged ||
        update.startState.field(taskAttributeRows) !== update.state.field(taskAttributeRows) ||
        update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(refreshCountdown)))) {
        this.ranges = build(update.view)
        this.scheduleCountdown()
      }
    }

    destroy() {
      this.view.dom.ownerDocument.defaultView?.clearTimeout(this.timer)
    }
  }, { decorations: (plugin) => plugin.ranges.overdueDates })

  // CodeMirror hides its gutters from assistive technology by default.
  // This gutter contains focusable buttons, so expose the containing gutter.
  const accessibleGutter = ViewPlugin.define((view) => {
    const expose = () => view.dom.querySelector('.cm-task-attribute-gutter')?.parentElement?.removeAttribute('aria-hidden')
    queueMicrotask(expose)
    return { update: expose }
  })

  return [
    plugin,
    Prec.high(gutter({ class: 'cm-task-order-gutter', markers: (view) => view.plugin(plugin)?.ranges.orderLines ?? [] })),
    gutter({ class: 'cm-task-attribute-gutter', markers: (view) => view.plugin(plugin)?.ranges.markers ?? [] }),
    accessibleGutter,
  ]
}
